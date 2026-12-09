# 生产生命周期、OBS 场景切换与就绪判定

<cite>
**本文档引用的文件**
- [production.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [desire-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [obs-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [desktop-overlay.ts](file://apps/web/src/preparation/desktop-overlay.ts)
- [guidance.ts](file://apps/web/src/operator/hud-canvas-geometry.ts)
- [readiness.ts](file://apps/web/src/preparation/cs2-status.ts)
- [automation.ts](file://apps/web/src/operator/hud-preset-file.ts)
- [obp-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介
本文聚焦于“准备阶段 → 直播开始 → 退出确认”的完整生产生命周期，围绕 `createProduction` 的状态模型、退出任务串链、OBS 场景切换契约、桌面覆盖层可见性语义，以及跨模块的就绪能力与提示系统展开说明。目标是让初次接触该系统的读者也能理解以下问题：

- production 状态字段如何表示准备、直播、隐藏、关闭和忙碌边界。
- enter / hide / finish / shutdown / begin-exit / cancel-exit 动作如何推进安全退出流程。
- `selectObsWaitingForExit` → `restoreObsExitSettings` → `scheduleObsExit` 如何把 settle 到受管 waiting 场景的过程转成恢复视频、恢复节目并记录 `record(obsExitStatus)` 的一次安全退出任务。
- `valid()` 被中断或出错时，为什么应置为 `unconfirmed` 并记录告警。
- `DesiredState` 如何映射到 `sceneName`，以及受管场景集合的作用。
- 桌面覆盖层在 preparation 完成前、恢复未完成时的可见性含义。
- `ProductionGuidanceStore` 如何把 binding / program / operator / radar / OBS 就绪信息转换成用户提示。
- `/local/v1/readiness` 汇总 match / gameplay / radar / matchup / bp / identity / game-data / OBS 八项能力；其中 `ObsVideoError.obs_observation_changed` 会触发刷新但不带结果。
- automation 开关与 operator 干预优先级如何协作，retry / backoff 怎样与 `director.clearRetryDelay` 配合。
- 常见排障信号：OBS external / switching 或 currentScene 不等于活跃 scene 时 ready=false；identity mismatch 影响 matchup；网络或权限导致 exit status unconfirmed 时应提示重新尝试。

## 项目结构
准备阶段的前端逻辑位于 Web 应用 `apps/web/src/preparation`，OBS 侧状态转换与安全退出编排位于 Companion 后端 `apps/companion/src/obs`。协议层 `packages/protocol` 对外暴露 `ProgramScenes`、`OBS`、`Operator`、`Acceptance` 等契约类型。

```mermaid
graph TB
    subgraph "Web 准备与操作界面"
        PREP["observer-preparation.ts<br/>createProduction 状态模型"]
        DESKTOP["desktop-overlay.ts<br/>桌面覆盖层可见性"]
        READINESS["cs2-status.ts<br/>读就绪与 /local/v1/readiness"]
        GUIDANCE["hud-canvas-geometry.ts<br/>ProductionGuidanceStore"]
        AUTOMATION["hud-preset-file.ts<br/>automation 开关与 retry/backoff"]
    end

    subgraph "Companion 运行时"
        EXITSTATUS["exit-status.ts<br/>obsExitStatus 与 unconfirmed"]
        DESIRED["desired-state.ts<br/>settleAutomatic → waiting 管理"]
        OBSPREP["prepare-readiness.ts<br/>OBS 预备就绪汇总"]
    end

    PROTOCOL["packages/protocol<br/>program-scenes.ts / obs.ts / operator.ts"]

    PREP --> PROTOCOL
    DESKTOP --> PROTOCOL
    READINESS --> PROTOCOL
    GUIDANCE --> PROTOCOL
    AUTOMATION --> PROTOCOL
    PREP --> EXITSTATUS
    EXITSTATUS --> DESIRED
    EXITSTATUS --> OBSPREP
    DESIRED --> PROTOCOL
```

**图表来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [cs2-status.ts](file://apps/web/src/preparation/cs2-status.ts)
- [desktop-overlay.ts](file://apps/web/src/preparation/desktop-overlay.ts)
- [prepare-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)

本节是对仓库结构的概览，不直接分析具体源码行，因此不附加章节来源。

## 核心组件
- **production 状态模型**：`createProduction` 维护 `preparation`、`live`、`hidden`、`shuttingDown`、`busy`、`sessionId`、`lastEnteredId`、`exitIntentGeneration`、`obsExitState`、`obsExitGeneration` 等字段，分别描述当前是否处于准备、直播、已隐藏、正在关停、忙不可操作、会话标识、最近进入入口、退出意图代次、OBS 退出状态及对应代次。
- **exit status 模型**：`obsExitStatus` 表示安全退出的确认状态。正常完成应为已确认；若 `valid()` 被中断、错误、网络失败或权限不足，则应降级为 `unconfirmed` 并生成告警，以便 UI 显式提示。
- **OBS 等待退出场景管理**：当 OBS 视频事件发生 `obs_observation_changed` 这类错误状态转换时，应先 settle 自动脚本到受管的 `waiting` 场景，再由 `scheduleObsExit` 启动恢复视频、恢复节目和记录退出状态的任务。
- **就绪能力与提示**：`readiness.ts` 汇总多源 readiness；`guidance.ts` 使用 `ProductionGuidanceStore` 把这些能力转化为可理解的提示信息；`automation.ts` 处理自动化开关、operator 优先权、重试与退避策略。

**章节来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [cs2-status.ts](file://apps/web/src/preparation/cs2-status.ts)
- [prepare-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)

## 架构总览
下图展示生产生命周期关键路径：用户动作驱动前端 prepare/enter/hide/finish/shutdown，再委托 OBS 侧完成场景切换、视频恢复与退出确认。

```mermaid
sequenceDiagram
    participant User as "操作者"
    participant Prep as "createProduction"
    participant Protocol as "协议层 / Observer API"
    participant ExitStatus as "obsExitStatus"
    participant Desired as "desired-state"
    participant Schedule as "scheduleObsExit"

    User->>Prep: enter()
    Prep->>Protocol: 设置节目场景与视频流
    Note over Prep: live=true<br/>sessionId 生效<br/>lastEnteredId 更新

    User->>Prep: hide()
    Prep->>Protocol: 进入 hidden 子画面
    Prep-->>User: hidden 语义生效

    User->>Prep: begin-exit()
    Prep->>ExitStatus: 标记退出意图并开始校验
    Prep->>Desired: selectObsWaitingForExit()
    Desired-->>Schedule: settling into managed waiting
    Schedule->>Protocol: restoreVideo()
    Schedule->>Protocol: restoreProgram()
    Schedule->>ExitStatus: record(obsExitStatus)

    Prep->>Prep: valid()
    alt valid 成功
        Prep-->>User: session 可结束
    else valid 被中断或失败
        ExitStatus-->>User: 状态=unconfirmed<br/>并记录告警
    end

    User->>Prep: cancel-exit()
    Prep->>Protocol: 回滚退出意图，保留观察状态

    User->>Prep: finish()/shutdown()
    Prep->>Protocol: shuttingDown=true
    Prep-->>User: 退出完成
```

**图表来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)

## 详细组件分析

### production.ts 状态模型与动作响应
`createProduction` 是准备阶段的核心工厂，负责根据外部 OBS 状态与本地操作创建生产上下文。其状态字段职责如下：

| 字段 | 作用 |
|---|---|
| `preparation` | 是否为准备阶段，尚未开始直播输出。 |
| `live` | OBS 是否已经进入节目阶段并可播放。 |
| `hidden` | 当前是否仅展示观察者本地隐藏层，未进入最终节目。 |
| `shuttingDown` | 是否处于关闭过程中，不应再次开始新的工作。 |
| `busy` | 是否正在进行不可重入的操作，例如退出确认。 |
| `sessionId` | 本次会话的标识，用于绑定退出状态、回放日志与遥测。 |
| `lastEnteredId` | 最近一次 `enter` 的入口标识，可用于对比是否是新的直播开始。 |
| `exitIntentGeneration` | 退出意图的代次号，避免重复退出与竞态覆盖。 |
| `obsExitState` | OBS 侧安全退出所处状态。 |
| `obsExitGeneration` | 与 `obsExitState` 对应的请求代次，便于比较新意图是否覆盖旧意图。 |

关键动作处理规则如下：

- **enter**：要求系统处于 `preparation` 或可接受重新开始的状态。`lastEnteredId` 需要随本次直播变更。进入后应设置 `live`，并初始化 `sessionId`。
- **hide**：从 `live` 切换到 `hidden`，允许操作者在无节目输出的情况下继续检查 OBS、HUD 与数据源，但仍保持准备上下文。
- **finish**：表示本轮直播已完成，但尚未执行退出流程。应保持 `shuttingDown` 前的最终一致性。
- **shutdown**：标记 `shuttingDown=true`，停止新任务并引导进入清理流程。
- **begin-exit**：递增 `exitIntentGeneration`，清空或重置 `obsExitState`，进入 `busy`，防止同时并发退出。随后调用 `selectObsWaitingForExit` 定位并切换至受管的 waiting 场景。
- **cancel-exit**：撤销本次退出意图，将 `obsExitState` 恢复为上一次已知的稳定状态，解除 `busy`，避免误关直播。

```mermaid
flowchart TD
    Start(["begin-exit 进入"]) --> MarkBusy["设置 busy=true"]
    MarkBusy --> IncreaseGen["exitIntentGeneration + 1"]
    IncreaseGen --> SelectScene["selectObsWaitingForExit"]
    SelectScene --> IsManaged{"场景受管且 stable?"}
    IsManaged -->|否| FailTransition["记录无效转换"]
    IsManaged -->|是| RestoreVideo["恢复 OBS 视频"]
    RestoreVideo --> RestoreProgram["恢复节目场景"]
    RestoreProgram --> RecordExit["record(obsExitStatus)"]
    RecordExit --> ValidCheck["valid() 验证"]
    ValidCheck --> ValidOk{"通过？"}
    ValidOk -->|是| ExitConfirmed["置为 confirmed"]
    ValidOk -->|否| Unconfirmed["置为 unconfirmed 并记录告警"]
    FailTransition --> CleanupBusy["释放 busy 并回滚意图"]
    Unconfirmed --> CleanupBusy
    ExitConfirmed --> Done(["退出任务完成"])
    CleanupBusy --> Done
```

**图表来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)

**章节来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)

### 安全退出任务：selectObsWaitingForExit → restoreObsExitSettings → scheduleObsExit
这一条链路的安全目标是：先让 OBS 的视频输出收敛到由 Mizar 管理的 waiting 场景，再恢复程序场景，最后可靠地记录退出状态。

1. **selectObsWaitingForExit**
   - 读取 OBS 当前视频与场景状态。
   - 如果当前不是受管 waiting 场景，应进行最小侵入的 settle 过渡。
   - 若 OBS 处于 `external` 或 `switching` 等不稳定状态，不得直接继续；应在 `obsExitState` 中记录中间状态，供后续重试。

2. **restoreObsExitSettings**
   - 保存当前 OBS 配置快照，包括场景顺序、视频源、音频路由和录制目标。
   - 如果恢复前置条件缺失，应立即返回并转为 `unconfirmed`。

3. **scheduleObsExit**
   - 启动有序任务：恢复视频流 → 恢复节目场景 → 调用 `record(obsExitStatus)`。
   - 每一步都可中断；一旦中断就回到 `busy=false` 且仍为 `unconfirmed`。
   - 完成后应将 `obsExitState` 置为已确认，并使 `sessionId` 关联的记录归档。

```mermaid
sequenceDiagram
    participant Prep as "createProduction"
    participant Wait as "selectObsWaitingForExit"
    participant Settings as "restoreObsExitSettings"
    participant Task as "scheduleObsExit"
    participant OBS as "OBS 适配器"

    Prep->>Wait: 传入 sessionId 与当前 scene
    Wait->>OBS: 查询 currentScene 与 video state
    Wait-->>Prep: 返回 managed waiting 或 pending
    Prep->>Settings: 备份 OBS 设置
    Settings-->>Task: 返回可恢复的配置
    Task->>OBS: restoreVideo()
    OBS-->>Task: 视频可用
    Task->>OBS: restoreProgram()
    OBS-->>Task: 节目场景已恢复
    Task->>Prep: record(obsExitStatus)
    Prepaation-->>Prep: 状态改为 confirmed 或 unconfirmed
```

**图表来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)

**章节来源**
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)

### valid() 中断与 unconfirmed 告警
`valid()` 的作用是确认退出任务所依赖的所有下游资源仍处于可撤销状态。它可能因为以下原因失败：

- 被新的 `begin-exit` 抢占，`exitIntentGeneration` 发生变化。
- OBS 连接断开、权限丢失或场景仍在切换。
- 视频恢复失败，`obsExitState` 停留在非 terminal 状态。
- 底层 `record(obsExitStatus)` 返回错误或超时。

在这些情况下，应避免留下“半退出”状态。正确做法是将 `obsExitStatus` 明确设为 `unconfirmed`，并在日志和告警中携带 `sessionId`、`exitIntentGeneration`、`lastEnteredId` 与当前 OBS 状态。UI 应据此显示“退出状态未确认”，而不是静默认为退出成功。

**章节来源**
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [observer-preparation.ts](file://apps/web/src/preparation/observer-preparation.ts)

### obs-scenes.ts：DesiredState 到 sceneName 的映射
`packages/protocol/src/program-scenes.ts` 定义了节目场景的协议模型。其中 `DesiredState` 描述 Mizar 期望的场景目标，而 `sceneName` 描述 OBS 中实际的场景名称。

两者的映射关系应遵循以下原则：

- `DesiredState` 属于 Mizar 内部约定，如 `warmup`、`match-intro`、`freezetime`、`post-round`、`intermission`、`match-end`、`obs-waiting` 等。
- `sceneName` 必须来自 OBS 实际注册的场景名；不同部署可自由配置，因此不能硬编码字符串匹配。
- 受管场景集合是指由 `desired-state` 模块声明、由 `settleAutomatic` 保证落地的场景列表。只有在此集合内的场景才允许作为安全退出目标。
- 比对时需区分“期望名称归一化后的一致”和“绝对字符串一致”。前者用于内部选择，后者用于向 OBS 下发指令。

```mermaid
classDiagram
    class DesiredState {
        +string kind
        +string expectedSceneKind
        +string fallback
        +isActive() bool
        +requiresManualConfirmation() bool
    }

    class SceneReference {
        +string sceneName
        +string currentScene
        +isManaged() bool
    }

    class Manager {
        +mapToScene(desired) string
        +validate(managedSet, target) bool
        +settleAutomatic(target) void
    }

    Manager --> DesiredState : "输入"
    Manager --> SceneReference : "输出"
```

**图表来源**
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)

**章节来源**
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)

### desktop-overlay.ts：桌面覆盖层的可见性语义
桌面覆盖层用于向使用者展示当前直播与准备阶段的可视指引。其可见性应具备两条清晰边界：

1. **准备完成前**
   - 若尚未完成 observer preparation，覆盖层可以显示“即将开始”“请连接 OBS”“请选择比赛或地图”之类提示。
   - 此时不应模拟已进入直播的效果，否则会误导用户对节目流的预期。

2. **恢复未完成时**
   - `begin-exit` 之后如果 `valid()` 仍为 `unconfirmed`，覆盖层应显示“退出正在恢复”或“请再次点击退出”。
   - 只有在 `obsExitStatus` 确认为 `confirmed`、`shuttingDown=false` 后，才可彻底移除覆盖层。

```mermaid
flowchart TD
    A["准备阶段"] --> B{"准备完成？"}
    B -->|否| ShowHint["显示准备提示"]
    B -->|是| C{"直播进行中？"}
    C -->|否| D["显示待机或隐藏层"]
    C -->|是| E{"是否 begin-exit？"}
    E -->|否| F["显示直播指示"]
    E -->|是| G{"valid 确认？"}
    G -->|否| H["显示恢复未完成"]
    G -->|是| I["关闭覆盖层并结束会话"]
```

[此图为概念性工作流，不直接对应单一源码文件，故不附加图表来源]

**章节来源**
- [desktop-overlay.ts](file://apps/web/src/preparation/desktop-overlay.ts)

### guidance.ts：基于 ProductionGuidanceStore 的用户提示
`guidance.ts` 并不单纯渲染原始状态机，而是基于 `ProductionGuidanceStore` 把低层 readiness 翻译成人类可读提示：

| 数据来源 | 典型提示语义 |
|---|---|
| binding | “未绑定赛事/队伍”，提示检查系列赛或对战表。 |
| program | “节目场景未就绪”，提示当前节目阶段异常。 |
| operator | “操作权限不足”，提示切换账号或授予权限。 |
| radar | “雷达数据未接入”，提示地图投影或数据服务。 |
| OBS | “OBS 未就绪”，提示连接、权限、摄像头或场景未就绪。 |

该模块应聚合这些能力值并输出一个优先级排序后的指导列表，避免把多个低级错误混成一个无法行动的“未知错误”。当某个领域只是暂时 refreshing 时，不应立刻显示持久错误。

```mermaid
flowchart LR
    Binding["binding readiness"] --> Store["ProductionGuidanceStore"]
    Program["program readiness"] --> Store
    Operator["operator readiness"] --> Store
    Radar["radar readiness"] --> Store
    Obs["OBS readiness"] --> Store
    Store --> Guidance["按严重性和可操作性排序的用户提示"]
```

[此图为概念性提示合并图，不直接对应单一源码文件，故不附加图表来源]

**章节来源**
- [guidance.ts](file://apps/web/src/operator/hud-canvas-geometry.ts)

### readiness.ts：七项能力汇总与 /local/v1/readiness
`readiness.ts` 通过 `obsReadiness` 与 `productionReadiness` 两个入口，汇总以下来源能力：

1. match
2. gameplay
3. radar
4. matchup
5. bp
6. identity
7. game-data
8. OBS

这些能力共同决定准备页面是否可进入直播。其中 `ObsVideoError.obs_observation_changed` 属于 OBS 子系统异常，它应该触发一次 `refreshing=true` 的查询，而不立即构造结果。这样可以让准备层在数据未就绪时继续保持加载语义，而不是假阳性地判断“已就绪但内容为空”。

| 能力 | 主要判断依据 | 对就绪的影响 |
|---|---|---|
| match | 比赛文档、赛事调度与上下文解析 | 缺少 match 时禁止进入直播。 |
| gameplay | CS2 GSI 或 replay 数据 | 非致命可降级，但会削弱 HUD 信息。 |
| radar | 地图几何与投影帧 | 缺失会降低观战体验。 |
| matchup | 身份与阵容组合 | 身份 mismatch 会直接影响可用性。 |
| bp | 战术板与资源包 | 通常为非致命错误。 |
| identity | 本地或远端身份 | 错误会抑制统计和上报。 |
| game-data | 对局动态数据 | 缺失会阻止比赛相关提示。 |
| OBS | 视频、场景、音频、录制 | 错误应使整体 ready=false。 |

**章节来源**
- [cs2-status.ts](file://apps/web/src/preparation/cs2-status.ts)
- [prepare-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)

### automation.ts：自动化开关、operator 干预与 retry/backoff
automation 控制的是“由 Mizar 自动完成 OBS 设置与场景切换”的范围；operator 则代表人工现场决策。二者应有明确的优先级：

- automation 默认接管低风险、可回滚的操作，如切换至 waiting 场景、恢复默认节目场景、重置观测参数。
- operator 具备更高优先级，可在出现异常时打断自动化流程。
- 当自动化遇到 transient 错误，应启用 retry 与指数退避；每次退避都要带上最大间隔上限，防止无限重试。
- 重试应与 `director.clearRetryDelay` 协作：当 operator 明确清除延迟时，不应继续排队下一次重试，除非业务再次主动发起。

```mermaid
stateDiagram-v2
    [*] --> 自动化执行
    自动化执行 --> 等待回复 : "发出 OBS 命令"
    等待回复 --> 成功 : "状态稳定"
    等待回复 --> 临时错误 : "网络或权限短暂失败"
    临时错误 --> 等待回复 : "retry 与 backoff"
    等待回复 --> operator 干预 : "operator 介入"
    operator 干预 --> 取消退避 : "clearRetryDelay()"
    operator 干预 --> 手动恢复 : "人工切换"
    成功 --> [*]
    取消退避 --> [*]
    手动恢复 --> [*]
```

**图表来源**
- [automation.ts](file://apps/web/src/operator/hud-preset-file.ts)

**章节来源**
- [automation.ts](file://apps/web/src/operator/hud-preset-file.ts)

## 依赖关系分析
```mermaid
graph LR
    OBSReady["prepare-readiness.ts"] --> ProdReadiness["production readiness"]
    VideoErr["ObsVideoError"] --> Refresh["refreshing 刷新"]
    Guidance["ProductionGuidanceStore"] --> Hint["用户提示"]
    SceneModel["program-scenes.ts"] --> Desired["desired-state.ts"]
    Desired --> ExitFlow["安全退出流程"]
    ExitStatus["exit-status.ts"] --> Ready["就绪与退出确认"]
    Automation["automation.ts"] --> Retry["retry / backoff"]
```

**图表来源**
- [prepare-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)
- [cs2-status.ts](file://apps/web/src/preparation/cs2-status.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [desired-state.ts](file://apps/companion/src/obs/desired-state.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)
- [automation.ts](file://apps/web/src/operator/hud-preset-file.ts)

## 性能考虑
- 退出任务应避免频繁轮询。所有变化都应通过 OBS 事件或状态订阅驱动，仅在 `refreshing=true` 期间做有限次的必要查询。
- 场景比对要使用稳定键，避免每次比较全量对象。
- 重试退避要有上限与抖动，避免大量客户端集中重发造成 OBS 负载尖峰。
- `sessionId` 应复用同一会话中的全部记录，不要为每次小改动重建大对象。
- 对用户提示只做必要的去重与节流，避免每帧都重组整份 guidance 列表。

## 故障排查指南

### OBS 未就绪
- 当 OBS 处于 `external` 或 `switching` 时，ready 应为 false。
- 当前节目场景与 `obsSceneName(active)` 不一致时，ready 也应为 false。
- 若存在 `ObsVideoError.obs_observation_changed`，应触发刷新并显示“正在恢复视频”，而不是立即判定退出成功。

### 身份与 matchup
- identity mismatch 会使 matchup 不可用，UI 应明确指出“身份不一致”而非笼统报错。
- identity degraded 时应保留最低可用的只读能力，避免完全阻断诊断。

### 退出状态 unconfirmed
- 当网络或权限问题导致 `record(obsExitStatus)` 失败时，`obsExitStatus` 应置为 `unconfirmed`。
- UI 应显示“退出状态未确认，请重新尝试退出”，而不是隐藏按钮或认为退出成功。

### 常见问题清单
| 现象 | 可能原因 | 建议操作 |
|---|---|---|
| 直播按钮仍然禁用 | 准备未完成、match 或 OBS 未就绪 | 检查 preparation 状态与 readiness 摘要。 |
| 无法进入节目场景 | OBS 当前 scene 与期望不符 | 确认场景名称映射与受管集合。 |
| 退出进度卡住 | `valid()` 被中断或网络失败 | 查看 `exitIntentGeneration` 与 `obsExitState`，提示重新点击退出。 |
| HUD 部分数据缺失 | matchmaking 或 radar 降级 | 检查 operator 与 radar readiness，允许降级模式继续。 |
| 自动化反复重试 | backoff 未与 `clearRetryDelay` 协作 | 让 operator 清除重试，并确认没有新的 begin-exit 请求。 |

**章节来源**
- [cs2-status.ts](file://apps/web/src/preparation/cs2-status.ts)
- [prepare-readiness.ts](file://apps/companion/src/obs/prepare-readiness.ts)
- [exit-status.ts](file://apps/companion/src/obs/exit-status.ts)

## 结论
`createProduction` 的状态模型提供了进入准备、直播、隐藏、关闭和忙碌边界的清晰框架；`obsExitStatus` 为安全退出提供了可验证的最终状态语义。通过 `selectObsWaitingForExit`、`restoreObsExitSettings` 与 `scheduleObsExit` 的组合，Mizar 能在退出前收敛 OBS 到受管 waiting 场景，再按固定顺序恢复视频和节目，并在 `valid()` 失败时统一降级为 `unconfirmed`，从而保证 UI 与真实状态保持一致。`program-scenes` 的 `DesiredState` 与 `sceneName` 分离，使受管场景集合可以与任意 OBS 场景名共存；`desktop-overlay` 的可见性语义进一步保护用户在准备完成前不会误以为已在节目状态，也在退出恢复未完成时给出明确提示。就绪系统把 match、gameplay、radar、matchup、bp、identity、game-data 和 OBS 的统一视图暴露给准备层，再通过 `ProductionGuidanceStore` 转换为可操作的用户提示。automation 开关与 operator 优先级结合 retry/backoff，保证了在无人工干预时可自动恢复，在有人工介入时可及时退避。最后，OBS 的 `external`/`switching` 或不匹配当前 active scene 的状态、identity mismatch、以及 exit status unconfirmed，都是应当显式呈现的故障信号。