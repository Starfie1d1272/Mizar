# Demo 彩排子系统

<cite>
**本文引用的文件**   
- [DemoTestController](file://apps/companion/src/demo-test/controller.ts)
- [DemoTestController README](file://apps/companion/src/demo-test/README.md)
- [Demo 写操作隔离守卫](file://apps/companion/src/demo-test/mutation-guard.ts)
- [重放会话实现](file://packages/replay/src/session.ts)
- [重放包导出](file://packages/replay/src/index.ts)
- [CS2 遥测入站](file://apps/companion/src/telemetry/program-ingress.ts)
- [制作生命周期](file://apps/companion/src/program-scenes/production.ts)
- [Rivals 预演数据驱动](file://apps/companion/src/match-context/rivals-rehearsal.ts)
- [Rivals 预演示例](file://fixtures/rivals-rehearsal/rivals-rehearsal.generated.json)
- [Companion 应用装配](file://apps/companion/src/app.ts)
- [Demo 测试界面](file://apps/web/src/preparation/DemoTestPanel.tsx)
- [Runtime 边界测试](file://apps/companion/test/runtime-boundaries.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详解](#组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与隔离特性](#性能与隔离特性)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：从选择 Demo 到 HUD 核对的完整调用路径](#附录从选择-demo-到-hud-核对的完整调用路径)

## 引言

Mizar 彩排子系统的目标是让 Host、调试工具和 QA 流程在不影响线上比赛状态的前提下，回放 CS2 观测数据、驱动 `ProgramRuntime` 产生广播快照，并核验雷达投影、HUD 布局与各场景切场。它不是普通媒体播放器：回放的数据仍经过 Mizar 的核心数据流，但最终不应触发正式输出、音乐播放或远程平台写入。

子系统承担三层职责：

| 层面 | 责任 | 关键产物 |
|---|---|---|
| 本地 Demo 试播 | 用同一 Companion 和 `ProgramRuntime` 重放真实 Demo | 受保护的重试标记、唯一运行时绑定、等待画面恢复 |
| Rivals 预演 | 按固化 JSON 载入赛程、场次与遥测 | 可逐步推进的场景与赛事上下文 |
| 重放框架 | 提供离散帧指针、事件查找和时间基线 | 面向 Presentation 的只读快照 |

需要特别注意命名差异：仓库同时存在“Demo 彩排/试播”“Rivals 预演”和通用“ReplaySession”。Demo 彩排侧重于真实 Demo 文件和 GSI 流的闭环校验；Rivals 预演侧重固定样例；ReplaySession 则是独立于前两者的时间轴抽象层。

## 项目结构

Demo 相关代码分布在四个层次：

```mermaid
graph TB
    Web["Web 准备页<br/>DemoTestPanel"] --> Api["Companion HTTP 接口"]
    Api --> Controller["DemoTestController"]
    Controller --> Guard["MutationGuard 请求守卫"]
    Controller --> Production["Production 制作生命周期"]
    Controller --> Runtime["ProgramRuntime"]
    Controller --> Scenes["ProgramSceneController"]
    Controller --> Context["MatchContextController"]
    Controller --> OutputQuarantine["Output 隔离控制"]
    GSI["CS2 遥测入站"] --> Controller
    Rehearsal["RivalsRehearsal"] --> Context
    Rehearsal --> Scenes
    Replay["ReplaySession"] --> Presentation["Presentation 与 HUD"]
```

**图示来源**   
- [DemoTestController:1-200](file://apps/companion/src/demo-test/controller.ts#L1-L200)
- [RivalsRehearsal:1-200](file://apps/companion/src/match-context/rivals-rehearsal.ts#L1-L200)
- [ReplaySession:1-80](file://packages/replay/src/session.ts#L1-L80)
- [Companion 应用装配:500-560](file://apps/companion/src/app.ts#L500-L560)

### 目录职责对照

| 路径 | 主要职责 |
|---|---|
| `apps/companion/src/demo-test/controller.ts` | Demo 生命周期、请求校验、GSI 过滤、第一次 Gameplay Take、恢复标记管理 |
| `apps/companion/src/demo-test/mutation-guard.ts` | 在 Demo 活动期拒绝非预期的线上资源修改 |
| `packages/replay/src/session.ts` | 不触碰游戏状态的帧指针调度器 |
| `apps/companion/src/match-context/rivals-rehearsal.ts` | 加载 `fixtures/rivals-rehearsal` 样例并驱动场次、地图与遥测 |
| `apps/companion/src/telemetry/program-ingress.ts` | 在 Demo 活动期间限制正式遥测记录与发布行为 |
| `apps/companion/src/program-scenes/production.ts` | 统一管理直播生命周期与退出恢复 |
| `apps/companion/src/app.ts` | 组装 Controller、Guard、Production 和本地路由 |

**章节来源**   
- [DemoTestController README:1-30](file://apps/companion/src/demo-test/README.md#L1-L30)
- [Companion 应用装配:500-560](file://apps/companion/src/app.ts#L500-L560)

## 核心组件

### DemoTestController

`DemoTestController` 是彩排子系统的中央控制器。它不直接保存 Demo 二进制，也不接收 `.dem` 路径；Host 负责启动受管 CS2、提交播放请求、确认恢复结果。Controller 通过持久化标记建立安全边界，并通过 `ProgramRuntime.resetSession(true)` 切换到只属于本次试播的资源集合。

关键状态如下：

| 字段 | 含义 | 安全意义 |
|---|---|---|
| `marker` | 含版本、`requestId` 和队伍名称的持久标识 | 断线后可重新进入恢复 |
| `phase` | `idle`、`starting`、`playing`、`stopping`、`recovery` | 决定命令是否合法 |
| `busy` | 单操作串行锁 | 防止并发 begin / finish |
| `taken` | 已接受首次 Gameplay Take | 避免反复尝试切换 |
| `nextTakeAttemptAt` | 下一次自动 Take 的最早时间 | 抑制 GSI 风暴导致的重复日志与切场 |

生命周期命令统一由 `command` 处理，参数使用 Zod 判别联合进行结构校验。失败响应包含稳定的机器码、阶段和 `operationId`，便于诊断包与日志对齐。

**章节来源**   
- [DemoTestController:36-120](file://apps/companion/src/demo-test/controller.ts#L36-L120)
- [DemoTestController:201-360](file://apps/companion/src/demo-test/controller.ts#L201-L360)
- [DemoTestController:360-461](file://apps/companion/src/demo-test/controller.ts#L360-L461)

### 写操作隔离守卫

`createDemoMutationGuard` 在 Fastify 请求管道中拦截 `/operator/*` 请求：

- 如果既没有处于“待试播”也没有真正激活 Demo，则把非 `/operator/runtime/*` 的变更请求加入 `formalMutations`。
- 如果正在进入或已经处于 Demo，则默认返回 `409 demo_test_active`，只放行必要的运行时、生产配置与编排接口。
- 当 Demo 活动时，摄像机的 `/operator/orchestration` 必须来自 `canUseCamera` 允许的动作，否则会返回 `demo_camera_manual_only`。
- `waiting` 场景可以随时切换；其他节目场景进入后，只有在 Demo 为 `playing` 且遥测就绪时才放行。

这个设计保证 Demo 不会轻易覆盖正式资料，同时也允许 Host 手动维持需要的等待画面和摄像头状态。

**章节来源**   
- [Demo 写操作隔离守卫:1-68](file://apps/companion/src/demo-test/mutation-guard.ts#L1-L68)

### RivalsRehearsal

`RivalsRehearsal` 不是 Demo 播放器。它读取 `fixtures/rivals-rehearsal/rivals-rehearsal.generated.json`，验证：

1. 示例版本为 `mizar.rehearsal.v2`；
2. 赛程窗口有效；
3. 焦点比赛的 manifest 存在；
4. `stageIndices` 以第 0 项开始、以最后一项结束且不递减；
5. gameplay 或 halftime 阶段的遥测 map name 与期望地图一致；
6. 遥测载荷能通过 GSI 适配校验。

`stage(index)` 会根据目标阶段改写匹配分数、比赛状态、完成图列表，并把对应遥测作为 `TelemetryObservation` 派发出去。地图不匹配的样例会在加载时抛出异常，而不是进入错误地图的渲染结果。

**章节来源**   
- [Rivals 预演数据驱动:1-200](file://apps/companion/src/match-context/rivals-rehearsal.ts#L1-L200)
- [Rivals 预演数据驱动:200-377](file://apps/companion/src/match-context/rivals-rehearsal.ts#L200-L377)

### ReplaySession

`ReplaySession` 是一个时间轴框架。它维护 discrete frame 与 event 指针，并通过 `scheduler.setTimeout` 推送到下一个可见帧。

它的约束很严格：

- 至少有一帧；
- 每帧 `cursor.captureIndex` 必须等于其数组索引；
- `scheduledElapsedUs` 非递减；
- 回放速度必须为正数；
- seek 目标必须能由 `ReplaySessionSource.rebuild` 重建；
- 当前捕获索引必须与 rebuild 返回结果一致。

这套契约使得演示层可以信任 `current`、`currentIndex`、`currentEventId`，而不必自行判断帧是否稳定。

**章节来源**   
- [重放会话实现:1-200](file://packages/replay/src/session.ts#L1-L200)
- [重放会话实现:200-321](file://packages/replay/src/session.ts#L200-L321)
- [重放包导出:1-10](file://packages/replay/src/index.ts#L1-L10)

## 架构总览

```mermaid
sequenceDiagram
    participant Host as "Host 与桌面端"
    participant Web as "Web 准备页"
    participant Local as "Companion 本地 API"
    participant TestCtrl as "DemoTestController"
    participant Prod as "Production 生命周期"
    participant RT as "ProgramRuntime"
    participant Ctx as "MatchContextController"
    participant Scene as "ProgramSceneController"
    participant Ingress as "CS2 遥测入站"
    participant Obs as "OBS"

    Host->>Local: POST /operator/runtime/demo-test，action=begin
    Local->>TestCtrl: command(begin)
    TestCtrl->>Prod: prepareTrial(async)
    Prod-->>TestCtrl: true
    TestCtrl->>RT: flushSeriesProgressCheckpoint
    TestCtrl->>Local: 写入 demo-test.json
    TestCtrl->>Obs: quarantineOutput(true)
    TestCtrl->>RT: resetSession(true)
    TestCtrl->>Ctx: beginTemporary(trialDocument)
    TestCtrl->>Scene: hold()
    Web->>Local: GET /local/v1/demo-test
    Host->>Local: POST action=playing
    TestCtrl->>Scene: selectAutomatic(gameplay)
    Scene->>Obs: take Gameplay
    Ingress->>TestCtrl: observationAccepted()
    TestCtrl->>Scene: selectAutomatic(gameplay)
    Note over Ingress,RT: dataReady 为真后，正式遥测继续进入 Runtime，但录制策略由入站入口控制
```

**图示来源**   
- [DemoTestController:201-360](file://apps/companion/src/demo-test/controller.ts#L201-L360)
- [CS2 遥测入站:1-98](file://apps/companion/src/telemetry/program-ingress.ts#L1-L98)
- [Companion 应用装配:500-560](file://apps/companion/src/app.ts#L500-L560)

## 组件详解

### Demo 生命周期边界

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Recovery : "发现 demo-test.json"
    Recovery --> Starting : "begin 通过前置检查"
    Starting --> Playing : "playing"
    Playing --> Stopping : "finish"
    Stopping --> Recovery : "OBS 等待退出未确认"
    Recovery --> Idle : "complete 正式恢复"
    Starting --> Idle : "cancel"
    Playing --> Idle : "complete 后正常退出"
```

**图示来源**   
- [DemoTestController:36-120](file://apps/companion/src/demo-test/controller.ts#L36-L120)
- [DemoTestController:201-360](file://apps/companion/src/demo-test/controller.ts#L201-L360)

#### begin：为什么不会写入正式系列状态

`begin` 只做受控准备：

1. 若已处于 Demo 活动期，相同 `requestId` 返回现有视图；不同 ID 返回 `demo_test_already_active`。
2. 检查存储可用性、制作准备态、OBS 连接和非推流状态。
3. 写入带 UUID 的 `demo-test.json`。
4. 调用 `quarantineOutput(true)` 隔离输出。
5. 调用 `runtime.resetSession(true)` 生成新 session/source generation。
6. 调用 `context.beginTemporary(trialDocument)` 创建无选手名单、无赛事、BO1 的临时绑定。
7. `director.hold()` 阻止自动化切换。
8. 将阶段设为 `starting`，并初始化第一次 Gameplay Take 的重试计时。

这个顺序很重要：只有 `prepareTrial` 成功才保留标记；只有正式 checkpoint 刷新后才恢复数据一致性；只有输出被隔离后才切换 session。

#### playing：遥测就绪才触发首次 Take

`playing` 只是把 phase 推进到 `playing` 并保持 director hold。真正的第一次 Gameplay Take 延迟到 `observationAccepted()`：

- 仅在接受到遥测且 `dataReady()` 为真时；
- 不能重复取；
- 不能处于 pending 或冷却期；
- 成功后设置 `taken`，失败则进入 5 秒以上退避重试。

**章节来源**   
- [DemoTestController:201-360](file://apps/companion/src/demo-test/controller.ts#L201-L360)
- [DemoTestController:360-415](file://apps/companion/src/demo-test/controller.ts#L360-L415)

#### finish：先停自动逻辑，再回到准备态

`finish` 的流程更谨慎：

```mermaid
flowchart TD
    Finish["收到 finish"] --> Phase["阶段转为 stopping"]
    Phase --> Session["重置为 temporary session"]
    Scene["选等待退出画面"] --> Confirm{"等待画面是否确认"}
    Confirm -->|成功| Mark["waitingConfirmed = true"]
    Confirm -->|失败| Diagnose["记录 waiting_scene 诊断"]
    Mark --> State["阶段转为 recovery"]
    Diagnose --> State
    State --> Exit["complete 后正式恢复"]
```

**图示来源**   
- [DemoTestController:321-360](file://apps/companion/src/demo-test/controller.ts#L321-L360)

#### complete：恢复正式环境并清理标记

`complete` 可能走两条路：

1. **本机恢复未完成**：先校验磁盘上 marker 的 `requestId`，写入 `localRestored: true`，然后进入 `obs_recovery_handoff`。
2. **本机已恢复**：立即 `resetSession(false)`、调用 `restoreFormal()`、关闭输出隔离、删除标记，并结束临时 match context。

异常路径会优先重新隔离输出；即使清盘失败也会上报 `demo_output_quarantine_failed`，避免残留半恢复状态。

**章节来源**   
- [DemoTestController:246-360](file://apps/companion/src/demo-test/controller.ts#L246-L360)

### Demo 数据源关系

| 数据来源 | 入口 | 是否修改线上 state | 主要用途 |
|---|---|---:|---|
| `.dem` 与 CS2 观战 GSI | Host 启动 CS2 → GSI 入站 | 否 | 通过 `ProgramRuntime` 驱动实时快照、雷达与 HUD |
| `RivalsRehearsal` JSON | `/operator/rivals-rehearsal/load` | 否 | 快速校验多场景与固定遥测 |
| `ReplaySession` | Presentation 层 | 否 | 帧、事件与回放时间轴 |

Rivals 预演通过 `onObservation` 派发遥测，因此仍进入 Mizar 的遥测归一化管线；Demo 的真实 GSI 也经 `registerGsiIngress` 进入 `onObservation`。两者共享后续数据处理链，区别在于上游数据来源和宿主控制方式。

**章节来源**   
- [CS2 遥测入站:20-98](file://apps/companion/src/telemetry/program-ingress.ts#L20-L98)
- [Rivals 预演数据驱动:1-200](file://apps/companion/src/match-context/rivals-rehearsal.ts#L1-L200)

## 依赖关系分析

```mermaid
graph LR
    App["Companion 应用装配"] --> Controller["DemoTestController"]
    App --> Guard["MutationGuard"]
    App --> Rehearsal["RivalsRehearsal"]
    Controller --> Production["Production"]
    Controller --> Runtime["ProgramRuntime"]
    Controller --> Context["MatchContextController"]
    Controller --> Scenes["ProgramSceneController"]
    Controller --> Output["Output 隔离策略"]
    Ingress["CS2 遥测入站"] --> Controller
    Rehearsal --> Context
    Rehearsal --> Scenes
    WebUI["Web DemoTestPanel"] --> Controller
    WebUI --> Rehearsal
```

**图示来源**   
- [Companion 应用装配:8-18](file://apps/companion/src/app.ts#L8-L18)
- [Companion 应用装配:500-560](file://apps/companion/src/app.ts#L500-L560)

### 对外接口

| 方法 | 方向 | 作用 |
|---|---:|---|
| `GET /local/v1/demo-test` | Web 查询 | 返回 active、phase、requestId、队伍名和数据就绪状态 |
| `POST /operator/runtime/demo-test` | Host 调用 | 执行 begin、playing、finish、complete、cancel |
| `POST /operator/runtime/camera-session` | Demo 专用相机事务 | 在 starting 阶段允许一次相机配置提交 |
| `/operator/runtime/program-scene` | 节目场景路由 | Demo 期间根据阶段和数据就绪情况放行 |
| `/local/v1/rivals-rehearsal` | Web 查询 | 返回预演视图中可用 stage |
| `/operator/rivals-rehearsal/load/select/stage/stop` | Web 控制 | 加载、切换场景阶段、停止样例 |
| Camera orchestration | Web 控制 | 只在 `canUseCamera` 允许动作时通过 |

`mutation-guard` 还拦截了更多后台路径：更新、素材激活、资源变更等操作在活动 Demo 下会被拒绝，因为 Demo 应仅复现展示路径，而不是在线编辑线上资源。

**章节来源**   
- [DemoTestController:415-461](file://apps/companion/src/demo-test/controller.ts#L415-L461)
- [Demo 写操作隔离守卫:10-68](file://apps/companion/src/demo-test/mutation-guard.ts#L10-L68)

### 为何 Demo 不会触碰线上 OBS

隔离来自多处互补策略：

1. `quarantineOutput(true)` 在 `begin` 时立即生效。
2. `production.prepareTrial` 与 `setTrialPlaying`、`setTrialPreparation` 控制 trial 生命周期。
3. `resetSession(true)` 改变 runtime session 和 source generation，使正式凭证失效。
4. `hold()` 阻止 director 自动切场。
5. `mutation-guard` 禁止大多数 `/operator` 写操作。
6. `production.setTrialPending(true/predicate)` 用于提示 Host 尚未完全准备好或已进入试播模式。
7. `finish` 先把 scene 切回等待，并等待退出确认后再恢复正式环境。

`readiness` 与 `isTrialPending` 等辅助状态被装配进 production、scene controller 和本地路由，使整个链路都可以读到当前是否处于试播期。

**章节来源**   
- [DemoTestController:101-200](file://apps/companion/src/demo-test/controller.ts#L101-L200)
- [Demo 写操作隔离守卫:10-68](file://apps/companion/src/demo-test/mutation-guard.ts#L10-L68)
- [制作生命周期:1-200](file://apps/companion/src/program-scenes/production.ts#L1-L200)

## 性能与隔离特性

### 自动 Take 去抖

第一次 Gameplay Take 失败后会计算 `nextTakeAttemptAt`，并在 `performance.now()` 到达之前不再尝试。这样不会因为每一帧遥测都发起 OBS I/O、节目切场或诊断写入。随后失败的日志通过 `initial_gameplay_take` 阶段上报，但不会阻塞 UI 和其他场景控制。

### ReplaySession 的时间复杂度

- 构造函数遍历所有 frame，时间复杂度为 O(n)。
- `seekElapsedUs` 线性扫描，O(n)。
- 正常步进和定时下一帧均基于当前索引递增，平均 O(1)。
- 通过 `seekCaptureIndex` 重建当前帧由调用方实现的 `ReplaySessionSource.rebuild` 决定。

这种设计适合把帧当作只读事实；任何时序变化都由上层 replay source 负责重建或回滚，再由 `abort`、`dispose` 统一撤销监听和定时器。

### 遥测采样开销

`registerProgramIngress` 只在 `performanceContext.shouldSample` 通过后才构造 rich evidence；每次采样仍然记录接受过的 raw input、normalized before/current、runtime program source 以及 radar 与 program publisher 的当前序列号。这是诊断有用性与 CPU 开销之间的平衡点。

**章节来源**   
- [DemoTestController:360-415](file://apps/companion/src/demo-test/controller.ts#L360-L415)
- [重放会话实现:80-321](file://packages/replay/src/session.ts#L80-L321)
- [CS2 遥测入站:40-98](file://apps/companion/src/telemetry/program-ingress.ts#L40-L98)

## 故障排查指南

### Demo 时间轴偏移

症状：截图、HUD 指标或雷达投影看起来落后或超前 CS2 实际画面。

排查要点：

1. 查看 replay 的 `scheduledElapsedUs` 是否单调递增。若断言失败，说明 fixture 或解析出的帧存在乱序。
2. 若 seek 到目标捕获索引后得到的帧索引不一致，会抛出重建错配错误。
3. 确认 Presentation 使用的是 `getPlaybackElapsedUs`，而不是自行维护 wall clock。
4. 检查 `ReplaySessionScheduler.nowMs()` 是否与展示系统时间同步。
5. 对于真实 Demo，注意 `playbackCaptureAnchorUs` 会随着 pause、restart 和 seek 更新；再次 play 应从该锚点推进。

### 地图几何不匹配

症状：雷达出现空区域、单位位置漂移，或 Rivals 预演加载时报遥测与地图不匹配。

排查要点：

1. RivalsRehearsal 会把阶段目标的 `targetMapOrder` 与 manifest 中的地图做比较，再用 `map.name` 校验。
2. 遥测 payload 缺失、map 为空或 GSI 适配失败都会直接报错。
3. `stageManifest` 只裁剪已完成图的 score 和 completion time，不会伪造未来比赛的地图得分。
4. 真实 Demo 中，若地图名未在遥测中出现，`dataReady` 也不会置真，首次 Gameplay Take 不会被接受。

### “试播需要 CS2 恢复”或一直停留在 recovery

症状：重启后总是 `recovery`，或提示需要先结束试播并完成 CS2 恢复。

原因可能是：

- `demo-test.json` 中仍有旧 `requestId`；
- `complete` 只完成了本机恢复，尚未收到主机对 OBS 恢复的确认；
- Host 强停了服务而没有走 `complete` 流程。

处理建议：

1. 通过 `GET /local/v1/demo-test` 取得当前 `requestId` 和 `localRestored`。
2. Host 恢复 CS2 与视频设置后，使用相同 `requestId` 调用 `complete`。
3. 如果标记损坏，Controller 会用新的 UUID 作为恢复身份，但 Host 必须以新 ID 继续完成流程。
4. 不要直接杀死进程；Demo 活动期会拒绝直接停止，必须先切到安全画面。

### OBS 未进入彩排模式

症状：切换等待画面失败、返回 `demo_test_not_ready`，或自动 take 一直不触发。

检查顺序：

1. `begin` 是否要求 OBS 已连接且未推流；
2. `finish` 是否成功调用 `selectWaitingForExit`；
3. 若 OBS 未确认退出，Phase 会停留在 `recovery` 而不是 `idle`；
4. `/operator/runtime/program-scene` 在非 `playing` 或非 dataReady 状态下拒绝非 waiting 场景切换。

### 遥测进入但 HUD 不刷新

`ProgramRuntime` 仍会收到遥测；遥测通过 `dispatchObservation` 进入运行态。如果 HUD 不更新，问题通常不在 Demo 开关，而在于：

- telemetry freshness 不是 `fresh`；
- source freshness 不新鲜；
- coverage 缺少 map 或 all players；
- presentation snapshot 未被推送；
- replay 源在 seek 过程中报错并被挂起。

诊断时可以先对比 `getCurrentState().programSource`、publisher current channelSeq 与最近一次 accepted raw 序列号。

**章节来源**   
- [重放会话实现:80-200](file://packages/replay/src/session.ts#L80-L200)
- [Rivals 预演数据驱动:120-210](file://apps/companion/src/match-context/rivals-rehearsal.ts#L120-L210)
- [Demo 生命周期说明:1-30](file://apps/companion/src/demo-test/README.md#L1-L30)

## 结论

Demo 彩排子系统并不追求替代媒体播放器，而是让 Mizar 的全链路在安全隔离环境中重新走一遍。`.dem` 或 replay 数据最终都应落到 `ProgramRuntime`，从而同时检验遥测归一化、match context binding、projection、scene、OBS 和 HUD。

Rivals 预演提供更可控的多场景数据模型；ReplaySession 提供 Presentation 侧的可寻帧能力。三者共享遥测和产品核心数据结构，但 Demo 活动期的 write path、output isolation、session generation 与 camera/manual mode 共同构成了安全边界。只要 Host 按照 begin / playing / finish / complete 的顺序完成任务，线上制作数据、远端平台和音乐播放都能保持在原有条目。

## 附录：从选择 Demo 到 HUD 核对的完整调用路径

下面给出一份端到端调用说明。为避免混淆实现细节，这里只列出必要步骤与返回值语义。

### 第一步：确认初始状态

1. 调用 `GET /local/v1/demo-test`。
2. `active` 应为 `false`，`phase` 为 `idle`。
3. 若无 `demo-test.json`，`readDemoTestRecovery` 应返回 `undefined`；损坏时回退到新 UUID。

**参考路径**   
- [DemoTestController:36-120](file://apps/companion/src/demo-test/controller.ts#L36-L120)
- [DemoTestController:458-461](file://apps/companion/src/demo-test/controller.ts#L458-L461)

### 第二步：准备 Demo 并开始

1. Host 确认 CS2 已连接、OBS 已连接且未推流。
2. 调用 `POST /operator/runtime/demo-test`，body 为 `begin` 判别值，附带可选的 `teamAName` 与 `teamBName`。
3. 成功返回 `phase: starting`。
4. 此时底层会刷新正式 series progress checkpoint、写入 `demo-test.json`、隔离输出、切换 new session 并建立 temporary binding。

**参考路径**   
- [DemoTestController:201-290](file://apps/companion/src/demo-test/controller.ts#L201-L290)

### 第三步：确认 CS2 进入 Demo 播放

Host 应确保：

- CS2 已通过专用 CFG 提交 `+exec` 和固定 UUID 文件名；
- 当前地图具备 observer 与 allplayers 覆盖率；
- GSI 正在向本地 token 地址发送遥测。

当遥测满足以下全部条件时，`dataReady` 才会变为 true：

- telemetry freshness 为 fresh；
- source freshness 为 fresh；
- coverage.map 为 present；
- coverage.allPlayers 为 present；
- 玩家列表非空；
- telemetry.map.name 存在。

**参考路径**   
- [DemoTestController:442-456](file://apps/companion/src/demo-test/controller.ts#L442-L456)

### 第四步：切换到播放阶段并触发首次 HUD 快照

1. 调用 `POST /operator/runtime/demo-test`，action 为 `playing`，传入相同的 `requestId`。
2. Controller 进入 `playing` 并保持 director hold。
3. 遥测入站继续进入 `dispatchObservation`，进而驱动 `ProgramRuntime` 生成快照。
4. `observationAccepted()` 确认有新鲜数据后，自动请求一次 `gameplay` 场景。

**参考路径**   
- [DemoTestController:290-320](file://apps/companion/src/demo-test/controller.ts#L290-L320)
- [DemoTestController:360-415](file://apps/companion/src/demo-test/controller.ts#L360-L415)

### 第五步：验证雷达投影

验证重点包括：

1. 遥测 map name 是否与预期地图一致；
2. GSI 是否正确映射到雷达 map geometry；
3. radar publisher 的 channelSeq 是否在遥测到达后前进；
4. seek 或 stepFrame 后，投影是否能根据 capture cursor 重建；
5. `stepEvent` 是否能定位到与捕获索引关联的事件。

**参考路径**   
- [CS2 遥测入站:40-98](file://apps/companion/src/telemetry/program-ingress.ts#L40-L98)
- [重放会话实现:200-260](file://packages/replay/src/session.ts#L200-L260)

### 第六步：验证 HUD 布局

1. 观察 `dataReady` 变为 true 后的 HUD snapshot。
2. 如果使用 Rivals 预演，先用 `/operator/rivals-rehearsal/load` 加载，再用 `stage` 切换到包含 map 的目标阶段。
3. 使用 `stageIndices` 中的 gameplay/halftime 阶段验证比分、completed maps 与 `status`。
4. 切换完成后确认 `forceScene` 的结果与期望 scene 一致。

**参考路径**   
- [Rivals 预演数据驱动:200-290](file://apps/companion/src/match-context/rivals-rehearsal.ts#L200-L290)

### 第七步：验证八场景切场

Rivals 预演定义了一个包含赛前等待、对阵、BP、三图比赛中/半场/结果、图间以及整场结果的固定阶段序列。`STAGES` 常量明确给出 label、scene、completedMaps 与 targetMapOrder。

验证清单：

| 场景 | 验证内容 |
|---|---|
| waiting | 初始强制 scene |
| matchup | 对阵信息存在但未污染后续 map 得分 |
| bp | BP 阶段不被误判为比赛进度 |
| gameplay | map name、地图得分与遥测一致 |
| halftime | 半场分数冻结至已完成地图 |
| map_result | completedMaps 已按目标图递增 |
| intermap | 图间正确推进下一张地图 |
| match_result | 终局时 status 变为 finished 并清空 future map scores |

**参考路径**   
- [Rivals 预演数据驱动:17-30](file://apps/companion/src/match-context/rivals-rehearsal.ts#L17-L30)
- [Rivals 预演数据驱动:280-330](file://apps/companion/src/match-context/rivals-rehearsal.ts#L280-L330)

### 第八步：退出并确保状态完全还原

1. 调用 `finish`。Controller 停止 demo 遥测逻辑、切换回等待画面、重置 temporary session。
2. 若等待画面未得到 OBS 确认，phase 保持 `recovery`。
3. Host 关闭受管游戏、恢复视频设置后，用最新 `requestId` 调用 `complete`。
4. 成功结束后：
   - 输出恢复为 quarantined false；
   - `demo-test.json` 被删除；
   - 临时 match context 结束；
   - phase 回到 `idle`；
   - 正式 GSI 重新开放。

**参考路径**   
- [DemoTestController:321-360](file://apps/companion/src/demo-test/controller.ts#L321-L360)
- [Demo 生命周期说明:1-30](file://apps/companion/src/demo-test/README.md#L1-L30)

### 通过 ReplaySession 补充帧级核查

如果只需要帧级回放，推荐将帧列表、事件表和重建函数提供给 `createReplaySession`：

1. 用 `subscribe` 订阅 presentation 快照。
2. 用 `play` 推进时间；
3. 用 `seekCaptureIndex`、`seekElapsedUs`、`seekEvent`、`stepFrame`、`stepEvent` 精确定位 HUD 与雷达坐标；
4. 用 `snapshot.currentEventId` 关联 HUD 状态；
5. 完成或出错后调用 `dispose` 释放订阅；
6. 需要中断跨帧 rebuild 时调用 `abort`。

**参考路径**   
- [重放会话实现:80-321](file://packages/replay/src/session.ts#L80-L321)