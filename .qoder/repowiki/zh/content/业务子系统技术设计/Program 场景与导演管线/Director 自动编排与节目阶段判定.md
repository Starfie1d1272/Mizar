# Director 自动编排与节目阶段判定

<cite>
**本文引用的文件 **
- [director.ts](file://apps/companion/src/program-scenes/director.ts)
- [controller.ts](file://apps/companion/src/program-scenes/controller.ts)
- [automation.ts](file://apps/companion/src/program-scenes/automation.ts)
- [presentation.ts](file://apps/companion/src/program-scenes/presentation.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [durable-json.ts](file://apps/companion/src/match-context/durable-json.ts)
- [provider.ts](file://apps/companion/src/orchestration/provider.ts)
- [store.ts](file://apps/companion/src/orchestration/store.ts)
- [program-director.test.ts](file://apps/companion/test/program-director.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

ProgramDirector 是 Mizar Companion 中“节目阶段与切换意图”的唯一所有者。它并不直接管理 OBS、回放或音频，而是通过统一的决策过程把三类输入收敛成一个确定性输出：

- **输入：** 比赛投影状态、BP 会话状态、场景控制器已确认的当前画面、制作人是否进入制作模式、系统时钟和时序配置。
- **决策：** 当前规范化的节目阶段、预期下一个画面、执行条件、阻塞原因、人工干预状态以及重试退避时间。
- **输出：** 场景控制器的 `take` 请求、可执行的 `readyToTake` 目标、调试视图中的 `mode`、`phase`、`intent`、`readiness`、`reason`、`next`，以及热身画面的持久化偏好。

这种职责划分使其他模块只关心“当前应该发生什么”，而把状态机边界、计时边界和失败重试集中在 ProgramDirector 中，从而降低多模块竞争导致的画面抖动。

## 项目结构

ProgramDirector 位于 Companion 应用的节目场景编排层，围绕以下文件协作：

| 文件 | 职责 |
|---|---|
| [director.ts](file://apps/companion/src/program-scenes/director.ts) | 持有阶段、意图、下一镜头、热身处选择、重试延迟及观看时长计时。 |
| [controller.ts](file://apps/companion/src/program-scenes/controller.ts) | 管理场景选择的执行范围、修订号和已观察到的画面，并向导演提供 `attachDirector`。 |
| [automation.ts](file://apps/companion/src/program-scenes/automation.ts) | 构建调度上下文，将 `director.tick()` 接入运行时节拍。 |
| [presentation.ts](file://apps/companion/src/program-scenes/presentation.ts) | 维护半场、图间、已结束图集等展示数据，并导出 `settledRegulationBreak`。 |
| [program-scenes.ts](file://packages/protocol/src/program-scenes.ts) | 声明节目场景注册表、场景转换策略、节目阶段枚举及导演视图契约。 |
| [durable-json.ts](file://apps/companion/src/match-context/durable-json.ts) | 用于安全替换 `program-preferences.json`。 |

```mermaid
graph TB
    Automation["Automation<br/>调度 tick"]
    Director["ProgramDirector<br/>阶段与意图所有者"]
    Controller["ProgramSceneController<br/>场景执行边界"]
    BP["BpSession<br/>BP 会话"]
    Coordinator["ProjectionCoordinator<br/>权威投影"]
    PresentationStore["ProgramPresentationStore<br/>展示数据"]
    Storage["program-preferences.json<br/>热身处偏好"]

    Automation --> Director
    Director --> Controller
    Director --> Coordinator
    Director --> BP
    Director --> PresentationStore
    Director --> Storage
```

**图表来源**
- [automation.ts:30-110](file://apps/companion/src/program-scenes/automation.ts#L30-L110)
- [director.ts:110-210](file://apps/companion/src/program-scenes/director.ts#L110-L210)
- [controller.ts:30-45](file://apps/companion/src/program-scenes/controller.ts#L30-L45)
- [program-scenes.ts:1-120](file://packages/protocol/src/program-scenes.ts#L1-L120)

本节不针对具体源码行进行逐行解读；相关实现已在后文对应章节引用具体文件位置。

## 核心组件

### ProgramPhase 与边界归一

外部游戏状态包含 `prematch`、`warmup`、`live`、`intermission`、`freezetime`、`halftime` 等细节。ProgramDirector 要求把这些细节统一为协议定义的七个阶段：

| 阶段 | 含义 | 主要判断依据 |
|---|---|---|
| `prematch` | 赛前等待，尚未形成正式热身或当前地图预热。 | 缺少比赛信息，或未处于正式比赛图预热。 |
| `warmup` | 比赛图预热。 | 图为系列赛中待打或当前图且游戏阶段为预热。 |
| `gameplay` | 比赛中画面。 | 正式比赛图且未处于结算区间。 |
| `halftime` | 常规半场或加时前结算。 | 已完成法定间隔，但回合尚未重新进入比赛。 |
| `overtime_break` | 加时赛前的结算区。 | 由结算区间类型决定。 |
| `intermap` | 图集之间。 | 系列图状态推进到下一张图或上一张已结束。 |
| `postmatch` | 整场比赛结束。 | 系列赛状态为已完成。 |

`programPhase()` 的核心逻辑是：

1. 无比赛信息时回到 `prematch`。
2. 系列赛已完成时固定为 `postmatch`。
3. 若当前图匹配系列图中的正式图且绑定成功，则在 `live` 或 `intermission` 期间进一步判断是否为结算间隔。
4. 结算间隔采用 `settledRegulationBreak()`，并通过 `breakLeadMs` 避免在倒数很短时间内误判为半场或加时暂停。
5. 若非正式比赛图但图为预热目标，则归入 `warmup`。
6. 任何图已经结束，则进入 `intermap`；否则保留 `prematch`。

`currentPhase()` 会在返回实际阶段前先做防御性保持：当遥测不新鲜、图匹配范围未变、且不是最终结束时，沿用上一次有效阶段。这样可以防止遥测短暂卡顿造成界面阶段频繁跳转。

**小节来源**
- [program-scenes.ts:110-177](file://packages/protocol/src/program-scenes.ts#L110-L177)
- [director.ts:46-86](file://apps/companion/src/program-scenes/director.ts#L46-L86)
- [director.ts:317-334](file://apps/companion/src/program-scenes/director.ts#L317-L334)
- [presentation.ts:150-180](file://apps/companion/src/program-scenes/presentation.ts#L150-L180)

### 构造函数与外部协作对象

ProgramDirector 构造函数接收以下参数：

| 参数 | 类型 | 职责 |
|---|---|---|
| `projections` | `ProjectionCoordinator` | 读取权威 `program`、`bp`、`operator`、遥测新鲜度和身份状态。 |
| `scenes` | `ProgramSceneController` | 获取当前活动画面、可选画面列表、修订号、自动重断言需求，并执行 `selectAutomatic`。 |
| `bp` | `BpSession` | 查询 BP 展示状态、展示耗时、暂停策略和首次播放标记。 |
| `production` | `() => boolean` | 判断当前是否处于制作模式，同时参与 mode 和 intent 的最终判定。 |
| `now` | 时间函数 | 便于测试注入时钟。 |
| `timings` | 时序配置 | 所有延时预算的源头。 |
| `presentation` | 展示数据访问函数 | 读取已结算的半场、图间图和已结束图集。 |
| `isOutputLive` | 输出流检测函数 | 决定推流状态下是否允许自动播放首个 BP。 |
| `obsConfigPath` | `string` 或 `undefined` | 解析出 `program-preferences.json` 路径，仅在此文件存在时才读写热身处偏好。 |

构造函数不会立即读取配置文件，而是在调用 `loadWarmupScene()` 时加载；也不会把偏好写入任意 JSON，而是通过 `replaceDurableJson()` 原子替换指定文件。

**小节来源**
- [director.ts:120-180](file://apps/companion/src/program-scenes/director.ts#L120-L180)

### 默认时序配置

`DEFAULT_PROGRAM_TIMINGS` 定义了编排边界的基准时间：

| 字段 | 作用 |
|---|---|
| `bpFinalMs` | BP 收尾最小显示时长。 |
| `introMs` | 对阵板最长正常开场时长。 |
| `shortIntroMs` | 首回合约简开场预算。 |
| `hudLeadMs` | 提前切到 gameplay 的画面领先毫秒数。 |
| `halftimeLeadMs` | 半场/加时边界判定所用的倒计时容忍值。 |
| `mapResultMs` | 单图结果展示最少持续时间。 |
| `ggHoldMs` | 结尾画面对局结束的缓冲保留时长。 |
| `warmupFinalMs` | 热身处 BP 收尾与 settle 时间窗口。 |
| `bpRevealSettleMs` | BP 揭晓完成后的稳定时间。 |
| `switchBudgetMs` | 每个场景切换过渡上额外增加的尝试预算。 |

`switchBudgetMs` 会加到每次 `programTransition(from, to).durationMs` 之后，形成 take 的最大尝试预算；HUD 领先时间、BP 回顾、开场和对阵板都基于这些预算做减法计算。

**小节来源**
- [director.ts:21-35](file://apps/companion/src/program-scenes/director.ts#L21-L35)
- [director.ts:270-295](file://apps/companion/src/program-scenes/director.ts#L270-L295)
- [program-scenes.ts:60-85](file://packages/protocol/src/program-scenes.ts#L60-L85)

## 架构总览

ProgramDirector 的工作循环可以理解为一次“读取 → 归一 → 决策 → 提交”的流程：

```mermaid
sequenceDiagram
    participant App as "应用调度"
    participant Director as "ProgramDirector"
    participant Coord as "ProjectionCoordinator"
    participant Ctrl as "ProgramSceneController"
    participant Store as "展示数据存储"
    participant OBS as "OBS 场景调度"

    App->>Director: "tick()"
    Director->>Coord: "getCurrent()"
    Coord-->>Director: "program / operator / bp"
    Director->>Ctrl: "get().active"
    Director->>Director: "currentPhase(program)"
    Director->>Director: "decide(active, phase)"
    Director->>Ctrl: "selectAutomatic(target, revision, valid, replayBp)"
    Ctrl->>OBS: "取画面并提交"
    OBS-->>Ctrl: "切换结果"
    Ctrl-->>Director: "ok / cancelled / retryable"
    Director-->>App: "view 中的 mode / phase / intent / readiness / next / reason"
```

**图表来源**
- [director.ts:335-523](file://apps/companion/src/program-scenes/director.ts#L335-L523)
- [controller.ts:30-45](file://apps/companion/src/program-scenes/controller.ts#L30-L45)
- [program-scenes.ts:110-177](file://packages/protocol/src/program-scenes.ts#L110-L177)

## 详细组件分析

### 第一阶段：programPhase 的状态归一与结算边界

#### 阶段计算流程

```mermaid
flowchart TD
    Start["开始：ProgramProjection"]
    NoMatch{"存在比赛信息？"}
    Prematch["返回 prematch"]
    Completed{"系列赛已完成？"}
    Postmatch["返回 postmatch"]
    Formal{"当前图为正式比赛图且绑定成功？"}
    LiveIntermission{"map.phase 为 live 或 intermission？"}
    Boundary{"settledRegulationBreak 给出边界且非即将恢复的比赛？"}
    BoundaryYes["返回 halftime 或 overtime_break"]
    Gameplay["返回 gameplay"]
    Warmup{"图为预热目标且 map.phase 为 warmup？"}
    WarmupYes["返回 warmup"]
    InterMap{"至少一张图集已结束？"}
    InterMapYes["返回 intermap"]
    Default["返回 prematch"]

    Start --> NoMatch
    NoMatch -->|否| Prematch
    NoMatch -->|是| Completed
    Completed -->|是| Postmatch
    Completed -->|否| Formal
    Formal -->|否| Warmup
    Formal -->|是| LiveIntermission
    LiveIntermission -->|是| Boundary
    Boundary -->|是| BoundaryYes
    Boundary -->|否| Gameplay
    Formal -->|否| Warmup
    Warmup -->|是| WarmupYes
    Warmup -->|否| InterMap
    InterMap -->|是| InterMapYes
    InterMap -->|否| Default
```

**图表来源**
- [director.ts:46-86](file://apps/companion/src/program-scenes/director.ts#L46-L86)
- [presentation.ts:150-180](file://apps/companion/src/program-scenes/presentation.ts#L150-L180)

#### settledRegulationBreak 的边界语义

`settledRegulationBreak()` 表示“比赛已经结算过法定间隔”。ProgramDirector 只有在满足以下条件时才会把它作为真实结算边界：

1. 结算边界存在。
2. 当前不是 `live` 回合。
3. 如果时钟处于 freezetime，其剩余秒数必须超过 `halftimeLeadMs + switchBudget(halftime→gameplay)`。

这样做是为了避免在冻结时间最后几秒内，因为遥测抖动而跳进半场或加时画面，再迅速退回 gameplay。

**小节来源**
- [director.ts:46-86](file://apps/companion/src/program-scenes/director.ts#L46-L86)
- [director.ts:317-334](file://apps/companion/src/program-scenes/director.ts#L317-L334)

### 第二阶段：Decision 构造器与 take/wait 契约

程序内部统一使用一个 Decision 对象表达意图：

| 字段 | 含义 |
|---|---|
| `scene` | 期望的目标场景或 `null`。 |
| `condition` | 向用户和调试视图解释“为什么是这个画面”。 |
| `take` | 是否真正需要切换画面。 |
| `replayBp` | 是否在切换到 gameplay 之前重新触发 BP 回顾。 |

`take(scene, condition)` 生成带 `take: true` 的决策；`wait(scene, condition)` 表示等待外部条件成熟，例如遥测恢复、比赛统计就绪、BP 收尾未完成、或 `ggUntil` 倒计时未结束。

**小节来源**
- [director.ts:36-44](file://apps/companion/src/program-scenes/director.ts#L36-L44)
- [director.ts:335-475](file://apps/companion/src/program-scenes/director.ts#L335-L475)

### 第三阶段：decision 的核心分支

#### 赛前类阶段

`prematch`、`warmup`、`intermap`、`postmatch` 都属于“赛前类阶段”。其目标是确定基础画面：

- 已完成图集的最后一项来自 `presentation?.completed.at(-1)`。
- `postmatch` 的基础画面是 `match_result`。
- `intermap` 的基础画面是 `intermap`。
- `warmup` 的基础画面优先跟随 `warmupChoice`。
- 其他情况的基础画面是 `waiting`。

该分支还有三个重要边界：

1. **结果画面完成保护：** `postmatch` 已进入结果画面后，不再自动取回其它结果画面。
2. **结果画面最短时长：** `map_result` 必须在 `mapResultMs` 以内继续等待。
3. **BP 首次播放：** 未播放过 BP 时，只有在推流已确认后才真正 `take('bp')`；否则先等待基础画面，并在条件成熟后重复提示“开播后自动播放 BP”。

#### 赛后结算与 ggUntil

进入 gameplay 时，ProgramDirector 记录当前 `liveMap`；当阶段从 gameplay 变成 `intermap` 或 `postmatch`，且前一画面仍是相同地图的结果画面，就会设置 `ggUntil = now + timings.ggHoldMs`。此后：

- `map_result` 仍可能因 `ggUntil > now` 被 `wait`。
- 直到倒计时结束，结束后再切换至 `map_result`。
- 这个设计保障决赛局、决胜局或其他关键对局的结束画面不会被立刻覆盖。

#### 赛中 gameplay

赛中阶段的优先级是：

1. 遥测必须新鲜且身份未冲突。
2. 半场与加时前使用 `halftime`。
3. 普通回合优先切回 `gameplay`。
4. 首回合冻结时间的较早阶段可以插入 `bp`、`matchup`。
5. 对阵板根据剩余时间决定最长开场时长。
6. HUD 领先时间达到时，即使仍在 freezing time，也允许切回 `gameplay`。

#### hudDue 与 hudLeadMs

`hudDue()` 判断 gameplay 画面是否需要重新主张。条件包括：

- 当前已是 `live` 回合。
- 或者处于 freezing time，且剩余时间已小于 `hudLeadMs + switchBudget(active→gameplay)`。

这是保证 HUD 不会晚于比赛节奏的关键门控。

**小节来源**
- [director.ts:335-475](file://apps/companion/src/program-scenes/director.ts#L335-L475)

### 第四阶段：hold / takeOver / resume / manual

| 方法 | 效果 |
|---|---|
| `hold()` | 进入永久手动模式，清除临时接管，并把 `mode` 设为 `manual`。 |
| `takeOver()` | 在不进入手动模式的前提下记录接管阶段的快照；后续若阶段离开该阶段则清空接管。 |
| `resume()` | 退出手动接管，回到自动模式和自动意图。 |
| `clearRetryDelay()` | 重置重试退避，让下一次 tick 立即继续尝试。 |
| `interrupt()` | 增加 `generation`，清空下次尝试时间。 |

`isHeld()` 综合了永久手动和临时接管两种状态。`takeOver()` 只有在当前并非永久手动时才更新接管阶段；`resume()` 会同时清除 `manual`、`takeover` 和 `temporaryTakeover`。

**小节来源**
- [director.ts:205-242](file://apps/companion/src/program-scenes/director.ts#L205-L242)

### 第五阶段：take / wait 的执行与 generation 隔离

`tick()` 并不是无条件提交画面切换，而是经历以下安全检查：

1. 计算 `phase`、`producing`、`heldBeforePhase`。
2. 若 `takeover` 不等于新阶段，则清空接管。
3. 更新 `liveMap`、`matchKey`、`mapKey`、`introStarted` 和 `resultShown`。
4. 计算 scene 变更和 `elapsed`。
5. 调用 `decide()` 获得决策。
6. 计算 `taking`、`blocked`、`retrying`、`ready`。
7. 先刷新 `view`，但不一定执行场景切换。
8. 若不在制作模式、有人工锁定、或 OBS 不可写，则直接返回。
9. 已有飞行中请求时会检查是否可用 cancel-automatic 尽早退出。
10. 真正发起 `selectAutomatic(target, revision, valid, replayBp)`。
11. 成功后标记 `firstBpPlayed`、`introStarted`、`resultShown`，并重置 `elapsed` 和 `scene`。

`valid()` 闭包确保：

- 仍未离开制作模式。
- OBS 仍允许写入。
- `generation` 未变化。
- 比赛归属 `matchKey` 未变化。
- 当前阶段仍等于决策时的阶段。
- 切换到 `bp` 时输出流仍然在线。
- 切换到 gameplay 的场景请求作用域没有变化。
- HUD 仍需停留时不得提前切走。
- `replayBp` 必须在预算范围内。

**小节来源**
- [director.ts:335-523](file://apps/companion/src/program-scenes/director.ts#L335-L523)

### 第六阶段：重试退避策略

`nextAttemptAt` 与 `clearRetryDelay()` 构成简单的指数式退避起点：

| 失败场景 | 行为 |
|---|---|
| 取消请求 | 不做退避，直接返回，保留现有 view。 |
| `result.retryable === false` | 设置为 8000 毫秒后再次尝试。 |
| 一般可重试失败 | 设置为 1000 毫秒后再次尝试。 |
| `clearRetryDelay()` | 清零延迟，立即放行下一次尝试。 |
| `interrupt()` | 增加 `generation` 并重置 `nextAttemptAt`。 |

由于每次 `interrupt()` 都会递增 `generation`，旧请求中的 `valid()` 会失败，因此不会把过期结果写入当前画面。这是一个简单但有效的版本隔离。

**小节来源**
- [director.ts:232-260](file://apps/companion/src/program-scenes/director.ts#L232-L260)
- [director.ts:476-523](file://apps/companion/src/program-scenes/director.ts#L476-L523)

### 第七阶段：loadWarmupScene / setWarmupScene / canApplyWarmupScene

热身画面机制涉及三个方法：

| 方法 | 行为 |
|---|---|
| `loadWarmupScene(log)` | 启动时读取 `program-preferences.json`；缺失时忽略，格式非法时记录警告日志并保留原值。 |
| `setWarmupScene(scene, valid)` | 用 `replaceDurableJson()` 持久化 `warmupScene`；成功后设置 `warmupChanged = true` 并中断当前轮次。 |
| `canApplyWarmupScene()` | 只有生产模式、fixture 以外来源，且 `currentPhase(program) === 'warmup'` 时返回 true。 |

`setWarmupScene` 会先校验 `valid()`，再通过 `replaceDurableJson()` 写入 `{ warmupScene: scene }`。写入成功才改变内存中的 `warmupChoice` 并中断编排，这样可以在一次 `tick()` 中获得新的 `warmupChoice`。

`canApplyWarmupScene()` 是一个“能力门”：即使 `ProgramDirector` 有热身画面偏好，也不能在非热身阶段或非比赛数据源下强制切换。

**小节来源**
- [director.ts:180-205](file://apps/companion/src/program-scenes/director.ts#L180-L205)

### 第八阶段：obsConfigPath 与 program-preferences.json

构造时，`obsConfigPath` 会被转换为偏好文件路径：

1. 若 `obsConfigPath` 为空，则不进行任何偏好读写。
2. 否则通过 `dirname(obsConfigPath)` 加上 `program-preferences.json` 形成目标路径。
3. `loadWarmupScene()` 只接受对象、存在 `warmupScene` 键，且值必须是 `'waiting'` 或 `'gameplay'`。
4. 文件不存在被视为干净状态。
5. 其他错误都会调用传入日志对象的 warn 方法，并保留原有内容。
6. 写入时使用 `replaceDurableJson()`，并传入 `canCommit: valid`，防止在无效视图中覆盖文件。

**小节来源**
- [director.ts:155-175](file://apps/companion/src/program-scenes/director.ts#L155-L175)
- [director.ts:180-205](file://apps/companion/src/program-scenes/director.ts#L180-L205)

### 第九阶段：sceneElapsedMs、scene 保持与 replayBp

`tick()` 负责维持 `elapsed`：

- 画面变化时，`scene` 更新为当前活动画面，`elapsed` 清零。
- 若无画面变化且有上次时间，则以增量累加 `elapsed`，并将每秒跨度限制在 0 到 1000 毫秒之间。
- 画面切换成功后也会重新置零 `elapsed`。

`map_result` 的最短展示时长依赖 `this.elapsed < this.timings.mapResultMs`。也就是说，`sceneElapsedMs` 是当前节目的实际展示时长，而非单调系统时间。

`replayBp` 只在决策阶段出现：首回合冻结时间足够早时，`decide()` 会返回 `{ ...take('gameplay'), replayBp: true }`。随后：

1. `tick()` 以 `replayBp: true` 调用 `selectAutomatic('gameplay', revision, valid, replayBp)`。
2. 成功后若 `target === 'bp'`，设置 `firstBpPlayed`。
3. 若 `target === 'bp'` 且 `decision.replayBp` 为 true，则设置 `introStarted = true`。
4. 若目标为 `matchup`，同样设置 `introStarted = true`。

这意味着首次回合约可在 BP 回顾完成后按 `bpRecapMs()` 和 `switchBudget('bp', 'gameplay')` 自然过渡，而不是一直停留在 BP 或 matchup。

**小节来源**
- [director.ts:257-268](file://apps/companion/src/program-scenes/director.ts#L257-L268)
- [director.ts:335-370](file://apps/companion/src/program-scenes/director.ts#L335-L370)
- [director.ts:476-515](file://apps/companion/src/program-scenes/director.ts#L476-L515)

### 第十阶段：典型调用路径

典型链路如下：

```mermaid
flowchart TD
    Tick["director.tick()"]
    Phase["currentPhase(program)"]
    Decide["decide(active, phase)"]
    Ready{"ready 条件成立？"}
    Blocked{"automaticBlockedReason 返回阻塞原因？"}
    Retry{"time 小于 nextAttemptAt？"}
    Submit["scenes.selectAutomatic(target, revision, valid, replayBp)"]
    Finish["更新 scene / elapsed / bp 标记"]

    Tick --> Phase
    Phase --> Decide
    Decide --> Ready
    Ready -->|否| Done["更新 view 并返回"]
    Ready -->|是| Blocked
    Blocked -->|是| Done
    Blocked -->|否| Retry
    Retry -->|是| Done
    Retry -->|否| Submit
    Submit --> Finish
```

**图表来源**
- [director.ts:335-523](file://apps/companion/src/program-scenes/director.ts#L335-L523)
- [automation.ts:60-80](file://apps/companion/src/program-scenes/automation.ts#L60-L80)

### 第十一阶段：手动接管对 auto next 的影响

手动接管的特殊点是：**它阻止自动 next，而不是破坏意图计算。**

| 调用方式 | 自动 next 是否继续？ | 说明 |
|---|---|---|
| `takeOver()` | 计算继续，但 `held` 为真，不会执行 `selectAutomatic`。 | 保留阶段性接管，阶段回到接管前阶段时自动失效。 |
| `hold()` | 计算继续，但 `held` 为真。 | 进入长期手动模式。 |
| `resume()` | 恢复自动。 | 清除 `manual`、`takeover`、`temporaryTakeover`。 |

`readyToTake` 仍然可能在手工模式下被决策出来，但它不会真正提交。相反，`reason` 会被更新为人工控制消息，帮助用户理解为什么画面没有被切换。

**小节来源**
- [director.ts:205-242](file://apps/companion/src/program-scenes/director.ts#L205-L242)
- [director.ts:390-430](file://apps/companion/src/program-scenes/director.ts#L390-L430)

## 依赖关系分析

```mermaid
classDiagram
    class ProgramDirector {
        -ProgramPhase phase
        -boolean manual
        -ProgramPhase takeover
        -number nextAttemptAt
        -number elapsed
        -number ggUntil
        -number generation
        +loadWarmupScene(log)
        +setWarmupScene(scene, valid)
        +canApplyWarmupScene()
        +isHeld()
        +hold()
        +takeOver()
        +resume()
        +clearRetryDelay()
        +interrupt()
        +currentPhase(p)
        +tick()
    }

    class ProgramSceneController {
        +get()
        +selectAutomatic(target, revision, valid, replayBp)
        +automaticReassertNeeded()
        +automaticBlockedReason(scene)
        +obsWritesAllowed()
        +attachDirector(director)
    }

    class BpSession {
        +get()
        +revealDurationMs()
        +setPaused(paused)
    }

    class ProjectionCoordinator {
        +getCurrent()
        +getBpAssessment()
    }

    class ProgramPresentationStore {
        +get()
    }

    ProgramDirector --> ProgramSceneController : "提交自动切换"
    ProgramDirector --> BpSession : "查询与暂停"
    ProgramDirector --> ProjectionCoordinator : "读取权威投影"
    ProgramDirector --> ProgramPresentationStore : "读取结算与图间数据"
```

**图表来源**
- [director.ts:110-210](file://apps/companion/src/program-scenes/director.ts#L110-L210)
- [director.ts:317-523](file://apps/companion/src/program-scenes/director.ts#L317-L523)
- [controller.ts:30-45](file://apps/companion/src/program-scenes/controller.ts#L30-L45)

ProgramDirector 耦合的三个外部依赖分别是：

- `ProgramSceneController`：承担 OBS 和前端页面生命周期、画面修订、阻塞原因和自动重断言需求。
- `ProjectionCoordinator`：唯一权威数据来源，避免多个模块各自解析比赛状态。
- `BpSession`：提供 BP 生命周期和揭示耗时，使首回合复盘与常规画面之间具备可计算的预算。

`ProgramPresentationStore` 则属于纯数据提供者，不包含切换逻辑，这符合 Protocol 中把展示数据和执行业务分开的设计。

**小节来源**
- [director.ts:110-210](file://apps/companion/src/program-scenes/director.ts#L110-L210)
- [program-scenes.ts:1-177](file://packages/protocol/src/program-scenes.ts#L1-L177)

## 性能考量

ProgramDirector 的性能特征主要来自以下几个方面：

| 方面 | 现状与建议 |
|---|---|
| 阶段比较 | `programPhase()` 会对系列图集做一次查找，必要时还会做边界判断。通常数据规模很小，复杂度接近 O(n)，n 为图数量。 |
| 时间增量 | `elapsed` 使用两次 `now()` 差值，并用 `Math.min(1000, Math.max(0, ...))` 截断，避免因系统时间漂移产生过大步长。 |
| 视图复制 | 每次 tick 创建一个新的 view 对象，但只保存必要字段，不属于高频大对象路径。 |
| 重试频率 | 非可重试失败最多每 8 秒重试，普通失败每 1 秒重试，避免了错误场景下的快速风暴。 |
| 决策开销 | 决策分支较多，但所有分支都使用常量时间或少量数组遍历，不构成瓶颈。 |
| I/O | 配置读写仅在启动时或调用 `setWarmupScene()` 时发生，不应放在高频 tick 路径中。 |

建议始终通过 `automation.ts` 驱动 `director.tick()`，不要在业务异常回调里自行反复构造决策，否则容易破坏 `inFlight`、`generation` 和 `nextAttemptAt` 的一致性。

[本节为通用指导，不直接分析具体源码文件]

## 故障排查指南

### 问题一：phase 长期停留在 intermap

常见原因包括：

1. 系列图状态没有从 `pending`/`current` 推进。
2. `settledRegulationBreak()` 无法取得新的边界条目。
3. `hasObservedIntermap()` 返回 false，导致 intermap 阶段不显示 `map_result`，从而停留在 intermap 基础画面。
4. 遥测不新鲜时被 `currentPhase()` 保持为上一阶段，掩盖了真实阶段变化。

排查步骤：

1. 查看 `currentPhase()` 返回的实际阶段，确认是 `currentPhase` 保持还是真实阶段就是 `intermap`。
2. 检查 `series.maps` 中当前图和下一图的 `status`。
3. 检查展示数据中 `intermap` 的 `mapOrder` 是否大于已完成图集末尾。
4. 确认 `hasObservedIntermap()` 能读到更新的展示数据。

**小节来源**
- [director.ts:210-216](file://apps/companion/src/program-scenes/director.ts#L210-L216)
- [director.ts:317-334](file://apps/companion/src/program-scenes/director.ts#L317-L334)
- [director.ts:335-410](file://apps/companion/src/program-scenes/director.ts#L335-L410)

### 问题二：takeOver 后无法恢复 auto

若 `takeOver()` 设置了临时接管，而比赛进入新的节目阶段，接管会在 `tick()` 中被清理，但这不代表自动 next 一定会执行：

1. `takeover !== phase` 时接管被清空。
2. 若此时仍存在 `manual`，`isHeld()` 仍返回 true。
3. `holding` 或 `blocked` 会让 `ready` 保持 false，因此不会调用 `selectAutomatic`。
4. 若之前出现过可重试失败，`nextAttemptAt` 可能被设置为延迟时间点。

恢复方法：

- 若希望完全回到自动，应调用 `resume()`。
- 若只想跳过一次失败，应调用 `clearRetryDelay()`。
- 若有上游错误导致 `nextAttemptAt` 仍为过去值，应确认 `interrupt()` 已经被调用的正确路径未被绕过。
- 检查 `mode` 是否为 `auto`，`intent` 是否为 `auto`，`temporaryTakeover` 是否已为 false。

**小节来源**
- [director.ts:205-242](file://apps/companion/src/program-scenes/director.ts#L205-L242)
- [director.ts:335-430](file://apps/companion/src/program-scenes/director.ts#L335-L430)

### 问题三：热身处偏好文件损坏被降级日志记录

`loadWarmupScene()` 的错误处理策略如下：

| 错误 | 行为 |
|---|---|
| 文件不存在 | 静默返回，保留默认 `waiting`。 |
| JSON 解析失败 | 调用 `log.warn`，并保留初始值。 |
| 不是对象 | 抛出“热身画面偏好无效。”，然后记录警告日志。 |
| 缺少 `warmupScene` | 抛出“热身画面偏好无效。”，然后记录警告日志。 |
| `warmupScene` 不是 `'waiting'` 或 `'gameplay'` | 抛出“热身画面偏好无效。”，然后记录警告日志。 |

注意：`warmupChanged` 默认是 false，`warmupChoice` 默认是 `waiting`，所以文件损坏不会导致画面跳转到未定义的热身画面，只会失去用户历史选择。

修复建议：

1. 备份或删除 `program-preferences.json`，重启应用后让它重新生成默认偏好。
2. 检查偏好文件的 schemaVersion、顶层对象、`warmupScene` 键和取值。
3. 不要手动修改为非白名单值。
4. 检查日志中是否有“热身画面偏好无法读取，保留原文件。”的警告。

**小节来源**
- [director.ts:180-205](file://apps/companion/src/program-scenes/director.ts#L180-L205)

### 问题四：调试读取 director.get()

`get()` 暴露的是只读快照，适合在外部诊断工具、测试或调试面板中使用：

| 字段 | 含义 |
|---|---|
| `mode` | `preparation`、`auto`、`manual` 或 `blocked`。 |
| `phase` | 最近计算出的节目阶段。 |
| `intent` | `auto` 或 `manual`。 |
| `readiness` | `ready` 表示本次决策可以提交，`waiting` 表示仍有外部条件未满足。 |
| `next` | 预测的下一个场景，如已经是活动画面则为 null。 |
| `nextStatus` | `predicted`、`awaiting` 或 `complete`。 |
| `nextReason` | 解释 next 的原因。 |
| `reason` | 当前不能执行的原因，包括人工控制、阻塞和重试。 |
| `warmupScene` | 持久化后的热身画面选择。 |
| `sceneElapsedMs` | 当前场景展示时间。 |

推荐调试顺序：

1. 先看 `mode` 是否真的处于可自动执行的类别。
2. 再看 `phase` 是否与实际比赛阶段一致。
3. 检查 `readiness` 和 `nextReason`，定位外部条件。
4. 若有 `next`，确认 `nextStatus`。
5. 若是 `map_result` 长时间不动，检查 `ggUntil` 逻辑和结算图 epoch 是否匹配。
6. 若切换被拒绝，检查 `reason` 和 `mode` 是否为 `blocked`。

**小节来源**
- [director.ts:205-216](file://apps/companion/src/program-scenes/director.ts#L205-L216)
- [program-scenes.ts:120-177](file://packages/protocol/src/program-scenes.ts#L120-L177)

## 结论

ProgramDirector 的职责边界清晰：它不拥有 OBS、回放、音频或操作台 UI，只拥有节目阶段、切换意图和与意图相关的计时状态。通过将 `programPhase()`、`decide()`、`tick()`、`hold()`、`takeOver()`、`resume()`、重试退避和热身处偏好组合为一个稳定的编排中心，它可以：

- 把复杂比赛状态规整为 `prematch`、`warmup`、`gameplay`、`halftime`、`overtime_break`、`intermap`、`postmatch`。
- 在赛前、热身、图间、结果和赛后之间建立可预测的边界。
- 通过 `take/wait`、`generation`、`nextAttemptAt` 和 `inFlight` 防止过期决策污染当前画面。
- 让 `manual` 和 `takeOver` 明确阻断自动 next，但不破坏意图计算。
- 用 `sceneElapsedMs`、`mapResultMs` 和 `ggUntil` 保障结果画面不被误切。
- 用 `obsConfigPath` 安全加载和持久化热身画面偏好。

对于使用者而言，最实用的入口仍然是：构造时注入投影协调器和场景控制器，在 `loadWarmupScene()` 中读取偏好文件，然后通过 `automation.ts` 驱动的 `director.tick()` 获取最新视图。若出现异常，优先阅读 `mode`、`phase`、`intent`、`readiness`、`next`、`nextReason` 和 `reason` 六个字段。