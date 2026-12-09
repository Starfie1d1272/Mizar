# 协议版本、快照接受与通用 Schema

<cite>
**本文档引用的文件**   
- [version.ts](file://packages/protocol/src/version.ts)
- [acceptance.ts](file://packages/protocol/src/acceptance.ts)
- [program-cue-acceptance.ts](file://packages/protocol/src/program-cue-acceptance.ts)
- [shared.ts](file://packages/protocol/src/shared.ts)
- [index.ts](file://packages/protocol/src/index.ts)
- [radar.ts](file://packages/protocol/src/radar.ts)
- [websocket-transport.ts](file://apps/companion/src/local-web/websocket-transport.ts)
- [transport-constants.ts](file://apps/companion/src/local-web/transport-constants.ts)
- [projection-coordinator.ts](file://apps/companion/src/projections/projection-coordinator.ts)
- [program-cue-coordinator.ts](file://apps/companion/src/projections/program-cue-coordinator.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与职责划分](#项目结构与职责划分)
3. [协议版本体系](#协议版本体系)
4. [通道分组与快照接受状态机](#通道分组与快照接受状态机)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [消费方集成模式](#消费方集成模式)
8. [性能与可靠性考量](#性能与可靠性考量)
9. [故障排查清单](#故障排查清单)
10. [结论](#结论)

## 引言

本节定义 `@mizar/protocol` 中与本地 Companion 通道相关的一组契约常量、快照结构、Schema 和接受器。它的作用是把“来自 OBS 本地通道的二进制/JSON 数据”逐步转换为类型安全、可去重、可排序、可在会话漂移时正确重置的内部投影输入。

文档覆盖四个主题：

1. **版本体系**：`LOCAL_PROTOCOL_VERSION`、各通道 `schemaVersion` 和通道列表常量的语义。
2. **快照接受状态机**：`createSnapshotAcceptance()`、`acceptSnapshot()` 的状态字段、判定顺序、reset 信号。
3. **程序 cue 专用一致性**：`cue-baseline`、`cursor-mismatch`、`cue-before-baseline` 与重复 ID 处理。
4. **公共 Schema 与消费方式**：`localSnapshotEnvelopeSchema`、投影 cursor 与各通道 Schema 的扩展约定，以及 apps/companion 如何消费这些导出。

本章节不假设读者熟悉 Zod、OBS Local WebSocket 或 CS2 观测者运行时的内部实现；所有核心概念都会从数据结构本身出发进行解释。

## 项目结构与职责划分

`@mizar/protocol` 是纯契约包，不包含网络连接逻辑。本次文档关注其中五个源文件及其在 apps/companion 中的两个直接使用者：

| 文件 | 职责 |
|---|---|
| [version.ts](file://packages/protocol/src/version.ts) | 协议号、通道版本号、通道类别、通道常量 |
| [shared.ts](file://packages/protocol/src/shared.ts) | 整数安全约束、投影 cursor、快照信封基础 |
| [acceptance.ts](file://packages/protocol/src/acceptance.ts) | 快照接受状态、`acceptSnapshot` 主流程、`createSnapshotAcceptance` 封装 |
| [program-cue-acceptance.ts](file://packages/protocol/src/program-cue-acceptance.ts) | `program-cue` 瞬时通道去重、baseline 状态机 |
| [index.ts](file://packages/protocol/src/index.ts) | 对外统一导出入口 |
| [radar.ts](file://packages/protocol/src/radar.ts) | radar 通道 Payload Schema 及对 `localSnapshotEnvelopeSchema` 的扩展示例 |

下游 apps/companion 中，[websocket-transport.ts](file://apps/companion/src/local-web/websocket-transport.ts) 使用本地子协议建立链路；[projection-coordinator.ts](file://apps/companion/src/projections/projection-coordinator.ts) 负责把投影结果推送给快照通道；[program-cue-coordinator.ts](file://apps/companion/src/projections/program-cue-coordinator.ts) 负责发送 `program-cue` baseline。

```mermaid
graph TB
    subgraph "Mizar 协议包"
        Version["version.ts<br/>通道与协议版本"]
        Shared["shared.ts<br/>Cursor 与信封 Schema"]
        Acceptance["acceptance.ts<br/>快照接受状态机"]
        CueAcceptance["program-cue-acceptance.ts<br/>cue 接受器"]
        RadarSchema["radar.ts<br/>radar Schema 扩展示例"]
        Index["index.ts<br/>对外导出"]
    end

    subgraph "Companion 应用层"
        Transport["websocket-transport.ts"]
        ProjectionCoord["projection-coordinator.ts"]
        CueCoord["program-cue-coordinator.ts"]
    end

    Version --> RadarSchema
    Shared --> RadarSchema
    Shared --> Acceptance
    Index --> Transport
    Index --> ProjectionCoord
    Index --> CueCoord
    Transport --> Acceptance
    CueCoord --> CueAcceptance
    ProjectionCoord --> Version
```

**图表来源** 
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)
- [index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)
- [websocket-transport.ts:570](file://apps/companion/src/local-web/websocket-transport.ts#L570)
- [projection-coordinator.ts:1-200](file://apps/companion/src/projections/projection-coordinator.ts#L1-L200)
- [program-cue-coordinator.ts:1-200](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L200)

**本节来源**
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)

## 协议版本体系

### 协议号与子协议名称

`LOCAL_PROTOCOL_VERSION` 取值为 `1`，表示当前本地通道的消息包装格式属于第一个兼容世代。任何读取本地消息的消费者在解码前都应校验该字段。

`LOCAL_PROTOCOL_SUBPROTOCOL` 取值为 `'mizar.local.v1'`，作为 WebSocket 升级阶段的 `subprotocol` 值，用于防止 Consumer 与 Companion 之间使用不兼容的本地通道协议。

| 常量 | 值 | 语义 |
|---|---:|---|
| `LOCAL_PROTOCOL_VERSION` | `1` | 本地消息信封协议代数，必须逐字节匹配才能继续解析 |
| `LOCAL_PROTOCOL_SUBPROTOCOL` | `mizar.local.v1` | 本地 WebSocket 子协议标识 |

`LOCAL_SNAPSHOT_VERSIONS` 把每个快照通道映射到其 `schemaVersion`，`LOCAL_CHANNEL_VERSIONS` 在此基础上追加 `program-cue`。通道列表则分为三类：

| 常量 | 值 | 含义 |
|---|---|---|
| `LOCAL_SNAPSHOT_CHANNELS` | `program`、`radar`、`operator`、`assist` | 可持久化、可回放、按 channelSeq 严格排序且需要跨重启保持状态的快照通道 |
| `LOCAL_TRANSIENT_CHANNELS` | `program-cue` | 瞬时增量通道，不需要完整回放历史；通过 baseline + cursor 恢复一致性 |
| `LOCAL_CHANNELS` | 两类合并 | 全部受支持的本地通道名联合类型 |

对应的 TypeScript 类型为 `LocalSnapshotChannel`、`LocalTransientChannel` 和 `LocalChannel`。

### 各通道 schemaVersion 的契约语义

| 常量 | 值 | 契约语义 |
|---|---:|---|
| `PROGRAM_SCHEMA_VERSION` | `10` | program 快照第 10 版。后续改动不得移除消费者已消费的字段；新增字段应可选或通过空值兼容旧版本 |
| `RADAR_SCHEMA_VERSION` | `2` | radar 快照第 2 版，包含玩家、雷包、投掷物的可读集合与覆盖率标记 |
| `OPERATOR_SCHEMA_VERSION` | `4` | operator 控制快照第 4 版 |
| `ASSIST_SCHEMA_VERSION` | `5` | observer assist 快照第 5 版 |
| `PROGRAM_CUE_SCHEMA_VERSION` | `1` | program-cue 瞬时增量消息的第 1 版；baseline 与 cue payload 结构同属一个通道 Schema |

`LOCAL_PROTOCOL_SUBPROPROTOCOL='mizar.local.v1'` 并不直接携带版本数字；它是握手级标签，而具体字段的演进则由各通道的 `schemaVersion` 表达。这种分层让“连接建立”与“消息结构”解耦：协议握手失败可立即中止，而 `schemaVersion` 失败则允许通道层面给出明确拒绝原因。

### 为什么按 channel→schemaVersion 升级需要向后兼容 payload，而不是破坏 channelSeq 序列

`channelSeq` 是接收端判断“是否跳过重复/乱序消息”的排序键。如果一次发布更新同时改变通道行为并删除字段，接收端无法区分“我收到了旧版本但序列合法的新数据”与“我收到了损坏数据”。因此设计原则是：

1. **payload 必须向后兼容**。新增字段可忽略；删除字段会触发 zod 校验失败，从而进入 `schema-invalid` 分支。
2. **channelSeq 必须单调递增**。它是一个序列锚点，不能被重新编号、重置为较小值或复用。
3. **runtimeSeq 用于检测回归，不是去重键**。同一 `runtimeSeq` 可能出现两次，此时应丢弃而非报错。
4. **producerInstanceId、liveSessionId、mapEpoch 变化由 reset 信号驱动上层重建上下文**，而不是靠替换序列空间来掩盖错误。

这样，即使上游 Producer 先部署新版并发布更高 `schemaVersion` 的消息，尚未更新的 Consumer 也可以以确定性的拒绝理由停止推进，而不会因序列错位造成误判。

**本节来源**
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)

## 通道分组与快照接受状态机

### 三类通道的设计意图

`LOCAL_SNAPSHOT_CHANNELS` 适合进入持久化投影模型：它们的最新 snapshot 可以被序列化、回放、断线恢复后继续从 lastAcceptedChannelSeq 接上。`LOCAL_TRANSIENT_CHANNELS` 只承载轻量、可丢弃的增量信息；即使丢失部分消息，仍可通过下一条 `cue-baseline` 恢复状态。

`LOCAL_CHANNELS` 提供闭合集供路由表遍历、诊断日志分类和安全白名单使用。

### SnapshotAcceptanceState 字段含义

`createSnapshotAcceptanceState()` 返回初始状态：

| 字段 | 初始值 | 含义 |
|---|---:|---|
| `channel` | `null` | 当前接受通道；首次调用时为未知 |
| `producerInstanceId` | `null` | 当前可信 producer 实例；未认证前不参与比较 |
| `lastAcceptedChannelSeq` | `null` | 最近被接受消息的 channelSeq；`null` 表示尚无成功记录 |
| `lastAcceptedRuntimeSeq` | `null` | 最近被接受的 runtimeSeq，仅用于检测回退 |
| `lastCursor` | `null` | 上次有效消息的 cursor，用于计算 liveSession/map/source 是否发生变更 |

当第一次成功接受消息后，`channel`、`producerInstanceId`、`lastAcceptedChannelSeq`、`lastAcceptedRuntimeSeq` 都会被填充。

### SnapshotEnvelopeLike 与 SnapshotCursorLike 字段约束

| 外层字段 | 类型 | 约束 |
|---|---|---|
| `type` | `'snapshot'` | 固定信封类型 |
| `protocolVersion` | `number` | 实际由各通道 Schema 用 `z.literal(LOCAL_PROTOCOL_VERSION)` 约束 |
| `channel` | `LocalSnapshotChannel` | 必须是快照通道之一 |
| `schemaVersion` | `number` | 正整数；具体值由各通道 Schema 锁定 |
| `channelSeq` | `number` | 必须为正整数 |
| `cursor` | `SnapshotCursorLike` | 描述生产者会话、运行时序列和地图时代 |
| `payload` | `unknown` | 基础信封不约束内容，交由各通道 Schema 补充 |

cursor 字段约束如下：

| cursor 字段 | 类型约束 | 用途 |
|---|---|---|
| `producerInstanceId` | 非空字符串 | 标识稳定消息生产进程；变更需 reject |
| `liveSessionId` | 可空字符串 | 标识当前直播 session；变化生成 `liveSessionChanged` reset |
| `runtimeSeq` | 非负安全整数 | 检测时序回归 |
| `programSourceGeneration` | 非负安全整数 | 节目源码代次；变化生成 `programSourceGenerationChanged` |
| `programReceiveSequence` | 可空非负安全整数 | 上游接收队列位置，可用于诊断 |
| `mapEpoch` | 非负安全整数 | 地图时代；变化生成 `mapEpochChanged` |

`localSnapshotEnvelopeSchema` 不要求 `channel` 或 `schemaVersion` 固定为某个具体字面量；它只是所有快照信封的共同基座。像 [radar.ts](file://packages/protocol/src/radar.ts#L80-L98) 那样用 `.extend()` 把 `channel` 写死为 `'radar'`、`schemaVersion` 写死为 `RADAR_SCHEMA_VERSION`，才是合法的通道扩展方式。

### acceptSnapshot 校验流程

```mermaid
flowchart TD
    Start(["接收 input"]) --> Parse["使用 schema.parse 解析"]
    Parse --> ParseOk{"校验成功?"}
    ParseOk -->|否| RejectInvalid["返回 rejected<br/>reason: schema-invalid"]
    ParseOk -->|是| CheckChannel{"已有 channel 且与新通道不同?"}
    CheckChannel -->|是| RejectChannel["返回 rejected<br/>reason: channel-changed"]
    CheckChannel -->|否| CheckProducer{"已有 producerInstanceId<br/>且与新 producer 不同?"}
    CheckProducer -->|是| RejectProducer["返回 rejected<br/>reason: producer-changed"]
    CheckProducer -->|否| SeqCheck{"channelSeq 小于等于<br/>lastAcceptedChannelSeq?"}
    SeqCheck -->|是| IgnoreOOO["返回 ignored<br/>reason: duplicate-or-out-of-order"]
    SeqCheck -->|否| RuntimeCheck{"runtimeSeq 小于<br/>lastAcceptedRuntimeSeq?"}
    RuntimeCheck -->|是| RejectRegression["返回 rejected<br/>reason: runtime-seq-regression"]
    RuntimeCheck -->|否| ComputeReset["计算三个 reset 标志"]
    ComputeReset --> UpdateState["写入 channel、producer、<br/>channelSeq、runtimeSeq、cursor"]
    UpdateState --> Accepted(["返回 accepted"])
```

**图表来源** 
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)

判定顺序非常关键，原因如下：

1. **`schema-invalid` 最先检查**。无法解析时不应做任何序列决策，避免对脏数据产生副作用。
2. **`channel-changed` 紧随其后**。同一接受器实例只能服务一个快照通道；切换通道必须由调用方创建新实例。
3. **`producer-changed` 排在其后**。producer 是信任边界，不能静默降级为 ignore。
4. **`duplicate-or-out-of-order` 使用 `<=`**。这确保去重与乱序归入同一忽略分支。
5. **`runtime-seq-regression` 使用 `<`**。只有真正回退才 reject。
6. **最后才计算 reset 并返回 accepted**。

#### 为什么 lastAcceptedChannelSeq 严格单调，而 lastAcceptedRuntimeSeq 只做回归检测

- `channelSeq` 是单条通道上的发布序号。收到相同 `channelSeq` 可能是重试；收到更小的 `channelSeq` 通常是缓存回放。两者都不应向前推进投影状态，所以采用 `channelSeq <= lastAcceptedChannelSeq` 统一忽略。
- `runtimeSeq` 反映运行时事件进展。它可能被网络或缓冲层重复投递，也可能来自另一条具有较大 `channelSeq` 的回放分支。因此 `runtimeSeq < lastAcceptedRuntimeSeq` 只表示“看到之前已经见过的更小进展”，应拒绝以避免反向推投影；但它不意味着整条消息要当作正常重复消息处理。这条路径始终走 rejected，而不是 ignored。

#### reset 信号何时真正有效

只有当 `previous.lastCursor !== null` 时才比较 cursor 字段。这意味着首次接受不会产生 reset 信号——这是有意设计，避免启动期的噪声。reset 信号的含义是：

| 信号 | 触发条件 |
|---|---|
| `liveSessionChanged` | 上一个 cursor 与本次 cursor 的 `liveSessionId` 不一致 |
| `programSourceGenerationChanged` | `programSourceGeneration` 发生变化 |
| `mapEpochChanged` | `mapEpoch` 发生变化 |

这三个信号只反映“与上一条有效消息相比”的变化，不反映状态是否为初态。

### createSnapshotAcceptance 封装的使用要点

`createSnapshotAcceptance(schema)` 返回三个能力：

| 方法 | 行为 |
|---|---|
| `accept(input)` | 执行完整接受流程；仅在 accepted 分支更新内部状态 |
| `getState()` | 暴露当前 `SnapshotAcceptanceState`，便于诊断 |
| `reset()` | 恢复为 `createSnapshotAcceptanceState()` 的空态，包括清空 sequence、cursor 和 producer 身份 |

注意 `reset()` 会销毁序列号。调用方必须在适当时机（例如订阅新的 live session、切换 producer、切换 map epoch）主动调用。忽略该步骤会导致旧的 `lastAcceptedChannelSeq` 一直阻止后续合法消息接受。

**本节来源**
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

## 详细组件分析

### 通用整数与光标 Schema

`nonNegativeSafeIntegerSchema` 要求值是整数、非负且处于 `Number.isSafeInteger` 范围内。`positiveSafeIntegerSchema` 在正数基础上附加同样的安全整数限制。这两个 Schema 保证 `runtimeSeq`、`programSourceGeneration`、`mapEpoch`、`programReceiveSequence`、`channelSeq` 等编号不会出现浮点精度问题。

`projectionCursorSchema` 是跨多个通道复用的 cursor 定义，包含：

| 字段 | 约束 |
|---|---|
| `producerInstanceId` | 最小长度为 1 的字符串 |
| `liveSessionId` | 可空的非空字符串 |
| `runtimeSeq` | 非负安全整数 |
| `programSourceGeneration` | 非负安全整数 |
| `programReceiveSequence` | 可空非负安全整数 |
| `mapEpoch` | 非负安全整数 |

`localSnapshotEnvelopeSchema` 声明 `payload` 为 `z.unknown()`。这是刻意留空：基础信封只描述元数据，具体内容类型由各通道通过 `.extend()` 决定。若直接把 `payload` 定义为某个具体对象，就无法在共享 Schema 处支持 program、radar、operator、assist 四类不同的负载。

对应 TypeScript 类型为：

| 类型 | 说明 |
|---|---|
| `ProjectionCursor` | `projectionCursorSchema` 推断出的 cursor 类型 |
| `LocalSnapshot<TPayload, TSchemaVersion>` | 带泛型 payload 和字面量 schemaVersion 的强类型快照 |
| `LocalSnapshotV1<TPayload>` | `TSchemaVersion` 固定为 `1` 的版本 |

虽然当前各通道 Schema 各自指定了具体 `schemaVersion`，但保留泛型便于未来需要“多版本投影函数”时使用。

```mermaid
classDiagram
    class LocalSnapshotEnvelope {
        +string type
        +number protocolVersion
        +string channel
        +number schemaVersion
        +number channelSeq
        +SnapshotCursor cursor
        +unknown payload
    }

    class ProjectionCursor {
        +string producerInstanceId
        +string liveSessionId
        +number runtimeSeq
        +number programSourceGeneration
        +number programReceiveSequence
        +number mapEpoch
    }

    class RadarPayload {
        +string telemetryFreshness
        +string identityState
        +string mapName
        +string observedPlayerSourceId
        +Coverage coverage
        +Player[] players
        +Bomb bomb
        +Grenade[] grenades
    }

    LocalSnapshotEnvelope --> ProjectionCursor : "包含"
    RadarPayload --> ProjectionCursor : "由 producer 设置"
```

**图表来源** 
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

**本节来源**
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [index.ts:40-56](file://packages/protocol/src/index.ts#L40-L56)

### program-cue 专用一致性

`program-cue` 是瞬时通道，不接受完整的回放历史，而是要求发送方先发一条 `cue-baseline`，之后每条 cue 必须携带与 baseline 一致的 lane cursor。

#### 核心常量

`PROGRAM_CUE_DEDUPE_MAX` 为 `128`，表示 recentCueIds 最多保留最近 128 个 cue id。这是一个滑动窗口式去重缓冲区，用来避免同一轮内重复 cue 污染下游 UI。

#### ProgramCueAcceptanceState 字段

| 字段 | 初始值 | 含义 |
|---|---:|---|
| `baseline` | `null` | 最近接受的 `cue-baseline` 消息 |
| `producerInstanceId` | `null` | baseline 携带的生产者实例 |
| `lastAcceptedChannelSeq` | `null` | 最近接受的 baseline 或 cue 的 `channelSeq` |
| `lastCursor` | `null` | baseline 或 cue 的 cursor |
| `recentCueIds` | `[]` | 最多保留 128 个近期 cue id |

#### sameCursor 比较规则

`sameCursor(left, right)` 只比较四个字段：

- `producerInstanceId`
- `liveSessionId`
- `mapEpoch`
- `cstvProgramGeneration`

注意：**它不包含 `programSourceGeneration`**。这与常规快照接受器的 `programSourceGenerationChanged` 信号不同，因为 cue 的一致性是以 CSTV 节目代次为准，而不以观察者节目源码代次为准。这是容易混淆的关键点。

#### acceptProgramCue 判定流程

```mermaid
flowchart TD
    Start(["接收输入"]) --> Parse["使用 programCueEnvelopeSchema 解析"]
    Parse --> Ok{"校验成功?"}
    Ok -->|否| Invalid["rejected: schema-invalid"]
    Ok -->|是| Producer{"已有 producerInstanceId<br/>且不匹配?"}
    Producer -->|是| ProducerReject["rejected: producer-changed"]
    Producer -->|否| Seq{"channelSeq 小于等于<br/>lastAcceptedChannelSeq?"}
    Seq -->|是| OOI["ignored: duplicate-or-out-of-order"]
    Seq -->|否| Type{"message.type 是 cue-baseline?"}
    Type -->|是| Baseline["接受 baseline<br/>recentCueIds 重置为空数组<br/>reset = true"]
    Type -->|否| HasBaseline{"已有 baseline 与 lastCursor?"}
    HasBaseline -->|否| BeforeBaseline["ignored: cue-before-baseline"]
    HasBaseline -->|是| CursorOk{"sameCursor(lastCursor, message.cursor)?"}
    CursorOk -->|否| Mismatch["rejected: cursor-mismatch"]
    CursorOk -->|是| IsDuplicate{"cue.id 是否在 recentCueIds?"}
    IsDuplicate -->|是| Dup["ignored: duplicate-cue-id"]
    IsDuplicate -->|否| AcceptCue["接受 cue<br/>append id 并裁剪至 PROGRAM_CUE_DEDUPE_MAX"]
```

**图表来源** 
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)

#### cue-baseline 后的状态恢复

当接受到 `cue-baseline` 时：

1. `baseline` 被赋值。
2. `producerInstanceId` 更新为 baseline 中的 producer。
3. `lastAcceptedChannelSeq` 更新为该 baseline 的 `channelSeq`。
4. `lastCursor` 更新为 baseline cursor。
5. `recentCueIds` 被清空为 `[]`。
6. 返回值中的 `reset` 为 `true`。

上层应在检测到 `reset === true` 时重建与 cue 相关的视图：清除暂存 cue、提示显示基准状态、取消基于陈旧 cue 的动画过渡等。

#### cue-before-baseline 与 cursor-mismatch 的差异

| 情形 | 返回结果 | 原因 |
|---|---|---|
| 未收到 baseline 就收到 cue | `ignored: cue-before-baseline` | 没有可信坐标系，无法判定该 cue 属于哪一轮 |
| baseline 存在但 `sameCursor` 不匹配 | `rejected: cursor-mismatch` | 说明 cue 所属的 producer/live-session/map/cstvProgram 与基准不一致，属于不可信数据 |

前者是“顺序问题”，可以静默等待下一轮 baseline；后者是“上下文不一致”，应当拒绝并上报诊断。

#### createProgramCueAcceptance 的状态更新约定

与普通快照不同，`createProgramCueAcceptance` 在 `accepted` 或 `ignored` 两种情况下都更新内部状态。这是因为即使是 `duplicate-cue-id`、`duplicate-or-out-of-order`，也应推进 `lastAcceptedChannelSeq` 和 `recentCueIds`，否则长期重放或重复投递会导致去重窗口永久失效。

**本节来源**
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)

### 各通道 schema 与协议版本的联动

`radar.ts` 展示了正确的扩展模式：对 `localSnapshotEnvelopeSchema` 使用 `.extend()`，将 `channel` 写死为 `'radar'`，将 `schemaVersion` 写死为 `RADAR_SCHEMA_VERSION`，并把 `cursor` 重新声明为 `projectionCursorSchema`，最后把 `payload` 限定为 `radarPayloadSchema`。

其他通道应遵循相同模式：

| 通道 | 扩展方式 | 固定 channel | 固定 schemaVersion |
|---|---|---|---|
| program | extend 信封 | `program` | `PROGRAM_SCHEMA_VERSION` |
| radar | extend 信封 | `radar` | `RADAR_SCHEMA_VERSION` |
| operator | extend 信封 | `operator` | `OPERATOR_SCHEMA_VERSION` |
| assist | extend 信封 | `assist` | `ASSIST_SCHEMA_VERSION` |
| program-cue | 独立 envelope Schema | `program-cue` | `PROGRAM_CUE_SCHEMA_VERSION` |

这样做的好处是：所有通道仍然满足 `SnapshotEnvelopeLike`，因此可以与 `acceptSnapshot` 共用同一接受函数；但每个通道的 payload 又是强类型的。

**本节来源**
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)

## 依赖关系分析

```mermaid
graph LR
    A["@mizar/protocol/version"] --> B["@mizar/protocol/shared"]
    B --> C["@mizar/protocol/acceptance"]
    B --> D["各通道 Schema"]
    E["@mizar/protocol/program-cue"] --> F["@mizar/protocol/program-cue-acceptance"]
    G["apps/companion/websocket-transport"] --> A
    H["apps/companion/projection-coordinator"] --> A
    I["apps/companion/program-cue-coordinator"] --> A
    G --> C
    H --> D
    I --> F
```

**图表来源** 
- [index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)
- [websocket-transport.ts:570](file://apps/companion/src/local-web/websocket-transport.ts#L570)
- [transport-constants.ts:1-3](file://apps/companion/src/local-web/transport-constants.ts#L1-L3)
- [projection-coordinator.ts:1-200](file://apps/companion/src/projections/projection-coordinator.ts#L1-L200)
- [program-cue-coordinator.ts:1-200](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L200)

主要依赖方向如下：

- version.ts 不依赖任何其他模块，是最底层的常量根。
- shared.ts 依赖 version.ts，使 `localSnapshotEnvelopeSchema.protocolVersion` 能校验 `LOCAL_PROTOCOL_VERSION`。
- acceptance.ts 依赖 version.ts 提供的 `LocalSnapshotChannel` 类型，但不直接读取版本号。
- program-cue-acceptance.ts 依赖 `program-cue.js` 中的 envelope schema 与 cursor 类型。
- index.ts 统一再导出 version、acceptance、shared 和 program-cue-acceptance 的符号，供外部直接使用。
- apps/companion 的三个模块分别从 index 或直接导入 source path。

值得注意的是，目前 apps/companion 中未发现直接导入 `acceptLocalSnapshot`、`createSnapshotAcceptance` 或 `LOCAL_SNAPSHOT_CHANNELS` 的文件引用。当前 observable 数据主要通过 `projection-coordinator.ts` 内部的 `defaultPublishers` 推送到 local channel publisher；cue 数据由 `program-cue-coordinator.ts` 通过 `createProgramCuePublisher` 推送到 `program-cue` 通道。因此本节重点在于“接口应该如何被消费”，并以现有 coordinator 模式为依据说明正确用法。

**本节来源**
- [index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)
- [websocket-transport.ts:570](file://apps/companion/src/local-web/websocket-transport.ts#L570)
- [transport-constants.ts:1-3](file://apps/companion/src/local-web/transport-constants.ts#L1-L3)

## 消费方集成模式

### 观察快照应按 LOCAL_SNAPSHOT_CHANNELS 路由到独立 acceptor

一个 `SnapshotAcceptance` 实例只能服务一个通道。路由规则应为：

1. 若 `input.channel` 不在 `LOCAL_SNAPSHOT_CHANNELS` 中，直接丢弃或记录诊断，不应交给快照接受器。
2. 对每个通道创建一个独立的 `createSnapshotAcceptance(channelSchema)` 实例。
3. 对每个实例单独维护其 `SnapshotAcceptanceState`。
4. 不要跨通道复用实例，否则会命中 `channel-changed`。

### transient channel 走 program-cue 接受器

对于 `program-cue`，必须使用 `createProgramCueAcceptance()`。普通 `acceptSnapshot` 无法处理 `cue-baseline` 与 cue 的去重，也无法处理 `cue-before-baseline`、`cursor-mismatch` 和 `duplicate-cue-id` 等分支。

### 复用单个 createSnapshotAcceptance(schema) 实例的正确模式

建议的生命周期如下：

1. 启动阶段为每个快照通道创建一个 acceptor。
2. 建立本地 WebSocket 连接并使用 `LOCAL_PROTOCOL_SUBPROTOCOL`。
3. 每次收到 envelope 后，先根据 `channel` 选择 acceptor。
4. 调用 `accept`，只在 `kind === 'accepted'` 时写入投影状态机。
5. 定期调用 `getState()` 输出诊断，包括 `lastAcceptedChannelSeq`、`lastAcceptedRuntimeSeq` 和 `lastCursor.liveSessionId`。
6. 接收到 reset 信号后，仅做视图级清理；不要认为 `lastAcceptedChannelSeq` 已被自动重置。

### reset 后的状态恢复动作示例

以下动作应与 reset 信号结合执行：

- 收到 `liveSessionChanged`：关闭当前 live session 的临时数据，刷新观众身份绑定，并等待下一个 baseline 或新 channel 输入。
- 收到 `programSourceGenerationChanged`：重建与节目源码代次关联的缓存；cue 接受器不依赖此字段，但快照接受器应感知它。
- 收到 `mapEpochChanged`：清空地图级历史，并按新 `mapEpoch` 重新初始化地图维度、阵营信息和投影索引。
- 调用 `reset()`：清空 channel、producer、sequence、cursor；后续第一条成功消息会重新确立通道与 producer 身份，不再触发首次 reset 信号。

注意：`acceptSnapshot` 不接受参数化的 `previous` state，因此“自定义恢复”只能通过 `reset()` 回到空状态，再让下一次接受重新建立状态。

**本节来源**
- [acceptance.ts:86-175](file://packages/protocol/src/acceptance.ts#L86-L175)
- [program-cue-acceptance.ts:96-162](file://packages/protocol/src/program-cue-acceptance.ts#L96-L162)
- [websocket-transport.ts:570](file://apps/companion/src/local-web/websocket-transport.ts#L570)
- [transport-constants.ts:1-3](file://apps/companion/src/local-web/transport-constants.ts#L1-L3)
- [program-cue-coordinator.ts:115-175](file://apps/companion/src/projections/program-cue-coordinator.ts#L115-L175)

## 性能与可靠性考量

| 关注点 | 影响 | 建议 |
|---|---|---|
| `channelSeq <= lastAcceptedChannelSeq` 的比较 | O(1) | 适合高频实时消息；不要在热路径中复制整个 cursor |
| `recentCueIds` 数组 | append 后 slice(-128)，最大长度有限 | 默认开销低；应避免在每帧外频繁重建 acceptor |
| cursor 变化比较 | 常数项布尔比较 | 仅在 accepted 分支后计算，避免 reject 分支浪费 |
| schema parse | Zod 校验成本随 payload 大小增长 | 大 payload 应先做最小头检再交给完整 schema |
| reset 次数过多 | 投影可能反复重建 | 应减少 live session、producer 和 map epoch 的不必要漂移 |
| runtimeSeq 回落 | 会直接 reject | 应优先排查上游网络重传、缓存回放或时间回溯 |

`PROGRAM_CUE_DEDUPE_MAX=128` 提供了内存上限，因此 cue 去重不会因为长时间重放导致无界增长。`localSnapshotEnvelopeSchema.payload` 为 `unknown` 意味着 JSON 反序列化成本完全取决于 payload，而非 envelope 元数据。

**本节来源**
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)

## 故障排查清单

| 现象 | 可能原因 | 排查方向 |
|---|---|---|
| 通道切换后持续报错 `channel-changed` | 用同一个 acceptor 处理了多个 channel | 为每个 `LOCAL_SNAPSHOT_CHANNELS` 条目创建独立 acceptor |
| 新 producer 上线后一直报 `producer-changed` | producerInstanceId 变化属于预期；但若同 producer 重复出现变化，需检查进程回收 | 比较 `state.producerInstanceId` 与最近消息 cursor |
| 合法消息被忽略并报告 `duplicate-or-out-of-order` | `channelSeq` 未严格递增，或消费者比生产者慢 | 检查 publish 端的 `channelSeq` 自增是否被覆盖或中断 |
| 回放后突然 `runtime-seq-regression` | runtimeSeq 确实发生回退 | 确认是否误用了旧缓存或旧 map epoch 数据 |
| schema 升级后大量 `schema-invalid` | payload 字段被删除或不兼容 | 应保持 payload 向后兼容，并在日志中标记 `schemaVersion` |
| cue 一直报 `cue-before-baseline` | 未先接收 `cue-baseline` | 检查 baseline 是否被网络层丢弃或 consumer 未转发 |
| cue 报 `cursor-mismatch` | live session、map epoch 或 cstvProgramGeneration 漂移 | 对比 baseline cursor 与 current message cursor 的四个字段 |
| 历史数据在新 schema 下不兼容 | 旧数据的字段在新 schema 中缺失 | 在 upgrade 脚本中按 `schemaVersion` 做迁移，而不是替换 `channelSeq` |
| live session 漂移导致频繁 reset | 直播 session 切换、地图切换或 producer 进程轮换 | 区分预期 drift 与异常抖动；必要时对 mapEpoch 变化加入冷却窗口 |
| reset() 后仍在拒绝旧消息 | reset 未调用或调用后仍传入旧 state | 确认 reset 后被调度的消息使用 new instance 或新输入 |
| `programSourceGenerationChanged` 未在 cue 接受器生效 | cue 使用 `sameCursor`，不比较 `programSourceGeneration` | cue 一致性应以 `cstvProgramGeneration` 为准 |

### 历史数据兼容性策略建议

若 `schemaVersion` 从 N 升级到 N+1：

1. 先在 Consumer 侧增加对新字段的安全默认值。
2. 在批处理模式中按 `schemaVersion` 分支迁移。
3. 保留旧版本 Schema 至少直到离线回放完成。
4. 不要把迁移逻辑混入实时 `acceptSnapshot`，以免热路径复杂度上升。
5. 不要通过修改 `channelSeq` 绕过兼容性问题。

**本节来源**
- [acceptance.ts:86-175](file://packages/protocol/src/acceptance.ts#L86-L175)
- [program-cue-acceptance.ts:96-162](file://packages/protocol/src/program-cue-acceptance.ts#L96-L162)
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)

## 结论

`@mizar/protocol` 在本节中通过三个层次构建了本地通道的稳定性边界：

1. **version.ts** 声明 `LOCAL_PROTOCOL_VERSION=1`、子协议名和各通道 `schemaVersion`，并划分快照通道与瞬时通道。
2. **acceptance.ts** 提供以 `channelSeq` 为主键的严格单调去重、以 `runtimeSeq` 为主的回归检测，以及以 cursor 字段差异驱动的三态 reset 信号。
3. **program-cue-acceptance.ts** 用 baseline、`sameCursor` 四字段比较和 `PROGRAM_CUE_DEDUPE_MAX` 共同保证瞬时增量的一致性与去重。

实现时最关键的是：不要把 channel、producer、runtimeSeq、cursor 的职责混为一谈；不要让 `channelSeq` 承担 payload 兼容责任；不要用 reset 替代明确的上下文化变更管理。只要遵守这些边界，observers、web client 和 replay 工具都可以对本地数据流做出确定性处理。

**本节来源**
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)