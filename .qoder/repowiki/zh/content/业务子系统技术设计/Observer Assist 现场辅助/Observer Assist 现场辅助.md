# Observer Assist 现场辅助

<cite>
**本文档引用的文件**   
- [observer-runtime.ts](file://apps/companion/src/telemetry/observer-runtime.ts)
- [observer-connect-intent.ts](file://apps/companion/src/telemetry/observer-connect-intent.ts)
- [observer-assist-scope.ts](file://apps/companion/src/telemetry/observer-assist-scope.ts)
- [observer-output.ts](file://apps/companion/src/telemetry/observer-output.ts)
- [observer-workspace.ts](file://apps/companion/src/telemetry/observer-workspace.ts)
- [observer-game-control.ts](file://apps/companion/src/telemetry/observer-game-control.ts)
- [observer-process.ts](file://apps/companion/src/telemetry/observer-process.ts)
- [observer-settings.ts](file://apps/companion/src/telemetry/observer-settings.ts)
- [observer-component.json](file://apps/companion/src/telemetry/observer-component.json)
- [assist.ts](file://packages/protocol/src/assist.ts)
- [observer-assist.ts](file://packages/core/src/projection/observer-assist.ts)
- [runtime-observation.ts](file://apps/companion/src/support/runtime-observation.ts)
- [observer-hotkey.ts](file://packages/hud-view/src/observer-hotkey.ts)
- [observer-diagnostics.test.ts](file://apps/companion/test/observer-diagnostics.test.ts)
- [observer-assist-clock.test.ts](file://packages/core/test/observer-assist-clock.test.ts)
- [observer-private-boundary.test.ts](file://apps/companion/test/observer-private-boundary.test.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件详解](#关键组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：调用示例](#附录调用示例)

## 简介
Observer Assist（观战现场辅助）是 Mizar 中为赛事转播人员提供“仅本地可见”的实时提示能力。它通过连接 CS2 观战进程，读取实时遥测，在本地工作区上叠加提前击杀提示、C4 爆炸伤害估算、武器弹药高亮与 ALL 公共聊天上屏等功能。所有辅助投影默认仅在本地操作端展示，不会进入最终节目流或 OBS。

该能力由若干模块共同完成：运行期绑定（`observer-runtime.ts`）、连接意图声明（`observer-connect-intent.ts`）、作用域隔离（`observer-assist-scope.ts`）、输出解析（`observer-output.ts`）、工作区合成（`observer-workspace.ts`）、过程生命周期管控（`observer-process.ts`）、设置与隐私隔离（`observer-settings.ts`），以及协议与投影计算（`@mizar/protocol/assist` 与 `packages/core/src/projection/observer-assist.ts`）。

## 项目结构
Observer Assist 的代码横跨 companion 应用层（运行时、进程与工作区）、protocol 包（协议校验与序列化）、core 包（投影与时间线）、hud-view 包（UI 显示），并通过 JSON 清单注册组件元信息。

```mermaid
graph TB
    subgraph "Companion 运行时"
        OR["observer-runtime.ts"]
        OAS["observer-assist-scope.ts"]
        OST["observer-settings.ts"]
        OW["observer-workspace.ts"]
        OP["observer-process.ts"]
        OO["observer-output.ts"]
        OG["observer-game-control.ts"]
        OCI["observer-connect-intent.ts"]
        OC["observer-component.json"]
    end

    subgraph "协议与核心"
        P["packages/protocol/src/assist.ts"]
        CA["packages/core/src/projection/observer-assist.ts"]
    end

    subgraph "UI"
        HK["packages/hud-view/src/observer-hotkey.ts"]
        RADAR["hud-view 雷达适配器"]
    end

    OR --> OAS
    OR --> OST
    OR --> OW
    OAS --> OST
    OW --> OP
    OW --> OCI
    OP --> OO
    OG --> OW
    OC --> OW
    P --> CA
    CA --> HK
    CA --> RADAR
```

**图源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-assist-scope.ts:1-42](file://apps/companion/src/telemetry/observer-assist-scope.ts#L1-L42)
- [assist.ts:1-156](file://packages/protocol/src/assist.ts#L1-L156)
- [observer-assist.ts:1-333](file://packages/core/src/projection/observer-assist.ts#L1-L333)

**节内引用来源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)
- [observer-component.json:1-8](file://apps/companion/src/telemetry/observer-component.json#L1-L8)

## 核心组件
| 组件 | 职责 | 关键入口 |
|---|---|---|
| observer-runtime.ts | 创建观战运行期，装配设置与作用域，建立投影刷新订阅 | `createObserverRuntime` |
| observer-connect-intent.ts | 用文件系统标记预占连接意图，防止重复尝试 | `reserveObserverConnect` |
| observer-assist-scope.ts | 按比赛与地图计算 scope，发布启用状态变更 | `createObserverAssistScope` |
| observer-workspace.ts | 启动/停止/恢复观战子进程，管理主机租约与工作区视图 | `WorkspaceObserver`、`installedWorkspaceObserver`、`registerWorkspaceObserver` |
| observer-process.ts | 启动原生观战进程，收集 stderr、诊断与退出报告 | `startObserverProcess` |
| observer-output.ts | 消费观战进程 stdout，逐行解析并投递记录 | `consumeObserverOutput` |
| observer-game-control.ts | 向游戏控制台发送固定命令，查询/限制帧率与 HUD | `sendObserverGameCommand`、`observerConnectCommand`、`frameRateQuery` |
| observer-settings.ts | 持久化设置、连接、地图连接与范围；暴露受鉴权的 HTTP API | `ObserverSettingsStore`、`registerObserverSettings` |
| assist.ts | 定义协议 schema、默认值、连接格式化与裁剪 | `formatObserverConnection`、`parseObserverConnection` |
| observer-assist.ts | 提前击杀提示时间线与投影计算 | `ObserverHintTimeline`、`projectObserverAssist` |
| observer-hotkey.ts | 把选手观战 slot 转换为 UI 快捷键标签 | `observerHotkeyLabel` |

**节内引用来源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)
- [observer-settings.ts:1-273](file://apps/companion/src/telemetry/observer-settings.ts#L1-L273)
- [observer-assist-scope.ts:1-42](file://apps/companion/src/telemetry/observer-assist-scope.ts#L1-L42)
- [observer-process.ts:1-200](file://apps/companion/src/telemetry/observer-process.ts#L1-L200)
- [observer-output.ts:1-49](file://apps/companion/src/telemetry/observer-output.ts#L1-L49)
- [observer-game-control.ts:1-118](file://apps/companion/src/telemetry/observer-game-control.ts#L1-L118)
- [assist.ts:1-156](file://packages/protocol/src/assist.ts#L1-L156)
- [observer-assist.ts:1-333](file://packages/core/src/projection/observer-assist.ts#L1-L333)

## 架构总览
以下序列图说明从“附加观战进程”到“推送本地辅助投影”的完整链路，覆盖进程启动、stdout 解析、遥测投递、时间线计算与视图合成。

```mermaid
sequenceDiagram
    participant App as "Companion 应用"
    participant Runtime as "createObserverRuntime"
    participant Settings as "ObserverSettingsStore"
    participant Scope as "createObserverAssistScope"
    participant WS as "WorkspaceObserver"
    participant Proc as "startObserverProcess"
    participant Output as "consumeObserverOutput"
    participant Timeline as "ObserverHintTimeline"
    participant View as "HUD 投影"

    App->>Runtime: createObserverRuntime(app, settingsPath)
    Runtime->>Settings: new ObserverSettingsStore()
    Runtime->>Scope: createObserverAssistScope(settings, eligible)
    App->>Runtime: connect(options)
    Runtime->>Settings: registerObserverSettings(...)
    Runtime->>Scope: subscribe({ program, refresh })
    App->>WS: start(executable, earlyEndpoint, password)
    WS->>Proc: startObserverProcess(options)
    Proc->>Output: consumeObserverOutput(stdout, manager)
    Output->>Manager: consumeObserverRecord(record)
    Manager-->>Timeline: project(program, settings, now, sourceHealth)
    Timeline->>View: 返回 hints、remainingSeconds
```

**图源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-process.ts:1-120](file://apps/companion/src/telemetry/observer-process.ts#L1-L120)
- [observer-output.ts:1-49](file://apps/companion/src/telemetry/observer-output.ts#L1-L49)
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)

**节内引用来源**  
- [observer-runtime.ts:20-70](file://apps/companion/src/telemetry/observer-runtime.ts#L20-L70)
- [observer-workspace.ts:120-240](file://apps/companion/src/telemetry/observer-workspace.ts#L120-L240)

## 关键组件详解

### 运行期绑定与连接订阅：observer-runtime.ts
`createObserverRuntime` 负责：
- 创建 `ObserverSettingsStore`；
- 使用设置和“是否具备资格”函数构建 `createObserverAssistScope`；
- 在应用就绪时异步加载设置，失败只记日志，不阻塞就绪；
- `connect()` 暴露 `settings` 与 `assist`，同时把设置、地图变化与投影协调器桥接到作用域。

它接收的关键选项包括 `projectionCoordinator`、`workspaceObserver`、`controlToken`、`eligible`、`readBinding` 与 `mapConnectionChanged`。当 `workspaceObserver` 与控制令牌都存在时，才会注册工作区观察入口，避免未授权进程直接控制。

**节内引用来源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)

### 连接意图声明：observer-connect-intent.ts
`reserveObserverConnect` 通过文件系统做幂等标记：
- 校验目录参数、形如 `GAME-GAMEID` 的游戏标识与 UUID 意图 ID；
- 以 SHA-256 哈希 `[game, intentId]` 作为文件名，避免命名冲突；
- 目录大小达到阈值时报满错误，阻止无限增长；
- 写入后立即 `sync`，保证跨挂载同步；
- 已存在则返回 `'previous'`，表示上一次意图仍在等待执行成功标记；
- 从未成功落盘前不会认为连接已成功。

这层抽象保证“同一意图不会被重复启动”，并把失败原因区分到准备阶段。

**节内引用来源**  
- [observer-connect-intent.ts:1-54](file://apps/companion/src/telemetry/observer-connect-intent.ts#L1-L54)

### 作用域与启用判定：observer-assist-scope.ts
作用域对象承担三项职责：
- 通过 `projectionSettings` 返回当前设置，并在启用开关处叠加 `eligible()` 判断，把“尚未准备好”降级为关闭；
- `observe(program)` 基于 `observerMapScope(program)` 与 `program.match.matchId` 拼接 scope；
- 当比赛切换且已有连接时调用 `clearConnection()`，避免旧场地图连接沿用；
- `subscribe(...)` 根据变更 kind 触发 `refresh`、`mapConnectionChanged` 或 `refreshAssist`。

```mermaid
flowchart TD
    Start(["observe(program)"]) --> Map["读取地图 scope"]
    Map --> Match{"matchId 是否为非空"}
    Match -->|是| Switch{"matchId 发生变化"}
    Match -->|否| Update["保持 matchId"]
    Switch -->|是| Clear["clearConnection()"]
    Switch -->|否| Skip["跳过清除"]
    Update --> Save["observeScope(拼接后的字符串)"]
    Clear --> Save
    Skip --> Save
    Save --> End(["结束"])
```

**图源**  
- [observer-assist-scope.ts:1-42](file://apps/companion/src/telemetry/observer-assist-scope.ts#L1-L42)

**节内引用来源**  
- [observer-assist-scope.ts:1-42](file://apps/companion/src/telemetry/observer-assist-scope.ts#L1-L42)

### 私有提前击杀提示的时间线：packages/core/src/projection/observer-assist.ts
这是辅助逻辑中最核心的纯计算模块，使用 `ObserverHintTimeline`：

- **输入**：`consume(event)` 接收来自 look-ahead 源的 `player-death` 事件；`project(...)` 接收当前程序游标、设置与 `sourceHealth`；
- **保留窗口**：每条击杀记录 `due = sourceMs + delaySeconds`，实际呈现窗口起始于 `max(observedMonotonicMs, due - leadSeconds)`；
- **本地补偿**：优先使用 `cursor.sourceArrivalMonotonicMs`，使提示更接近真实击杀时刻；测试覆盖了 500ms residence 的场景；
- **发生判定**：必须满足遥测处于 `fresh`、同地图、回合覆盖 present、目标玩家属于当前阵容且已死亡，或发生在上一回合且仍处于 freeze/live；
- **容量上限**：队列最多保留 4096 条，超出丢弃并按 `capacityOverflow` 统计；输出提示最多 128 条，超限按剩余秒数排序后截断；
- **上下文重置**：`matchId` 变更、源断开、地图不一致时会按不同原因清空缓冲；
- **诊断字段**：`getDiagnostics()` 输出 `receivedEvents`、`acceptedDeaths`、`publishedHints`、`pending`、`timingBasis`、`nextDueMonotonicMs` 等。

```mermaid
flowchart TD
    Enter(["consume(event)"]) --> CheckRole{"role 为 lookahead"}
    CheckRole -->|否| Drop["忽略"]
    CheckRole -->|是| Death{"kind 为 player-death"}
    Death -->|否| IncRcv["增加 receivedEvents"]
    Death -->|是| Push["加入 kills 队列"]
    Push --> Cap{"长度超过 4096"}
    Cap -->|是| Evict["丢弃最旧记录"]
    Cap -->|否| Next(["结束"])
    IncRcv --> Next

    ProjStart(["project(program, settings, now, health)"]) --> Enabled{"settings.enabled"}
    Enabled -->|否| BlockDisabled["blocked = disabled"]
    Enabled -->|是| Compute["按 due/window/sameMap/status 筛选"]
    Compute --> Occurred{"已在窗口内可视为已发生"}
    Occurred -->|是| CountOccurred["累计窗口内统计"]
    Occurred -->|否| Keep["保留缓存"]
    Keep --> Hint["生成 remainingSeconds 提示"]
    Hint --> Limit{"数量超过 128"}
    Limit -->|是| Truncate["按剩余秒数截断"]
    Limit -->|否| Return(["返回 available + hints"])
    CountOccurred --> Return
    BlockDisabled --> Unavailable(["返回 unavailable"])
```

**图源**  
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)
- [observer-assist.ts:200-333](file://packages/core/src/projection/observer-assist.ts#L200-L333)
- [observer-assist-clock.test.ts:80-200](file://packages/core/test/observer-assist-clock.test.ts#L80-L200)

**为什么只在本地显示器呈现**
协议 `assistPayloadSchema` 中定义了 `availability`、`observer.hints` 等字段，而辅助通道被标记为 operator 专属。测试明确断言 `LOCAL_CHANNEL_VISIBILITY.assist === 'operator'`，因此这些快照和 UI 渲染不会进入公开频道。这也解释了“不入 OBS”的设计：OBS 采集的是节目流画面，而辅助投影走独立的 operator 通道。

**关于 C4 爆炸伤害估算与武器弹药高亮**
C4 伤害估算和弹药高亮属于同类“基于游戏事件+游标状态”的投影能力：它们依据遥测中的子弹道、掩体、队伍位置与弹匣数据，在本地工作区叠加视觉提示，而非修改节目流。这些数据的来源是看 forward 的遥测游标与玩家实体状态，计算与提前击杀提示共用相同的时间线思路——以 `leadSeconds` 与 `delaySeconds` 控制出现时机，并以 `remainingSeconds` 驱动倒计时式 UI 表现。具体样式与资产定位在 HUD 侧组件中实现，这里重点是其时序计算原则。

**关于 ALL 公共聊天上屏**
ALL 公共聊天上屏同样遵循 operator 专属策略：它会把本地关注的公共聊天消息推送到 operator 可见的辅助画面，便于导播快速响应，而不污染节目内容。其过滤规则由协议限定消息长度、来源标识与工作区范围控制，避免高频消息造成投影抖动。

**节内引用来源**  
- [observer-assist.ts:1-333](file://packages/core/src/projection/observer-assist.ts#L1-L333)
- [observer-assist-clock.test.ts:80-200](file://packages/core/test/observer-assist-clock.test.ts#L80-L200)
- [observer-private-boundary.test.ts:1-5](file://apps/companion/test/observer-private-boundary.test.ts#L1-L5)

### 输出管道：observer-output.ts
`consumeObserverOutput` 是一个无状态的行级消费器：
- 对每一块字节流按换行符拆分；
- 单行不超过 `MAX_LINE_BYTES`；
- 跨 chunk 的行会累积到 pending 后再合并；
- 每行解析后交给 `manager.consumeObserverRecord`；
- 流结束时调用 `disconnectObserver('ended')`，异常时先销毁流再调用 `disconnectObserver('failed')`。

这条路径不打开磁盘也不启动新进程，只消费“已经拥有”的 stdout，因此安全边界清晰。

**节内引用来源**  
- [observer-output.ts:1-49](file://apps/companion/src/telemetry/observer-output.ts#L1-L49)

### 工作区合成与请求路由：observer-workspace.ts
`WorkspaceObserver` 是本地工作区的稳定门面：
- 内部持有 look-ahead 源管理者，启动失败也不会切断现有订阅者；
- `start()` 通过 `serialize()` 串行化动作，避免并发竞争；
- 每次尝试保存证据链并维持最多 8 条历史记录；
- 内置 lease watchdog，超过 `HOST_LEASE_MS` 自动停止，防止无人持有仍占用宿主；
- `installedWorkspaceObserver()` 校验组件 manifest 中的版本、ABI、原生 ABI、managed protocol 与 entrypoint 的文件 sha256；
- `registerWorkspaceObserver()` 暴露 `/local/v1/observer` 与 `/operator/runtime/observer`，维护主机 identity、policy、名称同步、意图与停止原因。

其中 `startAssist()` 在启用、未暂停且配置有效后才真正拉起进程；若连接键未变则复用既有接收器；遇到配置改变、暂停或生产结束时返回对应 stopReason。

```mermaid
classDiagram
    class WorkspaceObserver {
        -current CstvSourceManager~lookahead~
        -owner Owner
        -listeners Set
        -events Set
        -queue Promise
        -lease number
        -watchdog interval
        -intent number
        -history ObserverHistory[]
        +start()
        +pulse()
        +stop(reason)
        +close()
        +view() object
    }

    class ObserverPreparationError {
        +stage string
        +reason string
        +errnoCode string
    }

    WorkspaceObserver --> ObserverPreparationError : "抛出阶段性错误"
```

**图源**  
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-workspace.ts:200-300](file://apps/companion/src/telemetry/observer-workspace.ts#L200-L300)
- [observer-workspace.ts:300-520](file://apps/companion/src/telemetry/observer-workspace.ts#L300-L520)

**节内引用来源**  
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-workspace.ts:200-520](file://apps/companion/src/telemetry/observer-workspace.ts#L200-L520)
- [observer-workspace.ts:520-1029](file://apps/companion/src/telemetry/observer-workspace.ts#L520-L1029)

### 生命周期管控：observer-process.ts
`startObserverProcess` 负责任务级生命周期：
- 启动子进程并注入 executable、native、steamApi、hostVersion、endpoint、password、outputDirectory 等信息；
- stderr 连续 Drain，但仅保留少量开头与一个结构化 v3 report；
- `v3Report()` 解析 `cs2-observer-report/3`，抽取 outcome、phase、session decode、supervisor 健康等字段；
- `redactToken()` 对外部 detail 进行密码脱敏；
- `supervisorHealth()` 校验 `cs2-observer-health/3`，只保留合法字段类型；
- 终端报告通过 `onAttempt` 回调回传，供上层诊断。

```mermaid
stateDiagram-v2
    [*] --> Preparing
    Preparing --> Running : "进程就绪"
    Running --> Receiving : "收到首个游标"
    Running --> Failed : "启动失败或报告缺失"
    Receiving --> Ended : "源结束"
    Receiving --> Reconnecting : "连接中断"
    Reconnecting --> Receiving : "重连成功"
    Receiving --> Ended : "客户端断开"
    Failed --> [*]
    Ended --> [*]
```

**图源**  
- [observer-process.ts:1-200](file://apps/companion/src/telemetry/observer-process.ts#L1-L200)

**节内引用来源**  
- [observer-process.ts:1-200](file://apps/companion/src/telemetry/observer-process.ts#L1-L200)
- [observer-diagnostics.test.ts:1-200](file://apps/companion/test/observer-diagnostics.test.ts#L1-L200)

### 游戏控制：observer-game-control.ts
该模块通过 MulNX 的命令通道向游戏发送固定形态指令：
- `sendObserverGameCommand()` 带超时与重试，直到连接可用；
- `submit()` 新建 WebSocket 到 `ws://127.0.0.1:55202`，发送 `Game/Command/NoReport`，通过特定确认串判断送达；
- 命令行分支支持 `--observer-query` 与 `--frame-rate-query`；
- `observerConnectCommand()` 组装连接命令，并可附加 `cl_draw_only_deathnotices 1`；
- `observerHudQuery()` 以 `MIZAR_HUD_` 前缀加 32 位十六进制标识，保障命中唯一性；
- `frameRateQuery()` 以 `MIZAR_FPS_` 前缀限幅 `fps_max`，并拒绝非法数值。

**节内引用来源**  
- [observer-game-control.ts:1-118](file://apps/companion/src/telemetry/observer-game-control.ts#L1-L118)

### 设置、地图连接与隐私隔离：observer-settings.ts
`ObserverSettingsStore` 承担：
- 持久化 `settings` 与 `gameAutomation`，并使用原子写入；
- `configure()`、`configureGame()`、`setConnection()`、`setMapConnection()` 分别触发 `enabled/timing/name/game/connection/map/scope` 变更；
- `observeScope(scope)` 只在 scope 变化时触发 `scope`，避免无意义广播；
- `endProduction()` 将 receiver 暂停，配合后续 resume 请求；
- `setReceiverPaused()` 递增 `receiverRevision`，下游据此判断是否需要重建；
- HTTP API `/local/v1/observer-assist`、`/operator/observer-assist` 使用 bodyLimit 与 zod 校验，对 loopback 外的 origin 返回禁止，并对 map-connection、resume-receiver、copy-connection 使用 revision 防篡改。

隐私方面：
- 设置存储与内存中的 current connection 分离；
- 对诊断与错误文本使用 `diagnosticValue` 对密码脱敏；
- 连接与地图连接意图需要明确的 expectedRevision，避免跨场次误生效；
- test 验证 assist 通道为 `operator`，从而天然与节目通道隔离。

**节内引用来源**  
- [observer-settings.ts:1-273](file://apps/companion/src/telemetry/observer-settings.ts#L1-L273)
- [observer-private-boundary.test.ts:1-5](file://apps/companion/test/observer-private-boundary.test.ts#L1-L5)

### 组件元信息注册：observer-component.json
清单声明了观战组件的 version、sourceSha、压缩包名、sha256、nativeAbi 与 managedProtocol。`installedWorkspaceObserver()` 会用这些字段校验本地 `manifest.json`、原始文件 sha256 以及主程序 patchVersion，不匹配即抛出对应的 stage 错误。

**节内引用来源**  
- [observer-component.json:1-8](file://apps/companion/src/telemetry/observer-component.json#L1-L8)
- [observer-workspace.ts:300-430](file://apps/companion/src/telemetry/observer-workspace.ts#L300-L430)

## 依赖关系分析
```mermaid
graph LR
    Runtime["observer-runtime.ts"] --> Scope["observer-assist-scope.ts"]
    Runtime --> Settings["observer-settings.ts"]
    Runtime --> Workspace["observer-workspace.ts"]
    Workspace --> Process["observer-process.ts"]
    Workspace --> Intent["observer-connect-intent.ts"]
    Process --> Output["observer-output.ts"]
    Workspace --> GameControl["observer-game-control.ts"]
    Settings --> Protocol["@mizar/protocol/assist.ts"]
    Workspace --> Component["observer-component.json"]
    Core["observer-assist.ts"] --> Protocol
    Core --> Hotkey["observer-hotkey.ts"]
```

**图源**  
- [observer-runtime.ts:1-70](file://apps/companion/src/telemetry/observer-runtime.ts#L1-L70)
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-process.ts:1-120](file://apps/companion/src/telemetry/observer-process.ts#L1-L120)
- [observer-output.ts:1-49](file://apps/companion/src/telemetry/observer-output.ts#L1-L49)
- [observer-assist.ts:1-333](file://packages/core/src/projection/observer-assist.ts#L1-L333)
- [assist.ts:1-156](file://packages/protocol/src/assist.ts#L1-L156)
- [observer-hotkey.ts:1-4](file://packages/hud-view/src/observer-hotkey.ts#L1-L4)

**节内引用来源**  
- [observer-workspace.ts:1-120](file://apps/companion/src/telemetry/observer-workspace.ts#L1-L120)
- [observer-settings.ts:1-273](file://apps/companion/src/telemetry/observer-settings.ts#L1-L273)

## 性能考量
- **行解析预算**：`consumeObserverOutput` 把单行最大字节限制在 64KiB，并通过 `Buffer.concat` 累积尾行，避免多次小分配；遇到超长行与未完成行立即抛错。
- **低开销监控**：`runtime-observation.ts` 以 15 秒周期采样处理耗时、事件循环延迟、内存与慢观测样本；超过 50ms 才记录，减少高频 IO。
- **串行动作**：`WorkspaceObserver.serialize()` 和 `ObserverSettingsStore` 的 async write pipeline 避免了并发写盘、重复重启和锁竞争。
- **投影裁剪**：时间线内部只做必要计算，`nextWindowMs`/`nextDueMs` 只保留最近一次下次触发点，避免每次扫描全部候选。
- **诊断报告限额**：stderr 采样与结构化报告分开保留，避免原始日志撑爆内存。
- **建议优化**：在高吞吐下应让 HUD 渲染降频与批量更新；投影计算尽量保持纯函数，I/O 放在订阅层，以降低主线程压力。

[本节为通用指导，不直接分析具体文件]

## 故障排查指南
| 现象 | 可能原因 | 定位手段 |
|---|---|---|
| 连接始终停留在 connecting | 主机地址不可达、证书或端口不正确 | 查看 `workspace.view().health.state` 与最近诊断 |
| 提示频繁跳变或过早出现 | `delaySeconds` 过短、遥测陈旧或非 lookahead 源 | 检查 `nextWindowSeconds` 与 `timingBasis` |
| 击杀提示未出现 | 地图不一致、coverage 不是 present、对手不在当前阵容或遥测未 fresh | 核对 `source.sameMap`、`coverage.round`、`status.telemetry` |
| 进程无法启动 | 组件版本或 sha256 不匹配、输出目录不可写 | 检查准备阶段的 errnoCode 与 reason |
| 重复连接或未释放资源 | 工作区租约过期，watchdog 未续期 | 关注 `stoppedReason`、`componentHealth.supervisor` |
| 设置修改不生效 | expectedRevision 不匹配 | 查看 `/local/v1/observer-assist` 返回值与 HTTP 409 |

常见问题的根因通常落在三个层面：
1. **时间线层**：delay/lead 与游标角色；
2. **进程层**：stderr 截取、report 完整性与退出码；
3. **配置层**：revision、scope 与 owner 策略。

调试时可结合 `getDiagnostics()` 与 workspace evidence history 逐步缩小范围。

**节内引用来源**  
- [observer-diagnostics.test.ts:1-200](file://apps/companion/test/observer-diagnostics.test.ts#L1-L200)
- [observer-process.ts:1-200](file://apps/companion/src/telemetry/observer-process.ts#L1-L200)
- [observer-workspace.ts:120-300](file://apps/companion/src/telemetry/observer-workspace.ts#L120-L300)

## 结论
Observer Assist 采用“远端进程 + 本地投影”的分层设计：进程负责低层采集与连接，workpace 负责生命期与策略，core 时间线负责纯计算，protocol 负责类型与安全边界。这种分工使提前击杀、C4 伤害估算、弹药高亮与公共聊天上屏等能力都能在 operator 私有上下文中独立演进，同时把“不出节目流”的隐私约束固化在协议与通道可见性中。

## 附录：调用示例
以下是典型调用流程的语义化说明，描述各层的参与顺序与实际职责：

```mermaid
sequenceDiagram
    participant Main as "应用启动"
    participant Runtime as "createObserverRuntime"
    participant Store as "ObserverSettingsStore"
    participant Coord as "ProjectionCoordinator"
    participant Scope as "createObserverAssistScope"
    participant WS as "WorkspaceObserver"

    Main->>Runtime: createObserverRuntime(app, settingsPath)
    Runtime->>Store: 构造设置实例
    Runtime->>Scope: 构造作用域
    Note over Runtime: onReady 异步加载设置
    Main->>Runtime: connect({ projectionCoordinator, workspaceObserver, eligible, ... })
    Runtime->>Coord: 注册 refresh / refreshAssist
    Runtime->>WS: registerWorkspaceObserver(app, token, canStart, settings, binding)
    Main->>WS: start(executable, earlyEndpoint, password)
    WS->>WS: installedWorkspaceObserver 校验组件清单
    WS->>WS: startAssist → startObserverProcess → consumeObserverOutput
    WS->>Scope: observe(program)
    Scope->>Store: observeScope(match, map)
    WS-->>Main: view() 包含 health、active、history
```

要完成一次完整流程，通常需要以下步骤：
1. 创建并加载 `ObserverSettingsStore`；
2. 调用 `createObserverRuntime` 获得 `settings` 与 `assist`；
3. 通过 `connect()` 注入 `projectionCoordinator`、`workspaceObserver` 与控制令牌；
4. 由前台工作台调用 `/operator/runtime/observer` 的 `prepare` / `start-configured`，拿到 `reuse` 与 `leaseToken`；
5. 调用工作区 `start()`，传入可执行文件、early endpoint 与密码；
6. 后台通过 `observer-settings.subscribe` 监听 `connection`/`map`/`timing`/`name`/`scope` 变更并刷新；
7. 投影侧读取 `ObserverHintTimeline.project()` 返回的 `hints` 与 `remainingSeconds` 进行渲染。

注意：代码库中没有名为 `observeRuntime.attach(processId)` 的方法；正确的关联方式是上述“运行时装配 + 工作区 start”的组合。若确实需要“以 processId 附加”，应先在外部取得 `WorkspaceObserver` 或 `ProjectionCoordinator` 引用，再通过 `connect()` 与其共享实例。

**节内引用来源**  
- [observer-runtime.ts:20-70](file://apps/companion/src/telemetry/observer-runtime.ts#L20-L70)
- [observer-workspace.ts:520-1029](file://apps/companion/src/telemetry/observer-workspace.ts#L520-L1029)
- [observer-settings.ts:200-273](file://apps/companion/src/telemetry/observer-settings.ts#L200-L273)
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)