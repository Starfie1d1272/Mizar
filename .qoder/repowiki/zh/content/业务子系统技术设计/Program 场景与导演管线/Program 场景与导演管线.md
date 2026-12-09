# Program 场景与导演管线

<cite>
**本文档引用的文件**   
- [director.ts](file://apps/companion/src/program-scenes/director.ts)
- [controller.ts](file://apps/companion/src/program-scenes/controller.ts)
- [presentation.ts](file://apps/companion/src/program-scenes/presentation.ts)
- [presentation-routes.ts](file://apps/companion/src/program-scenes/presentation-routes.ts)
- [production.ts](file://apps/companion/src/program-scenes/production.ts)
- [readiness.ts](file://apps/companion/src/program-scenes/readiness.ts)
- [guidance.ts](file://apps/companion/src/program-scenes/guidance.ts)
- [desktop-overlay.ts](file://apps/companion/src/program-scenes/desktop-overlay.ts)
- [automation.ts](file://apps/companion/src/program-scenes/automation.ts)
- [obs-scenes.ts](file://apps/companion/src/program-scenes/obs-scenes.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

本文档记录 Mizar 中 Program（节目）场景与导演（Director）管线的技术设计。该管线负责：

- 依据比赛遥测数据自动编排八个节目场景：**waiting**（赛前等待）、**matchup**（对阵板）、**bp**（BP 画面）、**gameplay**（游戏画面）、**halftime**（半场）、**overtime_break**（加时前结算）、**map_result**（单图结果）、**intermap**（图间）、**match_result**（整场结果）。
- 由 `ProgramDirector` 决定“下一步应切换到的场景”及其触发条件，并将决策暴露给界面与录制系统。
- 由 `ProgramSceneController` 承接人工介入（manual take）与 Presentation 路由切换请求，保证 OBS 状态一致性并实现回退策略。
- 由 `PresentationStore`、`ProductionGuidanceStore`、`Readiness` 等辅助组件分别承担展示数据构建、导播提示、启动就绪判定。
- 通过 `automation.ts` 的定时调度器，把上述组件串联成每秒 10 次的闭环运行循环。

文档同时给出调用示例 `director.update(state) → sceneController.select(presentation) → obsScenes.switch(sceneName)` 以及失败回退策略（保持上一场景、重试次数、告警上报）。

## 项目结构

Program 场景相关代码集中在 `apps/companion/src/program-scenes/` 目录下，并与 `packages/protocol/src/program-scenes.ts` 中的协议定义紧密绑定。

```mermaid
graph TB
    subgraph "协议层"
        PS["program-scenes.ts<br/>ProgramSceneId / ProgramPhase / ProgramPresentation"]
    end

    subgraph "导演出片层 (companion)"
        AUTO["automation.ts<br/>定时调度器 100ms"]
        DIR["director.ts<br/>ProgramDirector"]
        CTRL["controller.ts<br/>ProgramSceneController"]
        PROD["production.ts<br/>createProduction"]
        PRESENT["presentation.ts<br/>ProgramPresentationStore"]
        ROUTES["presentation-routes.ts"]
        GUID["guidance.ts<br/>ProductionGuidanceStore"]
        READY["readiness.ts<br/>obsReadiness"]
        DESK["desktop-overlay.ts<br/>桌面覆盖层"]
        OBS["obs-scenes.ts<br/>createProgramScenes"]
    end

    PS --> DIR
    PS --> CTRL
    PS --> PRESENT
    AUTO --> DIR
    AUTO --> CTRL
    PROD --> CTRL
    ROUTES --> PRESENT
    ROUTES --> GUID
    READY --> CTRL
    OBS --> CTRL
    OBS --> PROD
```

**图示来源** 
- [program-scenes.ts:12-50](file://packages/protocol/src/program-scenes.ts#L12-L50)
- [automation.ts:1-122](file://apps/companion/src/program-scenes/automation.ts#L1-L122)
- [director.ts:1-523](file://apps/companion/src/program-scenes/director.ts#L1-L523)
- [controller.ts:1-799](file://apps/companion/src/program-scenes/controller.ts#L1-L799)

**章节来源**
- [automation.ts:1-122](file://apps/companion/src/program-scenes/automation.ts#L1-L122)
- [director.ts:1-523](file://apps/companion/src/program-scenes/director.ts#L1-L523)
- [controller.ts:1-799](file://apps/companion/src/program-scenes/controller.ts#L1-L799)

## 核心组件

| 组件 | 职责 | 关键接口 |
| --- | --- | --- |
| `ProgramDirector` | 维护节目阶段与意图；每 tick 计算下一场景与切换时机 | `get()`、`tick()`、`hold()`、`takeOver()`、`resume()`、`decide()`、`currentPhase()` |
| `ProgramSceneController` | 维护活跃场景、阻塞原因、OBS 观测状态；串行执行 Take | `select()`、`selectAutomatic()`、`forceScene()`、`setWarmupScene()`、`get()` |
| `ProgramPresentationStore` | 从 `ProgramProjection` 构建 `ProgramPresentation`（完成地图统计、半场/加时统计） | `update()`、`getBreakStatistics()`、`get()` |
| `ProductionGuidanceStore` | 根据当前阶段为导播生成操作提示 | `update()`、`get()` |
| `obsReadiness` / `productionReadiness` | 输出“启动就绪”判定清单（OBS、GSI、名单、选手身份等） | `registerProductionReadiness()` |
| `startProgramAutomation` | 以 100ms 周期驱动 `director.tick()` 与 OBS 重同步 | `startProgramAutomation()` |
| `createProduction` | 管理制作生命周期（进入直播/隐藏/结束/关机）及 OBS 安全退出 | `change()`、`sessionValid()`、`automaticAllowed()` |

**章节来源**
- [director.ts:120-210](file://apps/companion/src/program-scenes/director.ts#L120-L210)
- [controller.ts:22-120](file://apps/companion/src/program-scenes/controller.ts#L22-L120)
- [presentation.ts:150-210](file://apps/companion/src/program-scenes/presentation.ts#L150-L210)
- [guidance.ts:10-40](file://apps/companion/src/program-scenes/guidance.ts#L10-L40)
- [readiness.ts:10-70](file://apps/companion/src/program-scenes/readiness.ts#L10-L70)
- [automation.ts:12-30](file://apps/companion/src/program-scenes/automation.ts#L12-L30)
- [production.ts:68-120](file://apps/companion/src/program-scenes/production.ts#L68-L120)

## 架构总览

整个管线采用“投影数据驱动 + 定时调度 + 串行 Take”的模式：

```mermaid
sequenceDiagram
    participant G as "CS2 / RivalHub"
    participant PC as "ProjectionCoordinator"
    participant AUTO as "startProgramAutomation"
    participant DIR as "ProgramDirector"
    participant CTRL as "ProgramSceneController"
    participant OBS as "ObsAdapter"
    participant BP as "BpSession"

    G->>PC: 推送 program / series / map / round
    PC-->>AUTO: getCurrent()
    AUTO->>DIR: tick()
    DIR->>DIR: currentPhase(program)
    DIR->>DIR: decide(active, phase)
    DIR->>CTRL: selectAutomatic(target, revision, valid, replayBp)
    alt target == active 且需要断言
        CTRL->>OBS: switchScene(id, {transition, valid})
    else 真正切场景
        CTRL->>OBS: switchScene(previous, id, {signal, valid})
        opt target == bp
            CTRL->>BP: command('play' | 'replay')
        end
    end
    CTRL-->>DIR: ok / retryable / cancelled
```

**图示来源** 
- [automation.ts:30-100](file://apps/companion/src/program-scenes/automation.ts#L30-L100)
- [director.ts:350-470](file://apps/companion/src/program-scenes/director.ts#L350-L470)
- [controller.ts:451-740](file://apps/companion/src/program-scenes/controller.ts#L451-L740)

### 场景到呈现（scene-to-presentation）映射

`programs-scenes.ts` 中的 `PROGRAM_SCENES` 常量是唯一可信的场景注册表，八个场景按顺序定义其 `id`、标题、前端路由路径与显示模式：

| 场景 id | 标题 | 前端路径 | 显示模式 |
| --- | --- | --- | --- |
| `waiting` | 赛前等待 | `/program/waiting` | `full_screen_graphic` |
| `matchup` | 对阵 | `/program/matchup` | `gameplay_overlay` |
| `bp` | BP | `/program/bp` | `full_screen_graphic` |
| `gameplay` | 游戏画面 | `/program` | `gameplay_overlay` |
| `halftime` | 半场 | `/program/halftime` | `full_screen_graphic` |
| `map_result` | 单图结果 | `/program/map-result` | `full_screen_graphic` |
| `intermap` | 图间 | `/program/intermap` | `full_screen_graphic` |
| `match_result` | 整场结果 | `/program/match-result` | `full_screen_graphic` |

过渡策略由 `programTransition(from, to, immediate?)` 决定：相同场景或 `matchup → gameplay` 使用 `cut`（零时长），其余默认 `fade`（切到游戏画面 150ms，其余 300ms）。

**章节来源**
- [program-scenes.ts:12-50](file://packages/protocol/src/program-scenes.ts#L12-L50)
- [program-scenes.ts:52-70](file://packages/protocol/src/program-scenes.ts#L52-L70)

### 路由决策逻辑（presentation-routes.ts）

`registerProgramPresentation` 完成三件事：

1. 订阅 `projections.subscribePresentation`，对每个入包调用 `ProgramPresentationStore.update`，构建 `halftime` 与 `completed` 历史，并通过 `record('program_break_statistics_generated', ...)` 上报半场/加时统计证据。
2. 提供 `/local/v1/program-presentation` 接口，返回 `presentation.get(document, schedule)`。
3. 组装指导数据：`ProductGuidanceStore.update(bundle, binding)`，以及注册历史成绩、广播统计、历史呈现路由。

```mermaid
flowchart TD
    Start(["订阅程序呈现"]) --> Update["ProgramPresentationStore.update"]
    Update --> Break{"存在已结算半场?"}
    Break -->|是| Record["record(program_break_statistics_generated)"]
    Break -->|否| Guidance
    Record --> Guidance["guidance.update(bundle, binding)"]
    Guidance --> Route["/local/v1/program-presentation"]
    Route --> NextRoutes["注册历史呈现与广播统计路由"]
```

**图示来源** 
- [presentation-routes.ts:20-119](file://apps/companion/src/program-scenes/presentation-routes.ts#L20-L119)

**章节来源**
- [presentation-routes.ts:20-119](file://apps/companion/src/program-scenes/presentation-routes.ts#L20-L119)

### production.ts：将场景切换到 OBS 的制作生命周期

`createProduction(options)` 管理三种工作模式：`preparation`、`live`、`hidden`，并提供以下能力：

- **enter**：进入直播，恢复自动播放、开始摄像机制作、开启统计、写入 `lastEnteredId`。
- **hide**：仅切换视图模式，不改变制作会话。
- **finish / shutdown**：确保 OBS 安全退出 —— 先 `settleAutomatic()`，再选择 waiting 场景，然后 `restoreVideo()`、`restoreProgram()`；若无法确认则标记 `obsExitState = 'unconfirmed'` 并写出 `unconfirmed` 证据。
- **begin-exit / cancel-exit**：在外部进程关闭时冻结退出意图，避免重复执行。
- **safe scene 保护**：若切换等待画面失败（`ObsActionError`、`ObsVideoError`、`ObsExitSafetyError`），`mode` 仍会回到 `preparation`，但保留 `unconfirmed` 状态，让调用方感知未完全结束。

```mermaid
stateDiagram-v2
    [*] --> preparation
    preparation --> live : "enter"
    live --> hidden : "hide"
    hidden --> live : "enter"
    live --> preparation : "finish / shutdown"
    hidden --> preparation : "finish / shutdown"
    preparation --> preparation : "shutdown（直接清理资源）"
```

**图示来源** 
- [production.ts:68-200](file://apps/companion/src/program-scenes/production.ts#L68-L200)
- [production.ts:201-598](file://apps/companion/src/program-scenes/production.ts#L201-L598)

**章节来源**
- [production.ts:68-200](file://apps/companion/src/program-scenes/production.ts#L68-L200)
- [production.ts:201-598](file://apps/companion/src/program-scenes/production.ts#L201-L598)
- [production.ts:599-811](file://apps/companion/src/program-scenes/production.ts#L599-L811)

### readiness.ts：启动就绪判定

`obsReadiness(status, active, refreshing?)` 综合 OBS 连接、集合状态、当前场景与阻塞发现项，返回单个就绪条目；`productionReadiness` 组合出准备阶段的完整就绪清单：

| 检查项 | 标签 | 就绪条件 |
| --- | --- | --- |
| `match` | 比赛资料 | `operator.matchContext.summary !== null` |
| `gameplay` | 比赛画面 | `scenes.available.includes('gameplay')` |
| `radar` | 雷达 | 遥测新鲜且地图名非空且至少一名选手 |
| `matchup` | 对阵画面 | `scenes.available.includes('matchup')` |
| `bp` | BP 画面 | `scenes.available.includes('bp')` |
| `identity` | 选手身份 | `operator.identity.state === 'matched'` |
| `game-data` | 游戏连接 | `operator.runtime.telemetryFreshness === 'fresh'` |
| `obs` | OBS | 见 `obsReadiness` |

当 OBS 观察异常抛出 `ObsVideoError.observation_changed` 时，`refreshing` 标志被设为 true，UI 可提示“正在刷新 OBS 状态”。

**章节来源**
- [readiness.ts:10-70](file://apps/companion/src/program-scenes/readiness.ts#L10-L70)
- [readiness.ts:72-147](file://apps/companion/src/program-scenes/readiness.ts#L72-L147)

### guidance.ts：对导播的操作提示

`ProductionGuidanceStore` 基于当前阶段计算导播任务、下一步建议与提示信息：

- `phase` 映射：`postmatch` → `match_end`，`intermap` → `map_end`，`[gameplay, halftime, overtime_break]` → `live`，其余 → `pre_match`。
- `task`：赛后收尾 / 准备下一图 / 比赛进行中 / 完成开播检查。
- `nextStep`：如“核验本图数据，准备下一图房间”、“检查 CS2 与比赛数据”、“选择或创建比赛”。
- `interMapReminder`：当某图已结束且下一图尚未开始时，超过 600 秒才会弹出提醒。
- `rivalhubUrl`：在线匹配上下文下生成 RivalHub 链接。

`registerProductionGuidance` 暴露 `/local/v1/production-guidance`，并在其中读取哔哩哔哩推流状态填充 `bilibili` 字段。

**章节来源**
- [guidance.ts:10-120](file://apps/companion/src/program-scenes/guidance.ts#L10-L120)
- [guidance.ts:121-206](file://apps/companion/src/program-scenes/guidance.ts#L121-L206)

### desktop-overlay.ts：桌面覆盖层显示机制

桌面覆盖层用于在本地演示窗口中控制 HUD 小部件的可见性：

- **持久化**：若传入路径，从同一目录下的 JSON 文件读取 `enabled` / `visibility`；写入时通过 `replaceDurableJson` 原子替换。
- **校验**：`visibility` 的值必须是 `HUD_WIDGET_IDS` 中存在的键，且值为布尔值。
- **并发**：`revision` 机制防止并发覆盖冲突（返回 409）。
- **授权**：仅允许 `loopback` 模式与合法的 LocalWebOrigin。
- **API**：`GET /local/v1/desktop-overlay` 读视图，`POST /operator/desktop-overlay` 写配置。
- **作用域**：`registerDesktopOverlayRuntime` 将其挂载到独立的 scope 下，路径拼接自 tournament 目录。

**章节来源**
- [desktop-overlay.ts:1-81](file://apps/companion/src/program-scenes/desktop-overlay.ts#L1-L81)

### automation.ts：自动化策略与 operator 干预优先级

`startProgramAutomation(log, options)` 是运行时入口：

1. 绑定 `sceneController.attachDirector(director)`。
2. 启动 `setInterval(... , 100)` 定时器，`unref()` 使其不影响进程退出。
3. 每次迭代：
   - 调用 `sceneController.reconcileObs(sessionValid && automaticAllowed)`，必要时关闭紧凑 BP。
   - 调用 `director.tick()` 推进编排。
   - 记录决策差异（`program_automation_decision`）。
   - 驱动媒体与游戏音频策略（半场/比赛音效）。

**operator 干预优先级**高于自动编排：

- 控制器通过 `controlGeneration` / `expectedRevision` 校验，任何手动 `select()`、`setWarmupScene()`、`setManual()` 都会 `interruptAutomatic()`。
- `ProgramDirector.isHeld()` / `isHeld()` 返回值决定是否继续自动执行。
- 生产生命周期在 `enter` / `finish` 时也会 `holdAutomatic()` / `pauseAutomatic()`。
- 人工取台后 `takeOver()` 记录临时接管阶段，直到当前阶段变化才自动释放。

**章节来源**
- [automation.ts:12-122](file://apps/companion/src/program-scenes/automation.ts#L12-L122)
- [controller.ts:30-120](file://apps/companion/src/program-scenes/controller.ts#L30-L120)
- [director.ts:201-235](file://apps/companion/src/program-scenes/director.ts#L201-L235)

### Director：节目规则自动编排

`ProgramDirector` 的职责可归纳为：

1. **阶段计算**：`programPhase()` 与 `currentPhase()` —— 依据系列赛状态、地图名称、地图阶段、遥测 freshness、边界领先毫秒数计算当前阶段（`prematch` / `warmup` / `gameplay` / `halftime` / `overtime_break` / `intermap` / `postmatch`）。
2. **决策函数**：`decide(p, active, phase)` —— 返回 `{ scene, condition, take, replayBp? }`。
3. **调度器**：`tick()` —— 累计 elapsed 时间，应用业务门控，最终通过 `scenes.selectAutomatic()` 执行切换。

#### decide 的主要分支

```mermaid
flowchart TD
    Start(["decide(active, phase)"]) --> P1{"phase 属于 prematch/warmup/intermap/postmatch?"}
    P1 -->|是| R1["计算 following：postmatch=match_result<br/>intermap=intermap<br/>warmup=warmupChoice<br/>prematch=waiting"]
    R1 --> R2["isResult 且 resultShown=false → take('map_result')"]
    R2 --> R3["isResult 且 active=map_result 且未到 mapResultMs → wait(following)"]
    R3 --> R4["warmupChanged → take(warmupChoice)"]
    R4 --> R5["首次 BP 未播放且 BP 就绪 → take('bp') 或取 following"]
    R5 --> P2
    P2{"phase ∈ {halftime, overtime_break}?"} -->|是| H1["await 结算边界 → take/halftime"]
    P2 -->|否| G1["telemetry 未 fresh → wait(null)"]
    G1 --> G2{"freezetime 首回合?"}
    G2 -->|是 & hudDue → GTake["take('gameplay')"]
    G2 -->|hudDue → GTake|
    G2 -->|否 & introBudget ≥ shortIntroMs → GMatchup["take('matchup')"]
    G2 -->|其他 → GGameplay["take('gameplay')"]
    GTake --> Matchup{"active==matchup 且 introStarted?"}
    Matchup -->|是| IntroWait["wait 'gameplay' 直至 introDurationMs"]
    Matchup -->|否| GamePlayWait["wait 'map_result' 或 'halftime'"]
```

**图示来源** 
- [director.ts:236-430](file://apps/companion/src/program-scenes/director.ts#L236-L430)

关键细节：

- **首回合 BP 回顾**：当 `active == 'bp'` 且 `introStarted` 成立且 `elapsed < bpRecapMs()` 时等待游戏画面；否则可切入 `matchup` 或对局板。
- **hud 领先门控**：`hudDue()` 判断应在开球前多久提前切换到游戏画面上游（`timings.hudLeadMs`）。
- **GG 滞留**：`ggUntil` 在常规时段内保留 GG 提示（`timings.ggHoldMs`），避免立刻切走。
- **half-time 边界判定**：`settledRegulationBreak()` 只有在 `ct+t == 12`（或 12-12 加时）且轮次满足时才视为已结算。

#### tick 的执行序列

`tick()` 在每次周期中：

1. 更新 `view.gg`、`inFlight`、`generation`。
2. 计算 `producing = production() && origin !== 'fixture'`。
3. 更新 `phase`、`elapsed`、`mapKey`。
4. 调用 `decide()` 得到目标场景。
5. 判定 `ready = obsWritable && producing && taking && !held && !blocked && !retrying`。
6. 若未阻塞且有效，通过 `scenes.selectAutomatic(target, revision, valid, replayBp)` 实际切换；成功则重置 `elapsed`，失败则设置 `nextAttemptAt` 延迟重试。

```mermaid
flowchart TD
    TStart(["tick()"]) --> GetState["读取 program / operator / active / phase"]
    GetState --> Phase["currentPhase(program)"]
    Phase --> Decide["decide(p, active, phase)"]
    Decide --> Ready{"obsWritable && producing<br/>&& taking && !held && !blocked"}
    Ready -->|否| SetView["设置 view.readiness=waiting / reason"]
    Ready -->|是| Select["scenes.selectAutomatic(target, revision, valid, replayBp)"]
    Select --> Ok{"result.ok ?"}
    Ok -->|否| Retry["nextAttemptAt += (retryable ? 1s : 8s)<br/>mode=blocked"]
    Ok -->|是| Commit["reset elapsed / scene / firstBpPlayed<br/>mark intro/result shown"]
    Retry --> TEnd(["返回"])
    Commit --> TEnd
```

**图示来源** 
- [director.ts:350-523](file://apps/companion/src/program-scenes/director.ts#L350-L523)

**章节来源**
- [director.ts:236-523](file://apps/companion/src/program-scenes/director.ts#L236-L523)

### SceneController：人工介入与 Presentation 路由切换

`ProgramSceneController` 的核心流程：

- **`select(id, expectedRevision)`**：串行排队后调 `selectSerial`；成功则回调 `director.takeOver()` 通知导演“人工接管”。
- **`selectAutomatic(id, revision, valid, replayBp)`**：用于自动编排，携带 `valid` 谓词在每次内部重试点再次校验。
- **`setWarmupScene(scene, revision)`**：持久化热身偏好、中断自动编排、尝试应用。
- **`setManual(resume?)` / `resumeAutomatic(revision)`**：在人工与自动之间切换。

#### blockedReason 的阻塞规则

`blockedReason(id, automatic?)` 返回具体中文原因字符串，包括：

- 升级未就绪 → “Mizar 正在准备升级……”
- 游戏数据未就绪（仅限自动模式）→ “比赛数据未就绪，当前播出场景保持不变。”
- BP 数据未就绪 → “BP 数据尚未就绪……”
- 比赛资料未就绪 → “请先选择并保存比赛资料……”
- 选手身份不一致 → “当前游戏选手与所选比赛不一致……”
- 地图未绑定 → “当前游戏尚未对应到比赛地图……”
- 半场统计不可信 → “尚无可信的半场阶段信息。”

#### OBS 回退与安全

`selectSerial` 中处理三类情况：

1. **目标已为当前场景**：通过 `switchScene(id, { transition: programTransition(id, id, true), valid })` 重新断言 OBS 当前场景，同时处理紧凑 BP 的重置逻辑。
2. **真正切场景**：
   - 先关闭旧紧凑 BP 与 `finishSceneExit()`。
   - 若为 `bp` 且要求紧凑模式，尝试 `switchObs('gameplay')` + `switchBpCompact(true)`，失败回退到全屏 BP。
   - 使用 `AbortController` 取消仍在进行的自动过渡。
   - `urgent = id == 'gameplay' && (round.phase == 'live' || freezetime ≤ 5s)`，紧急情况下使用 `Cut` 而非 `Fade`。
   - 切换成功后执行 `replay()` / `command('play')`，标记 `obsSceneUnknown = false`。
3. **失败回退**：
   - 捕获错误后调用 `rollback()`：若紧凑 BP 处于 on/unknown，尝试关闭它；最后用 `switchObs(this.active, { transition: programTransition(id, this.active, true) })` 切回原场景（注意这里传的是 `this.active` 即**上一个场景**），从而“保持上一场景”。
   - 区分结构化错误类型：`ObsExitSafetyError` / `ObsVideoError` → 不可重试；其他 → `retryable: true`。

```mermaid
flowchart TD
    SStart(["selectSerial(id, ...)"]) --> Valid{"valid() ?"}
    Valid -->|否| RetCancel["return {cancelled=true, message='保持当前场景'}"]
    Valid -->|是| Block{"blockedReason ?"}
    Block -->|有| RetBlocked["return {retryable=false, message=阻塞原因}"]
    Block -->|无| Same{"active == id ?"}
    Same -->|是| Reassert["reassert：switchScene(id) 重试 OBS"]
    Reassert --> ReOk{"ok ?"}
    ReOk -->|是| Done([success])
    ReOk -->|否| RollbackRe["rollback 回原场景"]
    Same -->|否| Switch["关闭紧凑BP → switchObs(previous, id)"]
    Switch --> ObsOk{"切换成功?"}
    ObsOk -->|是| Post["play/replay / setActive=false"]
    ObsOk -->|否| Rollback["rollback：切回 active 并返回 message"]
    Post --> Done
```

**图示来源** 
- [controller.ts:451-740](file://apps/companion/src/program-scenes/controller.ts#L451-L740)

#### 与 OBS 的连接（obs-scenes.ts）

`createProgramScenes(projections, bpSession, obs, ...)` 构造 `ProgramSceneController`：

- 包装 `obs.switchScene(id, options)`，通过 `connection.subscribe('CurrentProgramSceneChanged')` 观察真实切屏结果，写入 session journal；若 `code` 等于 `'OBS 未切入目标场景。'` 则归类为 `scene_not_selected`。
- 注入 `switchToWaitingForExit`、`switchBpCompact`、`gameBackgroundReady` 与 `obsWritesAllowed()`。
- `connectProgramScenes` 监听 `onBpDisconnect`、`onProgramChanged`、`onConfigurationChanged`，把事件转交给 `ProgramSceneController.obsProgramChanged(...)`、`obsConfigurationChanged()` 与 `production.invalidateObsExit()`。

**章节来源**
- [controller.ts:22-200](file://apps/companion/src/program-scenes/controller.ts#L22-L200)
- [controller.ts:201-450](file://apps/companion/src/program-scenes/controller.ts#L201-L450)
- [controller.ts:451-799](file://apps/companion/src/program-scenes/controller.ts#L451-L799)
- [obs-scenes.ts:1-152](file://apps/companion/src/program-scenes/obs-scenes.ts#L1-L152)

### presentation.ts：scene-to-presentation 数据构建

`ProgramPresentationStore` 将 `ProgramProjection` 收敛为更窄的 `ProgramPresentation`：

- **冻结键**：`key = [producerInstanceId, liveSessionId, matchId, format, entryA, entryB]`，键变化则清空累积值，避免跨比赛污染。
- **`hasFrozenMapResult`**：判定已完成地图统计是否已被锁定（对比 cursor 三个字段）。
- **`settledRegulationBreak`**：根据 ct/t 得分与轮次判断 `halftime` / `overtime_break`。
- **`summarizeMap`**：生成 `MapSummary`，含 a/b 双方各 5 名选手。
- **`update`**：
  - 若 `coreBreakReady` 成立，解析 `halftime`，用 Core 中场数据推导两侧阵营（`sideA/sideB`），支持“缺失侧推断”，并合并 observed-only 玩家；当存在已证明的十人半场时保留历史证据，即使后续帧丢失阵容也能回放。
  - 若当前图为已完成地图，`summarizeMap` 加入 `completed`（最多 5 条）。
  - 比对前后两帧的 cursor / score / player id 集合，仅当新增玩家已存在于 `finalLineups` 时才接受变更，以保证“完整指标组不被后续帧丢失证据破坏”。
- **`get(document, schedule)`**：附加赛事 Logo、排期卡、上下场赛程卡片。

**章节来源**
- [presentation.ts:20-60](file://apps/companion/src/program-scenes/presentation.ts#L20-L60)
- [presentation.ts:62-150](file://apps/companion/src/program-scenes/presentation.ts#L62-L150)
- [presentation.ts:151-435](file://apps/companion/src/program-scenes/presentation.ts#L151-L435)

## 依赖关系分析

```mermaid
graph LR
    PS["protocol/program-scenes.ts"] --> DIR
    PS --> CTRL
    PS --> PRESENT

    PC["ProjectionCoordinator"] --> DIR
    PC --> CTRL
    PC --> PRESENT

    OBS["ObsAdapter"] --> CTRL
    OBS --> PROD

    BP["BpSession"] --> CTRL

    PROD --> CTRL
    AUTO["automation.ts"] --> DIR
    AUTO --> CTRL
    ROUTES["presentation-routes.ts"] --> PRESENT
    ROUTES --> GUID["guidance.ts"]
    READY["readiness.ts"] --> CTRL
    DESK["desktop-overlay.ts"] -.-> CTRL
```

**图示来源** 
- [program-scenes.ts:12-50](file://packages/protocol/src/program-scenes.ts#L12-L50)
- [automation.ts:12-30](file://apps/companion/src/program-scenes/automation.ts#L12-L30)
- [director.ts:1-40](file://apps/companion/src/program-scenes/director.ts#L1-L40)
- [controller.ts:1-30](file://apps/companion/src/program-scenes/controller.ts#L1-L30)
- [presentation-routes.ts:20-50](file://apps/companion/src/program-scenes/presentation-routes.ts#L20-L50)

### 耦合度评估

- `ProgramDirector` 与 `ProgramSceneController` 双向引用（director 调用 `scenes.selectAutomatic`，controller 调用 `director.takeOver()` / `hold()` / `interrupt()`），但耦合集中在两个方法上，属于有意设计的协作契约。
- `ProgramPresentationStore` 是纯数据转换层，无副作用，与控制器解耦良好。
- `automation.ts` 通过注入的方式持有各对象，避免了顶层强耦合。
- `controller.ts` 同时依赖 `BpSession` 与 `ObsAdapter`，但均通过构造函数注入，测试友好。

**章节来源**
- [director.ts:1-40](file://apps/companion/src/program-scenes/director.ts#L1-L40)
- [controller.ts:1-30](file://apps/companion/src/program-scenes/controller.ts#L1-L30)
- [presentation.ts:151-210](file://apps/companion/src/program-scenes/presentation.ts#L151-L210)

## 性能考量

| 关注点 | 实现方式 |
| --- | --- |
| 调度频率 | 固定 100ms 定时器，`unref()` 不影响进程退出 |
| 时序误差 | `elapsed` 累加时使用 `Math.min(1000, Math.max(0, time - lastTime))` 限制单次增量 |
| 超时预算 | `DEFAULT_PROGRAM_TIMINGS` 集中管理各阶段毫秒预算，`programTransition` 叠加 `switchBudgetMs` |
| 串行访问 | `enqueueSerial` 串行执行所有切换与紧凑 BP 操作，避免竞态 |
| 观测去抖 | `reconcileObs` 以 5000ms 为下次最小时间点去抖；`RepeatedDiagnostic` 去重观测诊断 |
| 数据裁剪 | `completed` 数组仅保留最近 5 条地图统计，`presentations` 的 `previous/next` 仅存赛程卡片 |
| 日志体积 | `automation.ts` 仅在 `program_automation_decision` 签名变化时记录一次 |

**章节来源**
- [director.ts:22-35](file://apps/companion/src/program-scenes/director.ts#L22-L35)
- [director.ts:350-370](file://apps/companion/src/program-scenes/director.ts#L350-L370)
- [controller.ts:240-260](file://apps/companion/src/program-scenes/controller.ts#L240-L260)
- [automation.ts:100-122](file://apps/companion/src/program-scenes/automation.ts#L100-L122)

## 故障排查指南

### 常见失败原因与回退行为

| 故障类别 | 现象 | 系统行为 |
| --- | --- | --- |
| OBS 未接入 | `connection === undefined` 或集合不在 `managed` | `obsWritesAllowed()` 返回 false，`ready` 为 `waiting`，`mode = 'preparation'` |
| OBS 断开 | `obsProgramChanged('disconnected', ...)` | `obsSceneUnknown = true`，触发 OBS 重连与 `reconcileObs` |
| OBS 切场景未完成 | 抛出 `ObsActionError` | `retryable: false`，回退到上一场景，消息“OBS 场景切换未完成，当前播出场景保持不变。” |
| 视频事务失败 | 抛出 `ObsVideoError` | `retryable: false`，回退上一场景 |
| 退出安全失败 | 抛出 `ObsExitSafetyError` | 消息来自 error.message，回退上一场景 |
| BP 数据未就绪 | BP  projection 为 null | `blockedReason('bp')` 返回原因，拒绝切换 |
| 选手名单不匹配 | `operator.identity.state == 'mismatch'` | `blockedReason` 返回不一致提示 |
| 遥测中断 | `program.status.telemetry !== 'fresh'` | `decide` 返回 `wait(null, '等待当前比赛遥测恢复。')`，`readiness.blockCause = 'telemetry'` |
| 半场比赛边界不可信 | `settledRegulationBreak` 返回 null | `blockedReason('halftime')` 返回“尚无可信的半场阶段信息。” |

### 重试与告警策略

- **自动重试延迟**：`nextAttemptAt = now() + (retryable ? 1_000 : 8_000)`，即结构性失败立即放弃，非结构性失败 1 秒后重试；超时后再次评估 `ready` 条件。
- **导演级失败诊断**：`RepeatedDiagnostic` 在 `directorFailure.record('program_director_failed', ...)` 中附带 `scope`、`kind`、`error`；恢复后调用 `clear('program_director_recovered')`。
- **OBS 诊断**：`obsErrorEvidence(error, password)` 收集错误证据，失败 key 去重，避免重复上报。
- **OBS 退出未确认**：`obsExitState` 在异步链路中可能被置为 `unconfirmed`，并调用 `options.warn({ stage: 'production_safe_scene', err }, 'OBS exit state unconfirmed')`。
- **退出状态落盘**：`scheduleObsExit` 在最终态写入 `obsExit.record('confirmed' \| 'unconfirmed')`。
- **决策日志**：每 tick 记录 `program_automation_decision`，仅当 `JSON.stringify(evidence)` 发生变化时才写入。

```mermaid
flowchart TD
    FStart(["场景切换失败"]) --> Try{"retryable ?"}
    Try -->|否| FailNoRetry["保持上一场景<br/>message 标注原因"]
    Try -->|是| Wait["nextAttemptAt += 1s"]
    Wait --> Alert["log.warn：program_reconciliation pending<br/>或 director_failure"]
    FailNoRetry --> Alert
    Alert --> Exit(["待下一次 tick 重新评估 ready"])
```

**图示来源** 
- [director.ts:440-470](file://apps/companion/src/program-scenes/director.ts#L440-L470)
- [automation.ts:55-90](file://apps/companion/src/program-scenes/automation.ts#L55-L90)
- [controller.ts:700-740](file://apps/companion/src/program-scenes/controller.ts#L700-L740)

**章节来源**
- [automation.ts:30-95](file://apps/companion/src/program-scenes/automation.ts#L30-L95)
- [director.ts:440-523](file://apps/companion/src/program-scenes/director.ts#L440-L523)
- [controller.ts:700-740](file://apps/companion/src/program-scenes/controller.ts#L700-L740)
- [production.ts:120-200](file://apps/companion/src/program-scenes/production.ts#L120-L200)

## 结论

Mizar 的 Program 场景与导演管线围绕“投影数据 → 阶段判定 → 场景决策 → OBS 物理切换”这一清晰链路设计：

- `program-phase` 与 `currentPhase` 依据系列赛与地图数据精准划分七个节目阶段；
- `ProgramDirector.decide` 结合遥测 freshness、边界结算、BP 就绪、hud 预算、GG 滞留、半场比赛结算等业务规则，产出目标场景与切换时机；
- `ProgramSceneController` 在保证串行、撤销、紧凑 BP 兼容、OBS 观测一致的前提下执行切换，失败时回退至上一场景并按错误类型决定是否重试；
- `ProgramPresentationStore` 和 `ProductionGuidanceStore` 分别负责面向界面的展示事实构建与面向导播的人机提示；
- `production.ts` 保障制作生命周期的安全进出与退出状态的幂等落盘；
- `automation.ts` 以 100ms 周期统一驱动整个闭环，并用 `RepeatedDiagnostic` 对导演失败进行降噪诊断。

典型调用链路为：

```
director.tick()（100ms 周期）
  → director.decide() / currentPhase()
  → sceneController.selectAutomatic(target, revision, valid, replayBp)
  → controller.selectSerial()
  → obsScenes.switch(sceneName)（经由 createProgramScenes 封装）
```

当切换失败时，系统遵循以下回退策略：**保持上一场景**（`rollback` 切回 `this.active`）、按错误类型决定是否**重试**（1 秒 / 永不重试）、并通过 `program_automation_decision`、`program_director_failed`、`obs_scene_switch` 等日志渠道进行**告警上报**。人工操作始终优先于自动编排，任何 `select()` / `setWarmupScene()` / `setManual()` 都会中断自动循环，而 `takeOver()` 可在人工取台后保留一段临时接管期。

[本节不引用具体源码文件]