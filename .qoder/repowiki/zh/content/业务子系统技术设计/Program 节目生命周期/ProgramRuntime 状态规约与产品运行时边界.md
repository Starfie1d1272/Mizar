# ProgramRuntime 状态规约与产品运行时边界

<cite>
**本文引用的文件**
- [types.ts](file://packages/core/src/runtime/types.ts)
- [reducer.ts](file://packages/core/src/runtime/reducer.ts)
- [index.ts](file://packages/core/src/runtime/index.ts)
- [program-runtime.ts](file://apps/companion/src/runtime/program-runtime.ts)
- [product-runtime.ts](file://apps/companion/src/runtime/product-runtime.ts)
- [runtime-boundaries.test.ts](file://apps/companion/test/runtime-boundaries.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

本文聚焦 `@mizar/core` 中的 `RuntimeState` 规约，以及 Companion 层如何将这一纯函数式运行期状态机包装为可生产部署的 `ProgramRuntime`。其核心职责是把遥测观测、程序轮次事件、来源代数演进和算图执行重置统一收敛到强一致快照；随后，`ProductRuntime` 在 HTTP 控制面上暴露启动确认、停止握手、健康查询等本地受保护能力。

设计目标包括：

- 以 `RuntimeState` 为唯一真实数据源，所有变更都通过纯函数 `reduceRuntime` 产生新状态及转换。
- 用 `lastDisposition`、最近转换数组、身份解析器和序列号维护诊断可见性，但把诊断缓存长度限制在常量上限以内。
- 通过身份上下文、观测游标、程序来源代数与地图纪元四元组对齐 `IdentityResolution` 与 `SeriesSideProof`。
- 把 `SeriesProgressCheckpointStore` 写入、试播模式和本地恢复语义纳入持久化边界，避免回放污染生产事实。
- 由 `product-runtime.ts` 对 `/runtime/startup-confirmed`、`/operator/runtime/stop`、`/health` 施加 `x-runtime-token` 校验与本地会话约束。

[本节不直接分析具体代码文件，因此不提供章节来源]

## 项目结构

以下图示展示 `@mizar/core` 运行期包与 Companion 生产包装之间的文件边界。

```mermaid
graph TB
  subgraph "Core 运行时规约"
    Types["Core RuntimeState<br/>types.ts"]
    Reducer["pure reduceRuntime<br/>reducer.ts"]
    Index["Core 对外导出<br/>index.ts"]
  end

  subgraph "Companion 生产包装"
    ProgramRuntime["ProgramRuntime<br/>program-runtime.ts"]
    ProductRuntime["HTTP 控制面<br/>product-runtime.ts"]
  end

  subgraph "外部协作者"
    Identity["@mizar/core/identity"]
    Series["@mizar/core/series-progress"]
    Freshness["@mizar/core/runtime/freshness"]
  end

  Types --> Reducer
  Reducer --> ProgramRuntime
  Index --> ProgramRuntime
  ProgramRuntime --> Identity
  ProgramRuntime --> Series
  ProgramRuntime --> Freshness
  ProductRuntime --> ProgramRuntime
```

**图表来源**
- [types.ts:24-60](file://packages/core/src/runtime/types.ts#L24-L60)
- [reducer.ts:256-290](file://packages/core/src/runtime/reducer.ts#L256-L290)
- [program-runtime.ts:38-117](file://apps/companion/src/runtime/program-runtime.ts#L38-L117)
- [product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)

**章节来源**
- [types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)
- [index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)

## 核心组件

### Core 中的 RuntimeState 与输入契约

`RuntimeState` 是 Core 层的不可变快照根。它包含生产者实例标识、直播会话绑定、单调序列号、程序来源代数、地图纪元、玩家统计、 objectives 计时、可选的最新遥测观测等字段。其中 `producerInstanceId` 和 `liveSession` 是贯穿整个运行期的身份锚点。

`RuntimeInput` 是唯一的状态推进入口，包括可信程序轮次事件、带源码代数的遥测观测、程序来源代数演进与地图执行显式重置。每种输入都会由 `reduceRuntime` 归约为 `RuntimeReduceResult`，产出新状态、零到多个 `RuntimeTransition` 和一个 `RuntimeDisposition`。

`createInitialRuntimeState` 提供默认值：初始会话为未绑定、来源代数为零、地图纪元为零，并用独立构造器初始化玩家统计和 objective 计时。

```mermaid
classDiagram
  class RuntimeState {
    +string producerInstanceId
    +LiveSessionBinding liveSession
    +number runtimeSeq
    +RuntimeProgramSourceState programSource
    +RuntimeMapState map
    +MapPlayerStatsAccumulator playerStats
    +RuntimeObjectiveTimingState objectiveTiming
    +TelemetryObservation programTelemetry
  }

  class RuntimeContinuityPolicy {
    +number staleAfterMs
    +number objectiveClockLeaseMs
  }

  class RuntimeReduceResult {
    +RuntimeState state
    +RuntimeTransition[] transitions
    +RuntimeDisposition disposition
  }

  class RuntimeDisposition {
    <<union>>
    | accepted baseline
    | accepted contiguous
    | accepted gap-resync
    | accepted stale-recovery
    | ignored duplicate
    | ignored out-of-order
    | ignored non-monotonic-time
    | ignored stale-generation
    | ignored generation-ahead
    | ignored invalid-generation-advance
    | ignored map-not-established
    | ignored untrusted-round-events
  }

  RuntimeState --> RuntimeContinuityPolicy : "由外层注入策略"
  RuntimeReduceResult --> RuntimeState : "返回新状态"
  RuntimeReduceResult --> RuntimeDisposition : "携带接受或忽略原因"
```

**图表来源**
- [types.ts:36-94](file://packages/core/src/runtime/types.ts#L36-L94)
- [types.ts:117-160](file://packages/core/src/runtime/types.ts#L117-L160)
- [types.ts:161-186](file://packages/core/src/runtime/types.ts#L161-L186)

### ProgramRuntime 的生产包装

`ProgramRuntime` 是可变的核心运行时包装器。它持有当前 `RuntimeState`、最近最多 32 条 `RuntimeTransition`、上一次接受结果的 `lastDisposition`、身份解析器、系列进度对象与检查点存储。

构造函数从兼容字符串重载或完整选项中读取：

| 参数 | 用途 | 默认行为 |
|---|---|---|
| `producerInstanceId` | 标识生产者的进程或部署实例 | 必填 |
| `liveSession` | 初始直播会话绑定 | 默认为未绑定 |
| `continuityPolicy` | 时序连续性阈值 | 使用生产策略 |
| `seriesProgressCheckpointStore` | 系列进度检查点持久化 | 可为空，跳过持久化 |
| `onSeriesProgressDiagnostic` | 检查点读写失败上报 | 可选回调 |

生产默认连续性策略固定为过期阈值 20 秒、目标时钟租赁时长复用 core 默认值。最近转换数组上限为 32。

`acceptObservation`、`bindContext`、`resetSession`、`advanceProgramSourceGeneration`、`resetMapExecution` 和 `executeOperatorCommand` 都是面向外部的公开操作语义。它们把调用转换为 `reduceRuntime` 的输入，并把结果写入内部状态、最近转换、身份上下文与系列进度队列。

**章节来源**
- [program-runtime.ts:44-117](file://apps/companion/src/runtime/program-runtime.ts#L44-L117)
- [program-runtime.ts:151-201](file://apps/companion/src/runtime/program-runtime.ts#L151-L201)
- [program-runtime.ts:621-646](file://apps/companion/src/runtime/program-runtime.ts#L621-L646)
- [program-runtime.ts:755-785](file://apps/companion/src/runtime/program-runtime.ts#L755-L785)

### ProductRuntime 的 HTTP 控制面

`ProductRuntime` 接口描述一个产品的只读实例能力模型，包括版本、制品摘要、Git 提交、实例标识和控制令牌。

`registerProductStartupConfirmation` 注册 `/runtime/startup-confirmed`。只有回环绑定主机且请求头中带有安全比较后的 `x-runtime-token` 时，才允许触发启动确认。否则返回 403。

`registerProductStop` 注册 `/operator/runtime/stop`。它先校验实例身份；再通过 `operations.readTrial` 判断是否处于 Demo 试播或正在恢复的本地会话。若处于活动态但未标记 `localRestored`，返回 409，要求先结束试播并恢复游戏配置。成功时调用制作流程关闭，再异步调用实际停止。

`writeRuntimeFlushReceipt` 在满足 `MIZAR_STATE_ROOT`、制品实例标识符格式与运行时环境实例标识一致时，写出本地收尾收据文件。

`registerRuntimeHealth` 暴露 `/health`，聚合录制器、CS2 遥测源和可选项中的产品元信息，并根据退化信号输出 `ok` 或 `degraded`。

```mermaid
sequenceDiagram
  participant Caller as "本地主程序"
  participant Http as "Fastify 路由"
  participant Auth as "hasRuntimeIdentity"
  participant Product as "ProductRuntime 控制能力"

  Caller->>Http: "POST /runtime/startup-confirmed"
  Http->>Auth: "校验 origin 与 x-runtime-token"
  Auth-->>Http: "通过或返回 403"
  Http->>Product: "执行启动确认"
  Product-->>Http: "完成异步准备"
  Http-->>Caller: "{ status: 'confirmed' }"

  Caller->>Http: "POST /operator/runtime/stop"
  Http->>Auth: "校验控制令牌"
  Auth-->>Http: "通过或返回 403"
  Http->>Product: "readTrial 与 shutdown"
  Product-->>Http: "stopping 或 409"
  Http-->>Caller: "202 stopping 或错误"
```

**图表来源**
- [product-runtime.ts:20-50](file://apps/companion/src/runtime/product-runtime.ts#L20-L50)
- [product-runtime.ts:51-84](file://apps/companion/src/runtime/product-runtime.ts#L51-L84)
- [product-runtime.ts:86-142](file://apps/companion/src/runtime/product-runtime.ts#L86-L142)

## 架构总览

下图把 Core 纯函数规约与 Companion 可变包装、HTTP 控制面串联起来。左侧是幂等状态规约，右侧是生产生命周期与身份约束。

```mermaid
flowchart TD
  Observations["TelemetryObservation"]
  RoundEvents["可信程序轮次事件"]
  Generation["程序来源代数演进"]
  Reset["显式地图执行重置"]

  Reducer["Core reduceRuntime"]

  State["RuntimeState"]
  Transitions["RuntimeTransition 列表"]
  Disposition["RuntimeDisposition"]

  Producer["ProgramRuntime"]
  Identity["IdentityResolution"]
  Series["SeriesProgress"]
  Checkpoint["SeriesProgressCheckpointStore"]

  Startup["/runtime/startup-confirmed"]
  Stop["/operator/runtime/stop"]
  Health["/health"]

  Observations --> Reducer
  RoundEvents --> Reducer
  Generation --> Reducer
  Reset --> Reducer
  Reducer --> State
  Reducer --> Transitions
  Reducer --> Disposition

  Producer --> Reducer
  Producer --> Identity
  Producer --> Series
  Producer --> Checkpoint

  Startup --> Producer
  Stop --> Producer
  Health --> Producer
```

**图表来源**
- [reducer.ts:256-290](file://packages/core/src/runtime/reducer.ts#L256-L290)
- [program-runtime.ts:621-747](file://apps/companion/src/runtime/program-runtime.ts#L621-L747)
- [product-runtime.ts:20-142](file://apps/companion/src/runtime/product-runtime.ts#L20-L142)

## 详细组件分析

### reduceRuntime 的状态规约路径

`reduceRuntime` 根据输入种类分派：

1. **可信程序轮次事件**：校验死亡光标中的地图名称一致性，并在玩家统计数据发生变化时才接受，返回 `program-round-events` 原因。
2. **遥测观测**：进入 `reduceProgramTelemetry`，先调用连续性分类器判断是否为重复、乱序、非单调时间、过时来源或需要重新同步的观测。
3. **程序来源代数演进**：仅允许按顺序前进；成功时递增 `programSource.generation`，失效地图统计，并用新的生成编号重建 objective 计时。
4. **地图执行重置**：当尚未建立地图时拒绝，否则递增地图纪元、重置玩家统计并构造显式 `map_execution_changed` 转换。

遥测分支还负责：

- 首次观测时建立地图纪元一。
- 观察到不同地图名时递增地图纪元。
- 识别“相同地图重启”的特殊连续性场景。
- 计算竞争性观测标记。
- 更新 `programSource.lastAccepted`。
- 更新玩家统计与 objective 计时的连续性来源。
- 在有地图变化时输出 `observed-map-execution-changed`，否则调用遥测转换构建器产生轮次开始、轮次结束、地图结束等转换。

```mermaid
flowchart TD
  Start(["输入"])
  Kind{"输入类型"}

  Kind -->|"program-round-events"| RoundValidate["校验地图光标"]
  RoundValidate --> RoundOk{"统计数据变化?"}
  RoundOk -->|"否"| IgnoredRound["忽略 untrusted-round-events"]
  RoundOk -->|"是"| AcceptRound["accepted program-round-events"]

  Kind -->|"program-telemetry"| Classify["连续性分类"]
  Classify --> Ignored{"ignored?"}
  Ignored -->|"是"| IgnoreTelemetry["丢弃观测"]
  Ignored -->|"否"| MapNext["计算新地图状态"]
  MapNext --> UpdateState["更新 lastAccepted、map epoch、统计、计时"]
  UpdateState --> BuildTransitions["构建或选择转换"]
  BuildTransitions --> AcceptTelemetry["accepted + transitions"]

  Kind -->|"advance-program-source-generation"| GenerationAdvance["验证 next === current + 1"]
  GenerationAdvance --> GenFail["invalid-generation-advance"]
  GenerationAdvance --> GenAccept["source-generation-advanced"]

  Kind -->|"reset-map-execution"| ResetCheck{"已建立地图?"}
  ResetCheck -->|"否"| MapNotEstablished["map-not-established"]
  ResetCheck -->|"是"| ExplicitReset["explicit reset with new map epoch"]
```

**图表来源**
- [reducer.ts:61-104](file://packages/core/src/runtime/reducer.ts#L61-L104)
- [reducer.ts:105-196](file://packages/core/src/runtime/reducer.ts#L105-L196)
- [reducer.ts:201-243](file://packages/core/src/runtime/reducer.ts#L201-L243)
- [reducer.ts:245-290](file://packages/core/src/runtime/reducer.ts#L245-L290)

### ProgramRuntime.acceptObservation 与 apply 的包装逻辑

`acceptObservation` 会把遥测观测封装为 `program-telemetry` 输入，并绑定当前 `programSource.generation`。随后进入私有 `apply`，依次完成以下步骤：

1. 调用 `reduceRuntime`。
2. 用返回值替换当前状态。
3. 跟踪本次消费过的地图纪元，以便后续切换后终止旧匹配的遥测投递。
4. 接受遥测后将交付恢复等待标记重置。
5. 保存 `lastDisposition`。
6. 将新增转换加入最近转换数组并按 32 上限截断。
7. 若结果是接受状态，调用 `commitFacts` 更新身份、系列证明和系列进度。
8. 返回扩展后的 `ProgramCommitResult`，包含最终快照。

```mermaid
sequenceDiagram
  participant Caller as "上层驱动"
  participant Runtime as "ProgramRuntime"
  participant Core as "reduceRuntime"
  participant Identity as "IdentityResolver"
  participant Series as "SeriesProgress"
  participant Store as "SeriesProgressCheckpointStore"

  Caller->>Runtime: "acceptObservation(observation)"
  Runtime->>Core: "program-telemetry(generation, observation)"
  Core-->>Runtime: "state + transitions + disposition"
  Runtime->>Runtime: "维护 lastDisposition 与 recentTransitions"
  alt "disposition.accepted"
    Runtime->>Identity: "commitFacts()"
    Identity-->>Series: "identity + side proof"
    Series->>Store: "必要时保存检查点"
  end
  Runtime-->>Caller: "ProgramCommitResult"
```

**图表来源**
- [program-runtime.ts:234-254](file://apps/companion/src/runtime/program-runtime.ts#L234-L254)
- [program-runtime.ts:621-646](file://apps/companion/src/runtime/program-runtime.ts#L621-L646)
- [program-runtime.ts:325-354](file://apps/companion/src/runtime/program-runtime.ts#L325-L354)

### commitFacts 如何对齐身份与系列侧证明

`commitFacts` 的职责是让身份解析、身份上下文、观测游标、来源代数和地图纪元保持统一。它会：

1. 取当前身份上下文、`programSource.lastAccepted` 和 `generation`。
2. 没有上下文时解除身份绑定并直接刷新解析。
3. 缺少观测或未对齐 `lastAccepted.generation` 时，只在地图纪元变化后重新绑定上下文，然后直接采用身份解析器的最新结果。
4. 如果观测游标和身份上下文都存在，则基于观测证据做增量解析；但当底层解析器自身检测到来源代数或地图纪元变化而未走增量路径时，重新绑定上下文。
5. 记录本次使用的观测 `(sourceGeneration, receiveSequence)`，作为下次增量解析的比较基准。
6. 构造有效的 `SeriesSideProof`：必须包含依赖身份的结果、观测线阵差异或稳定映射，且两侧队伍不能为未知且不能相同。
7. 把身份上下文、有效证明交给 `synchronizeSeriesProgress`。

```mermaid
flowchart TD
  Start(["commitFacts"])
  Context{"存在 MatchContext?"}
  NoContext["解除绑定并刷新 identity"]
  MissingObs["观测或游标未就绪"]
  MapChanged{"地图纪元变化?"}
  Rebind["绑定上下文后取最新 identity"]
  Incremental["基于 identityEvidenceFromObservation 增量解析"]
  Evidence{"来源代数或地图纪元变化?"}
  ForceRebind["强制重新绑定上下文"]
  Validity{"sideMapping 合法且两侧不同?"}
  Proof["构造 SeriesSideProof"]
  Sync["synchronizeSeriesProgress(context, proof, origin)"]

  Start --> Context
  Context -->|"否"| NoContext --> Sync
  Context -->|"是"| MissingObs
  MissingObs -->|"是"| MapChanged
  MapChanged -->|"是"| Rebind --> Sync
  MapChanged -->|"否"| Incremental
  Incremental --> Evidence
  Evidence -->|"是"| ForceRebind --> Sync
  Evidence -->|"否"| Validity
  NoContext --> Validity
  Validity -->|"是"| Proof --> Sync
  Validity -->|"否"| ProofNull["proof = null"] --> Sync
```

**图表来源**
- [program-runtime.ts:151-201](file://apps/companion/src/runtime/program-runtime.ts#L151-L201)
- [program-runtime.ts:685-706](file://apps/companion/src/runtime/program-runtime.ts#L685-L706)

### synchronizeSeriesProgress 与持久化边界

`synchronizeSeriesProgress` 是身份与遥测最终落库到系列进度之间的协调器。它在传入上下文中止时清空试播标志、本地上下文、本地进度、待处理事件和恢复标记。在线流程中它会：

- 检测比赛或来源改变，清空历史待处理事件。
- 初次建立 `SeriesProgress`，尝试从检查点恢复。
- 兼容检查失败时写入 `checkpoint_incompatible` 告警。
- 对比 `matchId`、赛制、双方选手和地图计划指纹；若本地已冻结执行事实而比赛上下文冲突，则保留本地结果并写入 `context_result_conflict`。
- 刷新元数据并在线上或缓存来源下重合并结果。
- 在满足可用性、地图执行已知、恢复条件、遥测资格等边界后才真正减少 `SeriesProgress`。
- 记录被消费的地图用于终止跨比赛的遥测。
- 在非临时会话且非 fixture 模式下，把检查结果保存到检查点存储。

`persistSeriesProgress` 进一步过滤了临时会话、fixture 模式和缺失存储的情况，把保存异常或 Promise 异常收集为检查点写入失败诊断。诊断回调会被包裹为静默捕获，以免影响主运行期写入路径。

**章节来源**
- [program-runtime.ts:256-325](file://apps/companion/src/runtime/program-runtime.ts#L256-L325)
- [program-runtime.ts:326-415](file://apps/companion/src/runtime/program-runtime.ts#L326-L415)
- [program-runtime.ts:444-455](file://apps/companion/src/runtime/program-runtime.ts#L444-L455)
- [program-runtime.ts:708-747](file://apps/companion/src/runtime/program-runtime.ts#L708-L747)

### bindContext、resetSession、advanceProgramSourceGeneration 与 executeOperatorCommand

#### bindContext

`bindContext` 在 `MatchContext` 实体变化时重新绑定身份解析器，并立即刷新身份、提交事实和快照。它适合在匹配上下文加载或刷新前调用。

#### resetSession

`resetSession(transient)` 创建新的隔离会话：

- 分配新的 UUID 直播会话标识。
- 继承原 `producerInstanceId`。
- 使 `runtimeSeq` 加一。
- 程序来源代数加一。
- 用新的源代码代数初始化 objective 计时。
- 清空上次处置、最近转换、试播序列、交付恢复标志、消费地图、待恢复标记和最新身份证据。
- 最终调用 `commitFacts` 和 `getSnapshot`。

#### advanceProgramSourceGeneration

`advanceProgramSourceGeneration` 把当前来源代数递增一次，并由 `reduceGenerationAdvance` 确保只允许严格相邻的代数推进。失败时返回 `invalid-generation-advance`。

#### resetMapExecution

`resetMapExecution` 通过 `reset-map-execution` 输入让地图纪元递增、重置玩家统计，并输出显式 `map_execution_changed`。

#### executeOperatorCommand

`executeOperatorCommand` 先在内部提交事实，再调用 `applyOperatorCommand`：

| 返回码 | 含义 |
|---|---|
| `series_unbound` | 尚无系列上下文或进度 |
| `operator_bind_rejected` | 原因空、已结束地图、目标不是当前地图、地图纪元不一致或绑定状态未达成 |
| `operator_bind_applied` | 目标成为当前地图且系列已完成绑定 |

成功后会更新消费地图，并在非 fixture 且内容变化时持久化。

**章节来源**
- [program-runtime.ts:161-169](file://apps/companion/src/runtime/program-runtime.ts#L161-L169)
- [program-runtime.ts:203-222](file://apps/companion/src/runtime/program-runtime.ts#L203-L222)
- [program-runtime.ts:254-281](file://apps/companion/src/runtime/program-runtime.ts#L254-L281)
- [program-runtime.ts:356-444](file://apps/companion/src/runtime/program-runtime.ts#L356-L444)

### ProgramRuntimeSnapshot 的输出视图

`getSnapshot` 把易变的内部状态裁剪为只读快照，供上层诊断、HUD、投影、资源控制和序列化使用。它包含：

- `producerInstanceId`
- `sourceGeneration`
- `continuityPolicy`
- `current`
- `seriesProgress`
- `identity`
- `telemetryEligibleForMatch`
- 仅存在时对外的 `lastDisposition`
- 最近转换数组拷贝

该快照不应被视为数据库；它是某一时刻的有界视图，特别是 `recentTransitions` 最多保留 32 项。

**章节来源**
- [program-runtime.ts:593-611](file://apps/companion/src/runtime/program-runtime.ts#L593-L611)

### beginProduction、finishProduction 与试播模式的边界差异

这三种模式通过 `ProgramRuntime`、`resetSession`、`seriesOrigin`、`transientSession` 和检查点存储的配合实现边界控制。

| 维度 | 开始制作 | 结束制作 | Demo 试播 |
|---|---|---|---|
| 直播会话 | 通常绑定具体 `liveSessionId` | 可随下一场重置 | 可复用或按场次重置 |
| 临时会话 | 通常 false | 通常 false | 可能使用 `resetSession(true)` |
| 程序来源代数 | 随每局或每阶段递增 | 随对局结束递增 | 可按阶段重置 |
| 地图纪元 | 由遥测或显式重置推进 | 随地图结束推进 | 可由演示控制器驱动 |
| 检查点写入 | 非 fixture 且非临时会话时写入 | 通常写入收尾收据 | fixture 模式不读取也不写入 |
| 系列进度来源 | online 或 cache | 正常收敛 | 使用 `activateFixtureSeriesProgress` |
| 遥测可用性 | 通过 `isTelemetryEligibleForMatch` 判断 | 随比赛状态收敛 | fixture 观察被抑制 |

`recoveringTrial` 场景会在构建 `ProgramRuntime` 后立即以 `true` 调用 `resetSession`。这表示本地服务可以从试播恢复，而不是重新申请全新会话。同时，`restoreDeliveryContinuity` 允许在服务启动前恢复身份和基础代数，但明确要求 `runtimeSeq === 0`，即第一次遥测到达之前。

**章节来源**
- [program-runtime.ts:171-201](file://apps/companion/src/runtime/program-runtime.ts#L171-L201)
- [program-runtime.ts:223-254](file://apps/companion/src/runtime/program-runtime.ts#L223-L254)
- [program-runtime.ts:416-443](file://apps/companion/src/runtime/program-runtime.ts#L416-L443)
- [program-runtime.ts:755-785](file://apps/companion/src/runtime/program-runtime.ts#L755-L785)

### HTTP 控制面的安全性与响应语义

| 端点 | 入参要求 | 成功 | 失败 |
|---|---|---|---|
| `POST /runtime/startup-confirmed` | 回环绑定主机 + `x-runtime-token` 安全比对通过 | `{ status: 'confirmed' }` | 403 `runtime-control-denied` |
| `POST /operator/runtime/stop` | `x-runtime-token` 安全比对通过 | 202 `stopping` | 403、409 或带错误消息 |
| `GET /health` | 无鉴权 | 健康状态与产物元信息 | 无特定错误语义 |

`hasRuntimeIdentity` 使用 `timingSafeEqual` 比较缓冲区，并要求 `origin` 不存在、期望与实际 token 长度相等。启动确认额外校验 `isLoopbackBindHost`；停止接口要求本地主进程具有停止能力，并防止浏览器直接停止服务。

`registerProductStop` 中 `409` 的第一个条件是“试用活动且未标记 `localRestored`”。第二个条件来自 `beforeStop` 的阻塞消息。第三个条件出现在 `shutdown.result.ok === false` 时，仍继续关闭服务但记录警告日志。

`writeRuntimeFlushReceipt` 对实例标识符采用正则校验，并在实例标识与环境不一致时抛出错误。这使本地收尾过程具备明确的身份校验失败边界。

**章节来源**
- [product-runtime.ts:20-84](file://apps/companion/src/runtime/product-runtime.ts#L20-L84)
- [product-runtime.ts:86-101](file://apps/companion/src/runtime/product-runtime.ts#L86-L101)
- [product-runtime.ts:103-142](file://apps/companion/src/runtime/product-runtime.ts#L103-L142)

## 依赖关系分析

下图展示运行时关键模块的直接依赖。Core 的 `reducer` 不依赖 Companion 可变状态；Companion 的 `ProgramRuntime` 向上组合纯规约和下游身份与系列进度；HTTP 控制面只依赖 Fastify、本地网络策略与产品能力接口。

```mermaid
graph LR
  Reducer["Core reducer"]
  Types["Core types"]
  Freshness["Core freshness"]
  PlayerStats["Core player stats"]
  Objective["Core objective timing"]
  Transitions["Core transitions"]

  ProgramRuntime["ProgramRuntime"]
  Identity["Identity resolver"]
  Series["Series progress"]
  ProductRoute["Product runtime HTTP"]

  Types --> Reducer
  Freshness --> Reducer
  PlayerStats --> Reducer
  Objective --> Reducer
  Transitions --> Reducer
  Types --> ProgramRuntime
  Identity --> ProgramRuntime
  Series --> ProgramRuntime
  ProgramRuntime --> ProductRoute
```

**图表来源**
- [reducer.ts:1-20](file://packages/core/src/runtime/reducer.ts#L1-L20)
- [program-runtime.ts:1-38](file://apps/companion/src/runtime/program-runtime.ts#L1-L38)
- [product-runtime.ts:1-17](file://apps/companion/src/runtime/product-runtime.ts#L1-L17)

**章节来源**
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [program-runtime.ts:1-785](file://apps/companion/src/runtime/program-runtime.ts#L1-L785)
- [product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)

## 性能考虑

- `recentTransitions` 最大长度为 32。超过时在追加后再截断头部，避免无限增长，但也意味着长期诊断只能看到最近一次窗口。
- `pendingSeriesEvents` 批量累积并一次性取出，上限为 64。这降低每次转换都调用系列进度的成本。
- 身份解析优先使用 `identityEvidenceFromObservation` 的增量比较，仅在来源代数或地图纪元变化时重新绑定上下文。
- 检查点写入走异步 Promise 分支或同步分支，两者均捕获异常并上报诊断，不在主路径上抛出，降低 IO 抖动对运行期的冲击。
- `flushSeriesProgressCheckpoint` 在 `close()` 时以严格模式重新抛出写失败，便于宿主感知收尾失败。
- 遥测资格函数会提前拒绝比赛已消费、身份失配或降级未解析的玩家集合，减少无效 `SeriesProgress` 计算。

[本节为通用性能说明，不直接分析具体代码片段]

## 故障排查指南

### snapshot 版本不一致

`ProgramRuntimeSnapshot.current.programSource.generation` 由 `reduceRuntime` 更新，`lastAccepted.sequence` 随接受的遥测游标更新。如果上层缓存的快照来源于旧帧，再将其当作新状态输入，可能导致代数、序列、地图纪元不一致。应始终从 `getSnapshot` 取最新快照，或以 `runtimeSeq` 作为应用层版本号。

### transition 数组截断导致诊断丢失

`recentTransitions` 上限为 32。当系统出现长时间间隔后，早期丢包、乱序或连续性恢复事件的详细信息可能被切掉。排障时应关注 `lastDisposition` 中的最近原因，并通过连续采集最近快照来还原完整过渡窗口。

### checkpoint 写入失败

检查点读取失败记录 `checkpoint_read_failed`；读取但不兼容时写入 `checkpoint_incompatible`。写入失败通过 `reportSeriesDiagnostic` 上报 `checkpoint_write_failed`。如果 `seriesProgressCheckpointStore.save` 返回 Promise，其 rejection 也会被转为同一诊断码。排查时需检查 `onSeriesProgressDiagnostic` 是否捕获这些代码，并确认 `flushSeriesProgressCheckpoint(strict = true)` 是否在 `close()` 期间抛出。

### 启动确认与停止请求被拒绝

启动确认失败时优先检查：

- 请求是否来自回环绑定主机。
- 是否未发送 `origin`。
- `x-runtime-token` 是否存在、长度是否与 `controlToken` 一致。
- `timingSafeEqual` 比较是否失败。

停止请求还会检查 `trial.active && !trial.localRestored`。若仍处于 Demo 试播或未恢复本地游戏配置，会返回 `409`，要求先结束试播。此外，`beforeStop` 返回非空消息也会得到 `409`。

### 实例身份校验失败

`writeRuntimeFlushReceipt` 在下列情况抛出“本地收尾实例身份无效”：

- `MIZAR_STATE_ROOT` 为空或非绝对路径。
- 实例标识不符合 36 字符十六进制格式。
- `process.env.MIZAR_PRODUCT_INSTANCE` 与传入的 `instanceId` 不一致。

该类错误应在本地收尾脚本中直接打印，并阻止错误的 `.json` 收尾收据覆盖现有状态。

### 遥测未被系列进度消费

`queueSeriesEvents` 只把轮次结束、地图结束与地图执行变更编码为 `SeriesProgressEvent`。轮次开始不产生事件。如果上层只根据事件总数判定遥测投递，可能误判。排查时应对照 `state.programTelemetry.telemetry.map` 中的 `phase`、`roundNumber`、得分和胜负条件。

### 测试覆盖要点

`runtime-boundaries.test.ts` 覆盖就绪状态、安装优先级、本地元数据离线认证和失败恢复等场景，并引入 `createProgramRuntime` 用于演示恢复构造。相关断言可用于验证 `liveSessionId`、系列恢复标志与检查点交互是否符合设计。

**章节来源**
- [program-runtime.ts:325-354](file://apps/companion/src/runtime/program-runtime.ts#L325-L354)
- [program-runtime.ts:416-444](file://apps/companion/src/runtime/program-runtime.ts#L416-L444)
- [program-runtime.ts:621-747](file://apps/companion/src/runtime/program-runtime.ts#L621-L747)
- [product-runtime.ts:20-101](file://apps/companion/src/runtime/product-runtime.ts#L20-L101)
- [runtime-boundaries.test.ts:1-200](file://apps/companion/test/runtime-boundaries.test.ts#L1-L200)

## 结论

`RuntimeState` 是一个精简但表达能力完整的遥测运行期状态根。`reduceRuntime` 保证输入→状态→过渡→处分的确定性，而 `ProgramRuntime` 在此基础上叠加身份解析、系列侧证明、系列进度和最近诊断窗口，使其具备生产可用性与排障可见性。

`PRODUCTION_RUNTIME_CONTINUITY_POLICY` 的 20 秒陈旧阈值和 `OBJECTIVE_CLOCK_LEASE_MS` 共同决定遥测连续性修复策略；`PROGRAM_RUNTIME_RECENT_TRANSITIONS_MAX = 32` 则在长时诊断开销和排障信息之间取得平衡。

`commitFacts`、`synchronizeSeriesProgress` 和 `persistSeriesProgress` 构成“观测 → 身份 → 系列事实 → 检查点”的稳定落库链。`ProductRuntime` 的 HTTP 控制面则把这个内部链条约束在本地可控边界内，用 `x-runtime-token`、回环绑定和 `localRestored` 共同防止远程或浏览器滥用停止与启动确认能力。

生产接入的典型写法是：

1. 用 `new ProgramRuntime(options)` 或 `createProgramRuntime(...)` 创建包装。
2. 通过 `acceptObservation`、`acceptTrustedRoundEvents`、`advanceProgramSourceGeneration`、`resetMapExecution` 推进状态。
3. 在匹配上下文变更后调用 `bindContext`。
4. 每局结束时调用 `resetSession(false)`。
5. 在 Demo 恢复或试播场景中调用 `resetSession(true)`。
6. 启动确认与停止通过 `registerProductStartupConfirmation` 与 `registerProductStop` 注册到 Fastify 应用。
7. 定期获取 `runtime.getSnapshot()`，并结合 `lastDisposition` 与 `recentTransitions` 进行远端诊断与监控。

[本节为总结性说明，不直接分析具体代码文件，因此不提供章节来源]