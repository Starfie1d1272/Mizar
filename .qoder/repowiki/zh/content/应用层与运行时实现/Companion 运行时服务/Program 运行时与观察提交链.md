# Program 运行时与观察提交链

<cite>
**本文引用的文件**
- [packages/core/src/runtime/index.ts](file://packages/core/src/runtime/index.ts)
- [packages/core/src/runtime/types.ts](file://packages/core/src/runtime/types.ts)
- [packages/core/src/runtime/continuity.ts](file://packages/core/src/runtime/continuity.ts)
- [packages/core/src/runtime/freshness.ts](file://packages/core/src/runtime/freshness.ts)
- [apps/companion/src/runtime/program-runtime.ts](file://apps/companion/src/runtime/program-runtime.ts)
- [apps/companion/src/runtime/observation-commit.ts](file://apps/companion/src/runtime/observation-commit.ts)
- [apps/companion/src/runtime/observation-driver.ts](file://apps/companion/src/runtime/observation-driver.ts)
- [apps/companion/src/runtime/product-runtime.ts](file://apps/companion/src/runtime/product-runtime.ts)
- [apps/companion/src/runtime/shutdown.ts](file://apps/companion/src/runtime/shutdown.ts)
- [apps/companion/src/runtime/debug-state.ts](file://apps/companion/src/runtime/debug-state.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能考虑](#性能考虑)
8. [故障排查](#故障排查)
9. [结论](#结论)

## 引言
本文聚焦 `@mizar/core` 的单一事实源模型在 Companion 中的持有与投影分发过程，重点说明 `ProgramRuntime` 如何成为可变 `RuntimeState` 的唯一所有者，以及从 CS2 GSI 遥测数据进入观测驱动、单向提交到观察结果发布、再到投影分发的完整链路。同时给出生产环境 `/runtime/startup-confirmed`、`/operator/runtime/stop` 与 `/health` 三个端点的安全假设与边界行为，并结合连续性策略、陈旧观测判定和重放会话关系给出可操作的性能与健壮性建议。

## 项目结构
以下图示展示与本主题直接相关的文件职责：

```mermaid
graph TB
    CoreIndex["packages/core/src/runtime/index.ts"]
    Types["packages/core/src/runtime/types.ts"]
    Continuity["packages/core/src/runtime/continuity.ts"]
    Freshness["packages/core/src/runtime/freshness.ts"]
    ProgramRuntime["apps/companion/src/runtime/program-runtime.ts"]
    ObservationCommit["apps/companion/src/runtime/observation-commit.ts"]
    ObservationDriver["apps/companion/src/runtime/observation-driver.ts"]
    ProductRuntime["apps/companion/src/runtime/product-runtime.ts"]
    Shutdown["apps/companion/src/runtime/shutdown.ts"]
    DebugState["apps/companion/src/runtime/debug-state.ts"]

    CoreIndex --> Types
    CoreIndex --> Continuity
    CoreIndex --> Freshness
    ProgramRuntime --> Types
    ProgramRuntime --> Continuity
    ProgramRuntime --> Freshness
    ObservationCommit --> ProgramRuntime
    ObservationDriver --> ObservationCommit
    ObservationDriver --> ProgramRuntime
    ProductRuntime --> Shutdown
    DebugState --> ProgramRuntime
    DebugState --> Types
```

图表来源
- [packages/core/src/runtime/index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [packages/core/src/runtime/types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)
- [packages/core/src/runtime/continuity.ts:1-75](file://packages/core/src/runtime/continuity.ts#L1-L75)
- [packages/core/src/runtime/freshness.ts:1-55](file://packages/core/src/runtime/freshness.ts#L1-L55)
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)
- [apps/companion/src/runtime/product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)
- [apps/companion/src/runtime/shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)
- [apps/companion/src/runtime/debug-state.ts:1-200](file://apps/companion/src/runtime/debug-state.ts#L1-L200)

**章节来源**
- [packages/core/src/runtime/index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [packages/core/src/runtime/types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)

## 核心组件
- `RuntimeState`：不可变的事实快照对象，包含生产者实例标识、当前程序来源、地图纪元、玩家统计、目标时钟进度与最新遥测引用。创建入口为 `createInitialRuntimeState`。
- `RuntimeContinuityPolicy`：定义陈旧阈值 `staleAfterMs` 和目标时钟续租时长 `objectiveClockLeaseMs`。
- `ProgramRuntime`：Companion 中唯一持有并修改 `RuntimeState` 的对象；对外暴露快照、观察接受、代际推进、算子命令执行等能力；内部通过 identityResolver 把 MatchContext、Lineup、Map Epoch 同步到 identity。
- `ProgramCommitResult`：观察提交的结果契约，包含状态变更、转换事件、处置结果、快照及匹配资格标记。
- `ProductRuntime`：运行时服务抽象，用于启动确认、停止与健康接口。

**章节来源**
- [packages/core/src/runtime/types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [apps/companion/src/runtime/product-runtime.ts:1-50](file://apps/companion/src/runtime/product-runtime.ts#L1-L50)

## 架构总览
CS2 GSI → 观测驱动 → 提交器 → ProgramRuntime → 投影协调层是完整的遥测落库与可见性传播路径。

```mermaid
sequenceDiagram
    participant GSI as "CS2 GSI"
    participant Driver as "ObservationDriver.dispatch"
    participant Commit as "ObservationCommit"
    participant Runtime as "ProgramRuntime"
    participant Reduce as "reduceRuntime"
    participant Projection as "ProjectionCoordinator"
    participant Output as "outputService.setCurrent"

    GSI->>Driver: TelemetryObservation
    Driver->>Commit: observation + sampleStageBinding?
    Commit->>Runtime: advanceProgramSourceGeneration 或 acceptObservation
    Runtime->>Reduce: reduceRuntime(state, input, policy)
    Reduce-->>Runtime: state、transitions、disposition
    Runtime-->>Commit: ProgramCommitResult
    Commit->>Output: publish(snapshot, result)
    Output->>Projection: onProjection(bundle.program)
    Projection->>Projection: ObserverAssist.observe(bundle.program)
```

图表来源
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [apps/companion/src/runtime/program-runtime.ts:430-785](file://apps/companion/src/runtime/program-runtime.ts#L430-L785)

## 详细组件分析

### ProgramRuntime：单一可变状态的所有者
构造函数根据 `producerInstanceId` 与可选 `liveSession` 构建初始 `RuntimeState`。生产环境下默认使用 `PRODUCTION_RUNTIME_CONTINUITY_POLICY`，其中 `staleAfterMs=20000` 和默认的 `DEFAULT_OBJECTIVE_CLOCK_LEASE_MS` 共同决定陈旧观测判定与 Objective Clock 续租。`bindContext` 通过 `identityResolver` 绑定 MatchContext，并调用 `commitFacts` 把 identity 与 Map Epoch 信息推入身份解析上下文，最终得到最新的 `IdentityResolution`。

关键行为约定如下：

| 方法 | 输入 | 主要副作用 | 返回值 | 重要约束 |
|---|---|---|---|---|
| `getSnapshot` | 无 | 读取 `state`、`identity`、`seriesProgress`、`recentTransitions` | `ProgramRuntimeSnapshot` | snapshot 是面向外部消费者的不可变视图，不直接暴露可变 state |
| `getCurrentState` | 无 | 返回 `this.state` | `RuntimeState` | 仅用于观察提交路径内检查 source generation 与 lastAccepted |
| `getRecentTransitions` | 无（间接） | — | 通常由 snapshot.recentTransitions 提供 | 内部限制长度为 `PROGRAM_RUNTIME_RECENT_TRANSITIONS_MAX`，即 32 |
| `advanceProgramSourceGeneration` | `{ monotonicMs, utc }` | 以新代际生成 runtimeSeq、objectiveTiming，追加 map execution 转换，队列系列事件 | `ProgramCommitResult` | 通过 `apply` 统一进入 `reduceRuntime` |
| `bindContext` | `(MatchContext?, ContextOrigin?)` | 更新 identityResolver，重建 identity 并推送系列进度事实 | `ProgramRuntimeSnapshot` | 没有 context 时解绑 identity |
| `resetSession(transient)` | `boolean` | 重置 live session、source generation+1、objective timing，清空近期转换和 series 上下文 | `ProgramRuntimeSnapshot` | transient=true 时持久化被抑制 |
| `acceptObservation` | `TelemetryObservation` | 按 `program-telemetry` 输入调用 `apply`，设置 delivery 恢复标记、队列系列事件 | `ProgramCommitResult` | 先取消 fixture 遥测抑制 |
| `executeOperatorCommand` | `OperatorCommand` | 再次 commit facts，校验 series 绑定状态，应用算子映射事件 | `SeriesOperatorCommandResult`，snapshot 来自最新 getSnapshot | 空 reason 或 mapEnded 时拒绝 |
| `synchronizeSeriesProgress` | `(context, sideProof, origin)` | 装载或创建 SeriesProgress，恢复/冲突判定，刷新 metadata 并重计结果 | `SeriesProgress \| null` | 受 transient、fixture 与 online/cache origin 控制 |
| `commitFacts` | 无 | 计算 valid identity、生成 seriesSideProof、同步 series progress | 无 | 依赖 programTelemetry、map.epoch、generation、lastAccepted |
| `publishSnapshot` | 无 | — | — | 快照发布由上层发布器完成，本类只提供 getSnapshot 语义 |

```mermaid
classDiagram
    class ProgramRuntime {
        -continuityPolicy
        -state
        -lastDisposition
        -recentTransitions
        -seriesProgressCheckpointStore
        -onSeriesProgressDiagnostic
        -identityResolver
        -identityContext
        -identityOrigin
        -lastIdentityEvidence
        -identity
        -seriesContext
        -seriesOrigin
        -fixtureSeriesProgressActive
        -transientSession
        -seriesProgress
        -seriesSideProof
        -pendingSeriesEvents
        -restorePending
        -deliveryRestoreAwaitingTelemetry
        -consumedMap
        -fixtureTelemetrySuppressed
        +constructor(options)
        +bindContext(context, origin)
        +acceptObservation(observation)
        +acceptTrustedRoundEvents(input, source)
        +advanceProgramSourceGeneration(at)
        +resetMapExecution(reason, at)
        +getCurrentState()
        +resetSession(transient)
        +executeOperatorCommand(command)
        +close()
        +getSourceFreshness(nowMonotonicMs)
        +getSnapshot()
        -apply(input)
        -queueSeriesEvents(transitions)
        -seriesObservation()
        -persistSeriesProgress()
        -commitFacts()
        -synchronizeSeriesProgress(context, proof, origin)
    }
```

图表来源
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [apps/companion/src/runtime/program-runtime.ts:500-785](file://apps/companion/src/runtime/program-runtime.ts#L500-L785)

**章节来源**
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [apps/companion/src/runtime/program-runtime.ts:500-785](file://apps/companion/src/runtime/program-runtime.ts#L500-L785)
- [packages/core/src/runtime/types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)

### 观察提交链：单向且顺序可复现
`observation-commit.ts` 负责把一次遥测观察转化为可发布的 `ProgramCommitResult`。其设计强调单向性与确定性：

- 若观测的单调时间距离上次接受的单调时间超过 `staleAfterMs`，则推进程序来源代际并发布中间快照；
- 随后调用 `acceptObservation`，得到最终处置；
- 当处置为 ignored 时立即调用 `onIgnored`；
- 当传入 `sampleStageBinding.mapOrder` 时，向 `SeriesProgress` 下发“将当前地图执行绑定到系列图序”的操作命令；
- 最后把最终结果发布出去，并以 accepted 作为整体调用返回结果。

```mermaid
flowchart TD
    Start(["收到 TelemetryObservation"]) --> ReadState["读取 current State 的 programSource.lastAccepted"]
    ReadState --> CheckStale{"是否超过 staleAfterMs？"}
    CheckStale -->|是| Advance["advanceProgramSourceGeneration({monotonicMs, utc})"]
    Advance --> PublishMiddle["publish(中间 Snapshot)"]
    PublishMiddle --> Accept["acceptObservation(observation)"]
    CheckStale -->|否| Accept
    Accept --> Disposition{"处置是否为 ignored？"}
    Disposition -->|是| OnIgnored["onIgnored(observation, disposition)"]
    Disposition -->|否| SkipIgnored["跳过 onIgnored"]
    OnIgnored --> SampleCheck{"是否包含 sampleStageBinding.mapOrder？"}
    SkipIgnored --> SampleCheck
    SampleCheck -->|是| Operator["executeOperatorCommand(bind-current-map-execution-to-series-map)"]
    SampleCheck -->|否| UseResult["保持已接受结果"]
    Operator --> MergeSnapshot["合并 command.snapshot 到 result"]
    UseResult --> PublishFinal["publish(最终 ProgramCommitResult)"]
    MergeSnapshot --> PublishFinal
    PublishFinal --> End(["返回 accepted 判断"])
```

图表来源
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [packages/core/src/runtime/continuity.ts:1-75](file://packages/core/src/runtime/continuity.ts#L1-L75)

#### ProgramCommitResult 字段语义
- `state`：经过 `reduceRuntime` 后的全新 `RuntimeState`；
- `transitions`：本轮新增的状态转换数组；
- `snapshot`：本次观察落库后的不可变快照视图，供投影与调试消费；
- `disposition.kind`：`accepted`、`ignored` 两种；
- `identity`：快照中包含的最新身份解析结果；
- `telemetryEligibleForMatch`：是否允许将本轮遥测投入 match 维度处理。

三种处置下的下游差异如下：

| 处置 | 触发条件 | 下游影响 |
|---|---|---|
| `accepted` | sequence 合法、time 单调、generation 正确，或在新代际后首次接受 | 触发系列事件队列、identity commitment、series progress 可能更新、snapshot 发布 |
| `ignored` | duplicate、out-of-order、non-monotonic-time、stale-generation、generation-ahead、map-not-established 等 | 不会改变 runtime 状态，但会调用 `onIgnored`；如果后续出现连续 ignored，需结合 staleness 检测 generation 切换 |
| 不接受观察但发生代际切换 | 超过 `staleAfterMs` | 先 `advanceProgramSourceGeneration` 并发布中间快照，再接受观测；这样保证 projection 侧看到稳定的代际边界 |

**章节来源**
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [packages/core/src/runtime/continuity.ts:1-75](file://packages/core/src/runtime/continuity.ts#L1-L75)

### 观察驱动的封装：记录、超时与诊断
`observation-driver.ts` 在提交前后记录标准化观察与 runtime 快照，并在异常时写入 session journal 与性能指标。它不改变业务逻辑，只保证每个 observation 都能被计时、录制与上报，避免内部抛出错误丢失观测元信息。

```mermaid
flowchart TD
    Entry(["dispatch(observation, sampleStageBinding?)"]) --> TimeStart["record processing start"]
    TimeStart --> RecordReceive["保存 latestInput"]
    RecordReceive --> TryCommit["try commitObservation(...)"]
    TryCommit --> RecordNormalized["recordNormalizedObservation"]
    RecordNormalized --> RecordRuntime["recordRuntime(getSnapshot())"]
    RecordRuntime --> NotifyDemo["notifyDemo()"]
    TryCommit --> CatchError{"捕获异常？"}
    CatchError -->|是| Journal["sessionJournal.record('observation_failure')"]
    Journal --> Perf["trigger 'observation_failure'"]
    Perf --> Rethrow["重新抛出 error"]
    CatchError -->|否| ObserveEnd["observe(sequence, elapsed)"]
    Rethrow --> ObserveEnd
    ObserveEnd --> Exit(["返回 accepted 判定"])
```

图表来源
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)

**章节来源**
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)

### 运行期 API 鉴权与安全假设
`product-runtime.ts` 定义了运行时能力抽象与服务端安全护栏。

| 端点 | 鉴权与前提 | 成功响应 | 失败分支 | 关键安全假设 |
|---|---|---|---|---|
| `POST /runtime/startup-confirmed` | 必须是 loopback 绑定主机，且提供有效的 `x-runtime-token`；比较长度并使用时序安全比较 | `{ status: "confirmed" }` | `403 { error: "runtime-control-denied" }` | 浏览器无法直接发起本地控制请求 |
| `POST /operator/runtime/stop` | 必须提供有效 `x-runtime-token`；若处于活跃 Demo 但未恢复，则返回 `409` | `202 { status: "stopping" }` | `403` 或 `409`；若 beforeStop 返回阻断消息则调用 shutdown.cancel | 能力令牌仅限本地进程持有；正式关闭流程先校验交易，再调用 `shutdown`、`beforeStop` |
| `GET /health` | 无需鉴权，属于可读健康探针 | `{ status, recorder, cstv, product? }` | 不适用 | product 字段仅在注册产品时才输出；健康状态综合 recorder、CSTV 与运行时降级函数 |

停止流程还依赖 `shutdown.ts` 的统一钩子，逐步关闭 OBS、CSTV、投影、录制器、广播回执与业务日志，并在收尾时调用 `writeRuntimeFlushReceipt` 写入持久化回执。

```mermaid
sequenceDiagram
    participant CLI as "本地监督进程"
    participant API as "ProductRuntime API"
    participant Policy as "hasRuntimeIdentity"
    participant Ops as "operations.shutdown / beforeStop"
    participant Service as "product.stop"
    participant Receipt as "writeRuntimeFlushReceipt"

    CLI->>API: POST /runtime/startup-confirmed
    API->>Policy: 校验 loopback 与 x-runtime-token
    Policy-->>API: true/false
    API-->>CLI: 403 或 confirmed

    CLI->>API: POST /operator/runtime/stop
    API->>Policy: 校验 token
    API->>Ops: readTrial()
    Ops-->>API: { active, localRestored? }
    alt localRestored=false
        API-->>CLI: 409 提示恢复配置
    else 可以继续
        API->>Ops: shutdown()
        API->>Ops: beforeStop()
        op can continue
        API-->>CLI: 202 stopping
        API->>Service: setImmediate(product.stop)
        Service->>Receipt: writeRuntimeFlushReceipt(product)
    end
```

图表来源
- [apps/companion/src/runtime/product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)
- [apps/companion/src/runtime/shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)

**章节来源**
- [apps/companion/src/runtime/product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)
- [apps/companion/src/runtime/shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)

### 连续性策略与重放会话的关系
`classifyProgramTelemetry` 依据 `currentGeneration`、`lastAccepted.sequence`、单调时间与 `staleAfterMs` 得出 `baseline`、`contiguous`、`gap-resync` 与 `stale-recovery` 四类接受理由。当上一次接受记录与当前遥测的时间差大于 `staleAfterMs`，即使序列仍在同一 generation 内，也会认定为陈旧恢复。

`ProgramRuntime.resetSession` 会：
- 新建 live session；
- 把 source generation 增加并初始化 objective timing；
- 清空 recent transitions、pending series events 等缓冲；
- transient=true 时禁止后续 checkpoint 持久化，使重放回放不会因为测试样本污染线上 checkpoint。

因此，`staleAfterMs` 过短会导致同一游戏进程中频繁换 generation，从而让 projection 侧看到较多“stale-recovery”与 map execution changed；而 `resetSession(true)` 适用于示例回放，确保旧地图阶段样本不会泄漏到新阶段。

**章节来源**
- [packages/core/src/runtime/continuity.ts:1-75](file://packages/core/src/runtime/continuity.ts#L1-L75)
- [apps/companion/src/runtime/program-runtime.ts:200-270](file://apps/companion/src/runtime/program-runtime.ts#L200-L270)
- [apps/companion/src/runtime/program-runtime.ts:720-785](file://apps/companion/src/runtime/program-runtime.ts#L720-L785)

## 依赖分析
- `ProgramRuntime` 依赖 `@mizar/core/runtime` 提供的初始状态、reducer、player stats、objective timing、类型与连续性策略。
- Identity 解析位于 `@mizar/core/identity`，把 MatchContext 与 observation 证据组合成 `IdentityResolution`。
- SeriesProgress 由 `@mizar/core/series-progress` 提供，包括创建、恢复、reconcile、checkpoint store 与事件队列。
- 观察提交与驱动只持有 ProgramRuntime 的部分接口，形成面向组合边界的 Pick 契约。
- 生产 API 通过 `fastify` 与本地回环策略、token 比较实现最小权限控制。
- 诊断快照由 `debug-state.ts` 基于 `ProgramRuntime.getSnapshot()` 构建。

```mermaid
graph LR
    CoreTypes["@mizar/core/runtime types"]
    CoreReducer["@mizar/core/runtime reducer"]
    CoreContinuity["@mizar/core/runtime continuity"]
    Identity["@mizar/core/identity"]
    SeriesProgress["@mizar/core/series-progress"]
    ProgramRuntime["ProgramRuntime"]
    ObservationCommit["observation-commit"]
    ObservationDriver["observation-driver"]
    ProductAPI["product-runtime"]
    Shutdown["shutdown"]
    Debug["debug-state"]

    ProgramRuntime --> CoreTypes
    ProgramRuntime --> CoreReducer
    ProgramRuntime --> CoreContinuity
    ProgramRuntime --> Identity
    ProgramRuntime --> SeriesProgress
    ObservationCommit --> ProgramRuntime
    ObservationDriver --> ObservationCommit
    ProductAPI --> Shutdown
    Debug --> ProgramRuntime
```

图表来源
- [packages/core/src/runtime/index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [packages/core/src/runtime/types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)
- [apps/companion/src/runtime/product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)
- [apps/companion/src/runtime/shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)
- [apps/companion/src/runtime/debug-state.ts:1-200](file://apps/companion/src/runtime/debug-state.ts#L1-L200)

**章节来源**
- [packages/core/src/runtime/index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [apps/companion/src/runtime/program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)

## 性能考虑
- **snapshot 不可变**：`getSnapshot` 返回新的只读视图，避免下游缓存持有可变 `state`。
- **同一事件循环发布**：观察驱动与提交器在同一 dispatch 流程中记录并回调，保证 `receiveMonotonicMs`、快照、转换事件在投影端保持一致。
- **避免重复计算 `recentTransitions`**：只在有转换时追加，并通过溢出裁剪控制长度，防止快照持续膨胀。
- **陈旧窗口调优**：生产策略默认 `staleAfterMs=20000`，过短会造成 generation 跳跃；过长则会拉长陈旧状态下的投影延迟。
- **replay transient 隔离**：`resetSession(true)` 阻止持久化 checkpoint，减少重放样本对在线状态的污染。
- **序列化成本**：观察驱动每次接受都会保存 normalized 观察与 runtime 快照，需要确保采样与存储配额符合部署环境磁盘预算。
- **Objective Clock 续租**：`objectiveClockLeaseMs` 用于数值型目标的插值延续，应保持在有效性范围内，否则会在连续性策略断言时报错。

[本节提供通用优化建议，不直接分析具体代码行]

## 故障排查

| 现象 | 可能原因 | 定位与修复建议 |
|---|---|---|
| 观察数据停止推进 | CSTV source 断开、GSI 中断、或连续 `ignored` 导致未推进代际 | 查看 `observation-driver` 的 `observation_failure`、`ProgramCommitResult.disposition.reason`；当单调时间长时间未超过 `staleAfterMs`，检查网络与 GSI 输出；超过后确认 `advanceProgramSourceGeneration` 是否被真正触发 |
| `identity.sourceGeneration` 不同步导致 sideMapping 为 unknown | `commitFacts` 尚未用当前 observation 更新 identity，或 MatchContext 未绑定 | 先确认 `bindContext` 与 `acceptObservation` 顺序；检查 `lastIdentityEvidence.sourceGeneration/receiveSequence` 是否覆盖最新 `programSource.generation/lastAccepted.sequence` |
| series-boundary 切换后 resetSession 造成遥测丢失 | 非 transient 重置会写 checkpoint，但部分场景下 mapName 还未稳定，或者 telemetry 还没恢复 | 使用 `resetSession(true)` 进行回放；确认 `deliveryRestoreAwaitingTelemetry` 在首次 accepted 后才清零 |
| `stale` 阈值过短导致频繁换 generation | 测试机或弱网络下 `receivedMonotonicMs` 抖动明显 | 增大 `staleAfterMs`，或在驱动侧采集延迟直方图；对比 `ProgramSourceFreshness` 结果 |
| `accepted=false` 却仍触发 operator command | `observation-commit` 在 ignored 分支之后仍会执行 sample binding 命令，因为命令执行依赖的是 snapshot，而非 `accepted` 语义 | 需要在上层判断是否应该为 replay/sample 阶段发送 bind 命令；或在命令前显式检查 `result.disposition.kind === 'accepted'` |

**章节来源**
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [apps/companion/src/runtime/observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)
- [apps/companion/src/runtime/program-runtime.ts:430-785](file://apps/companion/src/runtime/program-runtime.ts#L430-L785)
- [packages/core/src/runtime/continuity.ts:1-75](file://packages/core/src/runtime/continuity.ts#L1-L75)
- [packages/core/src/runtime/freshness.ts:1-55](file://packages/core/src/runtime/freshness.ts#L1-L55)

## 结论
`ProgramRuntime` 是 Companion 中唯一可直接修改 `RuntimeState` 的核心对象。它把不可变的 `@mizar/core` 运行时模型与 Companion 的可变上下文、identity、series progress 整合起来，并把每次观察提交的结果转换为不可变快照对外发布。`observation-commit` 保证了从陈旧检测到代际切换、到 ignored 分支与可选 operator 命令执行的单向流程；`product-runtime` 则在本地控制路径上实现了最小权限与生命周期边界。实际运行中，应将 `staleAfterMs`、重放与会话恢复、identity 推导和 series boundary 视为一组相互影响的参数，而不是孤立调优项。

[本节为总结性内容，不直接分析特定文件]