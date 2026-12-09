# @mizar/protocol 协议与快照校验

<cite>
**本文档引用的文件**
- [packages/protocol/src/index.ts](file://packages/protocol/src/index.ts)
- [packages/protocol/src/version.ts](file://packages/protocol/src/version.ts)
- [packages/protocol/src/acceptance.ts](file://packages/protocol/src/acceptance.ts)
- [packages/protocol/src/program-cue.ts](file://packages/protocol/src/program-cue.ts)
- [packages/protocol/src/program-cue-acceptance.ts](file://packages/protocol/src/program-cue-acceptance.ts)
- [packages/protocol/src/shared.ts](file://packages/protocol/src/shared.ts)
- [packages/protocol/src/statistics.ts](file://packages/protocol/src/statistics.ts)
- [packages/protocol/src/diagnostics.ts](file://packages/protocol/src/diagnostics.ts)
- [packages/protocol/src/broadcast-stats-presentation.ts](file://packages/protocol/src/broadcast-stats-presentation.ts)
- [docs/reference/protocol.md](file://docs/reference/protocol.md)
- [apps/companion/src/projections/projection-coordinator.ts](file://apps/companion/src/projections/projection-coordinator.ts)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构与导出边界](#项目结构与导出边界)
3. [版本常量与通道模型](#版本常量与通道模型)
4. [快照接受核心：Snapshot Acceptance](#快照接受核心snapshot-acceptance)
5. [程序 Cue Schema](#程序-cue-schema)
6. [统计数据、播放列表展示与诊断契约](#统计数据播放列表展示与诊断契约)
7. [共享验证原语与本地包络](#共享验证原语与本地包络)
8. [Companion 消费方的上下游关系](#companion-消费方的上下游关系)
9. [维护指南](#维护指南)
10. [常见问题排查](#常见问题排查)
11. [结论](#结论)

## 介绍

`@mizar/protocol` 是 Companion 与下游投影、站点以及桌面或网页观察者之间的契约层。它负责声明本地实时通道的类型结构、协议版本、消息模式，并通过 Zod schema 对进入系统的快照和提示进行严格校验。

该包不实现数据生产或网络传输；生产者把对象序列化为符合 schema 的结构，消费者通过 `createSnapshotAcceptance()` 或 `createProgramCueAcceptance()` 创建接受器实例。接受器的职责是回答“这条数据是否可信”，并返回新的稳定状态及可选的恢复信号。

文档目标包括：

- 说明每个通道及其版本常量的语义；
- 完整描述快照接受的初始状态、逐条校验流程、丢弃与拒绝差异；
- 解释程序 Cue 的基线、游标与去重机制；
- 梳理统计指标、播放列表展示及诊断导出的字段约束；
- 结合 Companion 中投影协调器和本地通道发布端，给出可复用的维护实践。

[本节为概念性概述，不直接分析具体源文件]

## 项目结构与导出边界

`@mizar/protocol` 的公开 API 集中由入口文件聚合导出。所有具体模块都被包装成具名导入项，避免暴露内部未稳定类型；类型定义也通过 `export type { ... }` 单独管理，便于下游按需订阅接口而非整体引入。

| 模块 | 主要导出用途 |
|---|---|
| `version.ts` | 通道、协议和同意修订常量 |
| `acceptance.ts` | `SnapshotAcceptance` 工厂、`acceptSnapshot()` 流水线 |
| `program-cue.ts` | Cue 基线、消息和光标 schema |
| `program-cue-acceptance.ts` | 瞬态 Cue 通道接受器与去重上限 |
| `shared.ts` | 安全整数、投影游标和本地包络 schema |
| `statistics.ts` | 指标数字与选手统计 |
| `broadcast-stats-presentation.ts` | 已选择展示结构 |
| `diagnostics.ts` | 诊断事件、水印及覆盖范围检查器 |

```mermaid
graph TB
  Index["索引导出<br/>packages/protocol/src/index.ts"]
  Version["版本与通道<br/>version.ts"]
  Acceptance["快照接受<br/>acceptance.ts"]
  ProgramCue["程序 Cue schema<br/>program-cue.ts"]
  CueAcceptance["Cue 接受器<br/>program-cue-acceptance.ts"]
  Shared["共享 schema<br/>shared.ts"]
  Statistics["统计数据<br/>statistics.ts"]
  Presentation["播放列表展示<br/>broadcast-stats-presentation.ts"]
  Diagnostics["诊断契约<br/>diagnostics.ts"]

  Index --> Version
  Index --> Acceptance
  Index --> ProgramCue
  Index --> CueAcceptance
  Index --> Shared
  Index --> Statistics
  Index --> Presentation
  Index --> Diagnostics

  ProgramCue --> Shared
  ProgramCue --> Version
  CueAcceptance --> ProgramCue
  Acceptance --> Version
```

**图示来源**
- [packages/protocol/src/index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [packages/protocol/src/acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)
- [packages/protocol/src/program-cue.ts:1-114](file://packages/protocol/src/program-cue.ts#L1-L114)
- [packages/protocol/src/program-cue-acceptance.ts:1-162](file://apps/companion/src/projections/projection-coordinator.ts#L1-L162)

**章节来源**
- [packages/protocol/src/index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)

## 版本常量与通道模型

### 协议与业务版本号

| 常量 | 当前值 | 含义 | 升级时注意事项 |
|---|---:|---|---|
| `LOCAL_PROTOCOL_VERSION` | `1` | 本地子协议基础版本。它与 `localSnapshotEnvelopeSchema.protocolVersion` 绑定。 | 若改变公共包络的底层协议版本，需同时评估旧客户端兼容性和路由发现行为。 |
| `PROGRAM_SCHEMA_VERSION` | `10` | `program` 通道 snapshot payload 的版本。 | payload 结构变化应只升此字段；不应影响 `program-cue`。 |
| `PROGRAM_CUE_SCHEMA_VERSION` | `1` | `program-cue` 通道基线和消息的 schema 版本。 | Cue 校验增加字段时需调整输入类型与 base 扩展。 |
| `RADAR_SCHEMA_VERSION` | `2` | `radar` 通道帧版本。 | 新帧结构应继续向上递增。 |
| `OPERATOR_SCHEMA_VERSION` | `4` | `operator` 私有制作快照版本。 | 内部状态演进仍需保持接收侧容错。 |
| `ASSIST_SCHEMA_VERSION` | `5` | `assist` 辅助游标和提示版本。 | 注意与 `mapObserverAssistProjection` 的映射保持一致。 |
| `DIAGNOSTIC_CONSENT_REVISION` | `'technical-diagnostics-v3'` | 诊断收集的技术同意修订标签。 | 隐私相关变更需配合策略层决策，而不只是字符串替换。 |

`LOCAL_PROTOCOL_SUBPROTOCOL` 的值为 `mizar.local.v1`，供 WebSocket 子协议协商使用。`docs/reference/protocol.md` 明确列出本地通道，包括 `program`、`radar`、`operator`、`assist` 和 `program-cue`。

### 通道集合

- `LOCAL_SNAPSHOT_CHANNELS = ['program','radar','operator','assist']`：需要持久化接受状态的完整快照通道。
- `LOCAL_TRANSIENT_CHANNELS = ['program-cue']`：短时瞬时通道，不保留历史回放。
- `LOCAL_CHANNELS = [...LOCAL_SNAPSHOT_CHANNELS, ...LOCAL_TRANSIENT_CHANNELS]`：全部本地通道组合。
- `LOCAL_SNAPSHOT_VERSIONS`：按通道名映射到对应 schema 版本，用于声明式核对。
- `LOCAL_CHANNEL_VERSIONS`：在快照版本基础上追加 `program-cue`。
- 类型别名：`LocalSnapshotChannel`、`LocalTransientChannel`、`LocalChannel`。

**通道版本的含义与升级方式**

| 通道 | 版本号来源 | 升级建议 |
|---|---|---|
| `program` | `PROGRAM_SCHEMA_VERSION` | payload 扩展优先采用向后兼容字段；破坏性改动才升版本。 |
| `radar` | `RADAR_SCHEMA_VERSION` | 地图坐标、单位和几何元数据变更必须同步更新帧版本。 |
| `operator` | `OPERATOR_SCHEMA_VERSION` | 私有控制结构应谨慎升级，因为它是本地会话的重要事实。 |
| `assist` | `ASSIST_SCHEMA_VERSION` | 游标字段变化需要同步 Companion 中的 `assist-wire.ts`。 |
| `program-cue` | `PROGRAM_CUE_SCHEMA_VERSION` | 新增 cue 种类或扩展 source/cursor 时应统一升版。 |

**章节来源**
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [docs/reference/protocol.md:1-125](file://docs/reference/protocol.md#L1-L125)

## 快照接受核心：Snapshot Acceptance

### 初始状态

`createSnapshotAcceptanceState()` 返回的 `SnapshotAcceptanceState` 是一个空槽位表：

| 字段 | 初始值 | 作用 |
|---|---:|---|
| `channel` | `null` | 首个快照确定通道后固定；后续不同通道会导致重新拒绝。 |
| `producerInstanceId` | `null` | 首个快照确认后锁定生产者实例；切换生产者立即 `producer-changed`。 |
| `lastAcceptedChannelSeq` | `null` | 最后一个被接受的消息序号；首次为 `null` 表示无历史。 |
| `lastAcceptedRuntimeSeq` | `null` | 最后一个运行时序号；用于检测回归而非重复丢弃。 |
| `lastCursor` | `null` | 上一个接受游标，用于计算 `reset` 信号。 |

`createSnapshotAcceptance(schema)` 返回一个闭包对象，包含：

- `accept(input)`：以当前可变 `state` 调用 `acceptSnapshot()`，仅在结果为 `accepted` 时写回状态；
- `getState()`：暴露稳定状态给消费方；
- `reset()`：用新初始状态替换局部状态。

对外还导出无状态函数 `acceptSnapshot(input, schema, previous?)`，适合测试或希望显式传递上下文的场景；`acceptLocalSnapshot` 是其别名。

### 输入包络与 schema

`SnapshotEnvelopeLike` 要求快照至少具备 `type === 'snapshot'`、`protocolVersion`、`channel`、`schemaVersion`、`channelSeq`、`cursor` 和 `payload`。`cursor` 来自 `SnapshotCursorLike`，包含生产者实例、`liveSessionId`、`runtimeSeq`、`programSourceGeneration`、`programReceiveSequence` 和 `mapEpoch`。

`acceptSnapshot` 的第一阶段由调用方传入的 `SnapshotSchema<TSnapshot>.parse(input)` 完成；失败时不修改 `previous`，直接返回 `schema-invalid`。

### 逐条校验顺序

```mermaid
flowchart TD
  Start(["acceptSnapshot 入口"]) --> Parse["用传入 schema.parse 解析输入"]
  Parse --> ParseOk{"解析成功?"}
  ParseOk -->|否| Invalid["返回 schema-invalid"]
  ParseOk -->|是| ChannelCheck{"通道已经固定且发生变化?"}
  ChannelCheck -->|是| Changed["返回 channel-changed"]
  ChannelCheck -->|否| ProducerCheck{"生产者实例已经固定且变化?"}
  ProducerCheck -->|是| ProducerChanged["返回 producer-changed"]
  ProducerCheck -->|否| SeqCheck{"channelSeq 小于等于上次接受序号?"}
  SeqCheck -->|是| Dropped["忽略 duplicate-or-out-of-order"]
  SeqCheck -->|否| RuntimeCheck{"runtimeSeq 小于上次接受运行时序号?"}
  RuntimeCheck -->|是| Regression["返回 runtime-seq-regression"]
  RuntimeUpdate["计算 reset 信号并推进状态"] --> Accepted["返回 accepted"]
  Dropped --> End(["结束"])
  Invalid --> End
  Changed --> End
  ProducerChanged --> End
  Regression --> End
  Accepted --> End
```

**图示来源**
- [packages/protocol/src/acceptance.ts:94-152](file://packages/protocol/src/acceptance.ts#L94-L152)

#### 各分支语义

| 校验项 | 触发条件 | 结果类型 | 状态变化 |
|---|---|---|---|
| schema 解析 | `schema.parse` 抛出异常 | `rejected(schema-invalid)` | 不变 |
| 通道切换 | 已有 `channel` 且与新快照不同 | `rejected(channel-changed)` | 不变 |
| 生产者切换 | 已有 `producerInstanceId` 且新 cursor 不同 | `rejected(producer-changed)` | 不变 |
| 通道序号非严格递增 | `channelSeq <= lastAcceptedChannelSeq` | `ignored(duplicate-or-out-of-order)` | 不变 |
| 运行时序号回退 | `runtimeSeq < lastAcceptedRuntimeSeq` | `rejected(runtime-seq-regression)` | 不变 |
| 正常接受 | 以上全部通过 | `accepted` | 写入 `state` |

### lastAcceptedChannelSeq 与 lastAcceptedRuntimeSeq 的区别

这是快照接受中最容易混淆的部分：

- `lastAcceptedChannelSeq` 是**严格递增**的全局窗口序号。相等即视为重复或乱序，走 `ignored`；小于则同样被忽略。
- `lastAcceptedRuntimeSeq` **不参与重复丢弃**。只有当新值小于上次接受值时，才返回 `runtime-seq-regression` 并让调用方决定如何恢复。

设计意图是：`channelSeq` 负责保证通道内的单调投递，而 `runtimeSeq` 反映运行时进度。后者可能出现重启、回放、回放偏移或并发补偿，因此它只作为“进程退出回溯”的检测依据，不代替通道序号承担幂等去重。

### reset 信号的触发条件

接受成功后会基于上一游标与新游标比较生成 `SnapshotResetSignals`：

| 信号字段 | 计算依据 | 典型恢复动作 |
|---|---|---|
| `liveSessionChanged` | 上一游标的 `liveSessionId` 与新游标不一致 | 清空当前观察期视图、重建计时器和历史边界。 |
| `programSourceGenerationChanged` | 上一游标的 `programSourceGeneration` 与新游标不一致 | 认为节目源来源已更换；必要时刷新依赖来源的数据集。 |
| `mapEpochChanged` | 上一游标的 `mapEpoch` 与新游标不一致 | 重置地图级投影、雷达坐标系与地图相关的度量边界。 |

如果此前没有游标，则三个信号都为 `false`，因为无法判断变化。对于 `ignored` 和大多数 `rejected` 情况，返回值使用 `noResets()`，即默认不触发任何恢复动作。`producer-changed`、`channel-changed` 和 `schema-invalid` 应由上层执行更明确的清理或告警，而不是静默沿用旧视图。

```mermaid
flowchart TD
  Accepted["收到 accepted"] --> Compare["比较上一个与当前游标"]
  Compare --> Session{"session 变化?"}
  Compare --> Source{"source generation 变化?"}
  Compare --> Epoch{"map epoch 变化?"}
  Session --> SetSession["设置 liveSessionChanged"]
  Source --> SetSource["设置 programSourceGenerationChanged"]
  Epoch --> SetEpoch["设置 mapEpochChanged"]
  SetSession --> Output["返回带 reset 信号的 accepted"]
  SetSource --> Output
  SetEpoch --> Output
```

**图示来源**
- [packages/protocol/src/acceptance.ts:133-147](file://packages/protocol/src/acceptance.ts#L133-L147)

**章节来源**
- [packages/protocol/src/acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)

## 程序 Cue Schema

程序 Cue 通道与常规快照不同：它先发送一条 `cue-baseline`，再发送 `cue` 消息，并使用 `cstvProgramGeneration`、`mapEpoch` 和 `id` 共同建立时序与去重上下文。

### 数据结构

| 名称 | 定位 | 关键约束 |
|---|---|---|
| `ProgramCueLaneCursor` | 时间轴线段光标 | `producerInstanceId`、可空的 `liveSessionId`、`mapEpoch`、`cstvProgramGeneration`，均为安全整型。 |
| `ProgramCueMessageInput` | 不带 `channelSeq` 的消息输入 | 用于上游组装时省略序列号。 |
| `ProgramCueBaselineInput` | 不带 `channelSeq` 的基线输入 | 同上，仅对基线生效。 |
| `ProgramCueWire` | 实际传输 cue 载荷 | 基于受 discriminated union 约束的有效 message payload。 |
| `ProgramCueMessageV1` | V1 cue 消息信封 | 指定 `type === 'cue'`、固定频道和 schema 版本。 |
| `ProgramCueBaselineV1` | V1 基线信封 | 指定 `type === 'cue-baseline'` 和频道标识。 |
| `ProgramCueEnvelopeSchema` | envelope 联合 | 区分基线与消息两种类型。 |

基线 schema 只声明通道、版本、包络字段和游标，不含具体 cue 数据。message schema 在 base 上追加 `cue`，并通过 Zod `superRefine` 建立两条跨层级约束：

1. `cue.mapEpoch` 必须等于 `cursor.mapEpoch`；
2. `cue.source.generation` 必须等于 `cursor.cstvProgramGeneration`。

这两条规则将“消息内容所处的执行上下文”和“线路游标所处的上下文”绑定在一起。如果上游同时修改了游戏画面执行环境，却没有同步更新 cue 的 `mapEpoch` 或 CSTV 代际，消息将在校验阶段失败，而不是污染下游展示。

### Cue 类型

当前受支持的 cue 类型包括：

| 类型键值 | 语义 |
|---|---|
| `player-impact` | 玩家命中、伤害与剩余生命值事件。 |
| `player-elimination` | 击杀、助攻、武器家族及攻击者附加条件。 |

### 去重上限

`acceptProgramCue()` 使用 `recentCueIds` 记录最近接受的 cue id。每次接受非重复 cue 时会将其加入数组，并通过 `.slice(-PROGRAM_CUE_DEDUPE_MAX)` 裁剪到上限。常量值为 `128`，意味着：

- 超过 128 条最近记录会被丢弃 oldest 条目；
- 超出窗口的重复 cue id 仍可能被接受；
- 容量不是无限缓存，也不是完整回放历史。

如果上游在同一窗口内重放相同 `cue.id`，接受器返回 `ignored(duplicate-cue-id)`，不产生 `reset` 信号，也不会覆盖上一条有效消息。

### 基线前置语义

如果没有接收过 `cue-baseline`，或基线/最后游标尚未确立，后续 `cue` 会返回 `ignored(cue-before-baseline)`。这与快照接受器不同：快照接受器允许第一条消息固定初始状态，而 Cue 要求明确的执行上下文入场。

```mermaid
classDiagram
  class ProgramCueLaneCursor {
    +string producerInstanceId
    +string|nullable liveSessionId
    +number mapEpoch
    +number cstvProgramGeneration
  }

  class ProgramCueBaselineV1 {
    +string type
    +number protocolVersion
    +string channel
    +number schemaVersion
    +number channelSeq
    +ProgramCueLaneCursor cursor
  }

  class ProgramCueMessageV1 {
    +string type
    +number protocolVersion
    +string channel
    +number schemaVersion
    +number channelSeq
    +ProgramCueLaneCursor cursor
    +ProgramCueWire cue
  }

  class ProgramCueMessageInput {
    +ProgramCueWire cue
    +ProgramCueLaneCursor cursor
  }

  class ProgramCueBaselineInput {
    +ProgramCueLaneCursor cursor
  }

  ProgramCueBaselineV1 --> ProgramCueLaneCursor : "引用"
  ProgramCueMessageV1 --> ProgramCueLaneCursor : "引用"
  ProgramCueMessageV1 --> ProgramCueWire : "包含"
  ProgramCueMessageInput --> ProgramCueWire : "携带"
  ProgramCueBaselineInput --> ProgramCueLaneCursor : "携带"
```

**图示来源**
- [packages/protocol/src/program-cue.ts:1-114](file://packages/protocol/src/program-cue.ts#L1-L114)

**章节来源**
- [packages/protocol/src/program-cue.ts:1-114](file://packages/protocol/src/program-cue.ts#L1-L114)
- [packages/protocol/src/program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)

## 统计数据、播放列表展示与诊断契约

### statistics/metricNumberSchema/playerStatisticsSchema

`metricNumberSchema.value` 支持有限浮点数或 `null`。其 `basis` 提供两类元信息：

| 分组 | 取值 | 业务含义 |
|---|---|---|
| `basis.source` | `gsi`、`program-events`、`gsi-and-program-events` | 数据来源来源类别，可用于区分纯 GSI、纯节目事件或多源融合。 |
| `basis.window` | `map-scoreboard`、`current-round`、`completed-observed-rounds`、`completed-plus-current` | 指标覆盖的时间范围；显示组件可根据窗口缩放或标注不确定性。 |
| `basis.definition` | 预定义公式标识 | 包括比分计数、K/D 比、ADR、KAST%、近似 Impact、近似 Rating2、回合伤害和回合花费。 |
| `basis.rounds` | 非负整数或 `null` | 实际参与计算的回合样本数，可用于区分已知零和未知缺失。 |
| `basis.coverage` | `complete`、`partial`、`unavailable` | 样本覆盖程度。 |

`reason` 用于解释为什么指标为空或不可信：

| 原因值 | 含义 |
|---|---|
| `missing-input` | 预期输入缺失。 |
| `no-rounds` | 存在输入但没有可用回合。 |
| `incomplete-coverage` | 样本不完整。 |
| `untrusted-events` | 事件来源不受信任。 |
| `invalid-input` | 输入无法解析。 |
| `zero-denominator` | 分母为零，例如 K/D 或百分比计算无效。 |

`playerStatisticsSchema` 把同一指标模型分别组织到比赛总分板、已完成统计、含当前回合和当前回合四个展示区间中。

### broadcastStatsPresentationSchema

该 schema 不是广播统计的权威数据源，而是**本地已选择的展示契约**。它验证观众看到的团队、玩家、地图页、最近对战、阵容、手枪局、经济、战术道具、球员对比和属性是否合法，但保持业务原始值不做格式化。

重要设计点：

| 分区 | 字段与作用 |
|---|---|
| `teams` | 长度为 2 的 team 元组，包含 entryId、名称和标志图。 |
| `selectedPlayers` | 可为空的玩家元组，同时服务于 `playerComparison` 与 `playerAttributes`。 |
| `maps` | 页码加最多 7 行地图行的分页数据。 |
| `recent` | 双方各最多 5 场最近结果。 |
| `lineups` | 最多 5 组双玩家阵容行。 |
| `pistol` | 手枪局、换弹转换率和破防率。 |
| `economy` | 经济半翻盘胜率。 |
| `utility` | 每回合道具伤害、闪光助攻、敌方致盲时长等量对量。 |
| `playerComparison` | 两名玩家的 Rating 与 ADR 配对。 |
| `playerAttributes` | 全局基准、竞争范围、样例回合、能力维度值和等级评分。 |

`eligibility` 由 `eligible` 与可空 `reason` 组成，原因包括 `missing-data`、`insufficient-sample`、`incompatible-scope`、`invalid-data`、`identity-mismatch`。它回答“这个分区是否具备展示资格”，而不是“展示什么”。已选择的数值保持 unformatted，这样渲染器可以按 UI 方案重新取整、换算单位、处理语言或本地化格式。

### diagnostics 导出

| 导出 | 作用 |
|---|---|
| `DIAGNOSTIC_EVENT_SCHEMA` | 诊断事件文档类型 `'mizar-diagnostic-event/2'`。 |
| `DiagnosticEvent` | 单条诊断事件的强类型结构。 |
| `DiagnosticWatermark` | 按生产者运行 ID 记录的接受、提交与等待水位。 |
| `isDiagnosticEvent(value)` | 轻量运行时判定：schema、eventId 长度与枚举、safe integer 序列、kind 和 recordedAt。 |
| `isDocumentDiagnosticEvent(value)` | HTTP 文档交接专用增强判定，要求 uuid 形式的 `producerRunId`、`eventId = runId:sequence`、合法 kind、两个有限日期、可空标识字段、有效的 coverage 与正出现次数。 |
| `DocumentHandoffCoverage` | 请求文档有界交接报告的覆盖范围，包含流式进度、停止原因、预算和重试次数。 |

`isDiagnosticEvent` 属于防御性判定工具，不能替代 Zod 结构化校验；`isDocumentDiagnosticEvent` 更进一步限制跨文档传输的安全约束。两者都不负责持久化或重试。

**章节来源**
- [packages/protocol/src/statistics.ts:1-54](file://packages/protocol/src/statistics.ts#L1-L54)
- [packages/protocol/src/broadcast-stats-presentation.ts:1-200](file://packages/protocol/src/broadcast-stats-presentation.ts#L1-L200)
- [packages/protocol/src/diagnostics.ts:1-105](file://packages/protocol/src/diagnostics.ts#L1-L105)

## 共享验证原语与本地包络

`shared.ts` 提供可在多个 schema 中复用的原语。

| 导出 | 类型与语义 |
|---|---|
| `nonNegativeSafeIntegerSchema` | 非负、整型且满足 `Number.isSafeInteger`。用于不会退化到 NaN 且无需负数的序号。 |
| `positiveSafeIntegerSchema` | 严格正整型且 safe integer，适用于必须大于零的 `channelSeq` 等业务编号。 |
| `projectionCursorSchema` | 统一的投影游标结构，包含生产者实例、可空 `liveSessionId`、`runtimeSeq`、`programSourceGeneration`、`programReceiveSequence` 和 `mapEpoch`。 |
| `localSnapshotEnvelopeSchema` | 通用本地快照包络：`type === 'snapshot'`、`LOCAL_PROTOCOL_VERSION`、字符串频道、正整形 `schemaVersion`、正整型 `channelSeq`、`projectionCursorSchema` 和未知 `payload`。 |
| `ProjectionCursor` | `projectionCursorSchema` 的类型推断。 |
| `LocalSnapshotV1` | `protocolVersion` 为 `LOCAL_PROTOCOL_VERSION` 的稳定快照类型。 |

需要注意，`localSnapshotEnvelopeSchema` 是“包络基底”，不是通道联合。各通道 schema 会继承基础信封后进一步限定 `channel` 和 `schemaVersion`。

**章节来源**
- [packages/protocol/src/shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)

## Companion 消费方的上下游关系

`apps/companion/src/projections/projection-coordinator.ts` 中的 `ProjectionCoordinator` 承担三件事：

1. 把 Core 产生的 `ProgramProjection`、`RadarFrame`、`OperatorProjection` 和 `ObserverAssistProjection` 映射为协议快照；
2. 借助 `createLocalChannelPublisher` 向各频道发出 `program`、`radar`、`operator`、`assist` 通道；
3. 暴露 `subscribePresentation()` 供其他功能按最新 `ProjectionBundle` 消费。

每个出版者都由 `defaultPublishers()` 注册，并携带对应的 schema 和一个按频道前缀透传的 onDiagnostic。这保证了下游观察者能看到“哪个通道抛出了诊断错误”，同时不会中断投影主路径。

虽然本仓库当前没有名为 `observation-commit.ts` 的文件，但根据包结构和职责划分，快照分发遵循以下模式：

```mermaid
sequenceDiagram
  participant Core as "Core 投影结果"
  participant Coordinator as "投影协调器"
  participant Publisher as "LocalChannelPublisher"
  participant Observer as "外部观察者"
  participant Protocol as "@mizar/protocol"

  Core->>Coordinator: "提交投影或雷达框架"
  Coordinator->>Coordinator: "映射为快照结构"
  Coordinator->>Publisher: "按频道写入 program/radar/operator/assist"
  Publisher->>Protocol: "使用对应 schema 验证并封装"
  Protocol-->>Publisher: "校验通过后的 envelope"
  Publisher->>Observer: "推送快照"
  Observer->>Protocol: "交给 createSnapshotAcceptance()"
  Protocol-->>Observer: "accepted / ignored / rejected"
```

**图示来源**
- [apps/companion/src/projections/projection-coordinator.ts:1-200](file://apps/companion/src/projections/projection-coordinator.ts#L1-L200)
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)

### 正确复用 SnapshotAcceptance 实例

推荐做法：

- 每个 `LocalSnapshotChannel` 维护独立的 `SnapshotAcceptance<TSnapshot>` 实例；
- 不要跨通道混用同一个接受器；
- 调用 `getState()` 取得稳定快照，而不是保存中间结果；
- 收到 `accepted` 时，先合并新数据，再按 `reset.*` 执行副作用；
- 对 `producer-changed`、`channel-changed`、`schema-invalid`、`runtime-seq-regression`，先暂停使用历史视图，然后调用 `reset()` 重建状态并请求基线；
- 不要在 `ignored` 分支盲目复位，否则会把正常的重复帧误判为需要重建生命周期；
- 如果需要显式上下文，可以直接调用 `acceptSnapshot()`，但要保持外部 `previous` 状态的正确生命周期。

### Cue 通道复用方式

Cue 接受器更适合以瞬态连接为中心：

- 新建连接时构造 `ProgramCueAcceptance`；
- 遇到 `cue-baseline` 后允许接受后续 `cue`；
- 基线再次到达时会清空近期 cue id 列表，因此应用应当清空视觉特效；
- `cursor-mismatch` 说明游标上下文发生变化，应避免混合两幅地图或两次运行的特效；
- `duplicate-cue-id` 只需忽略，无需复位。

```mermaid
stateDiagram-v2
  [*] --> 未建立基线
  未建立基线 --> 已建立基线 : "接受 cue-baseline"
  已建立基线 --> 已建立基线 : "接受新 cue 并更新最近ID"
  已建立基线 --> 已建立基线 : "重复或逆序 cue 被忽略"
  未建立基线 --> 已建立基线 : "再次收到基线"
  已建立基线 --> 未建立基线 : "游标不匹配或上游重置"
```

**图示来源**
- [packages/protocol/src/program-cue-acceptance.ts:56-144](file://packages/protocol/src/program-cue-acceptance.ts#L56-L144)

**章节来源**
- [apps/companion/src/projections/projection-coordinator.ts:1-200](file://apps/companion/src/projections/projection-coordinator.ts#L1-L200)

## 维护指南

### 新增通道时的步骤清单

1. 在 `version.ts` 决定是否新增通道版本常量，并将其加入 `LOCAL_SNAPSHOT_VERSIONS` 或 `LOCAL_CHANNEL_VERSIONS`。
2. 如果是完整快照通道，新增 schema，并确保其信封继承 `localSnapshotEnvelopeSchema`。
3. 若是瞬时通道，改用 `program-cue-acceptance.ts` 的设计，提供 `createProgramCueAcceptanceState()`、`acceptProgramCue()` 和 `createProgramCueAcceptance()`。
4. 在 `index.ts` 显式导出 schema、类型和工厂方法。
5. 在 Companion 中补充对应 `LocalChannelPublisher` 注册和 `ProjectionBundle` 字段。
6. 为新的 version 常量编写兼容性断言，避免 `as const` 与 schema 的实际值脱节。

### 升级既有 schema

| 变更级别 | 处理方式 |
|---|---|
| 新增可选字段 | 不改版本，让消费者容错。 |
| 重命名字段 | 使用旧字段过渡期，再升 `schemaVersion`。 |
| 修改枚举 | 升级为新的 `definition`、`window`、`team` 或业务枚举，并在旧消费者做降级映射。 |
| 移动数据到 cursor | 同时维护旧 `payload` 到新 `cursor` 的迁移脚本，直到不再读取旧位置。 |
| 升级 `LOCAL_PROTOCOL_VERSION` | 必须全面评估 WebSocket 子协议、页面资源发现和旧客户端能力。 |

### Schema 与类型的一致性策略

Zod schema 和 TS 类型应保持同生命周期。推荐：

- 从 schema 推断类型；
- 把用户可见 input 类型定义为 `Omit<InferredType, 'channelSeq'>`；
- 在工厂参数或输入接口处只做最小必要暴露；
- 不允许调用方自行拼装包络，必须由 schema 或受控组装函数生成。

### 监控与日志

对以下结果应输出通道前缀的诊断码：

| 情形 | 诊断建议 |
|---|---|
| `schema-invalid` | 保留通道、`schemaVersion`、`protocolVersion` 和部分 envelope 摘要。 |
| `channel-changed` | 标记通道重定向原因，避免消费者继续使用旧 state。 |
| `producer-changed` | 记录新旧 `producerInstanceId` 和新 `liveSessionId`。 |
| `runtime-seq-regression` | 记录 `lastAcceptedRuntimeSeq` 与新 `cursor.runtimeSeq`，但不立即重放历史。 |
| `duplicate-or-out-of-order` | 采样日志，避免在高频队列下淹没。 |
| `runtime-seq-regression` 和基线重置 | 区分“回退检测”与“上游主动重置”。 |

## 常见问题排查

### 通道切换后残留状态

症状：新通道收到的快照一直报 `channel-changed`。

原因：旧的 `SnapshotAcceptanceState.channel` 已被固定。

处理：收到 `channel-changed` 后调用 `reset()`，重新建立接受器，并从新频道的当前快照或基线重新开始。不要用旧 state 继续计算下一帧。

### producer 变更导致全量拒绝

症状：每条快照都得到 `producer-changed`。

可能原因：

- 观察者进程重启，`producerInstanceId` 变化；
- 多观察者同时推送；
- 测试夹具复用错误的连接上下文。

处理：在 `producer-changed` 分支执行完整 `reset()`，并重新拉取该生产者的最新状态。不要尝试在现有 state 上修补生产者实例字段。

### 序列错乱导致误 rejection

症状：`channelSeq` 连续增长但偶尔触发 `runtime-seq-regression`。

要点：

- `channelSeq` 非严格递增只会被 `ignored`；
- `runtimeSeq` 回退才会被 `rejected`。

若观察到频繁回归，请检查是否存在回放偏移、连接切回旧帧、录制重放或并发线程写入旧 `runtimeSeq`。`runtime-seq-regression` 是回归检测，不是重复丢弃手段。

### 程序 Cue 一直报 `cue-before-baseline`

说明连接在第一条有效 cue 之前没有收到合法的 `cue-baseline`。检查发布者是否在消息前先发送基线；消费者也要在 `base` 未建立时丢弃后续 cue。

### Cue 去重失效

如果同轮效果反复出现，确认：

- cue id 是否为全局唯一；
- 是否意外重建了 `ProgramCueAcceptance` 实例；
- `PROGRAM_CUE_DEDUPE_MAX` 以外的历史记录是否仍在被上游重放；
- 基线到达时是否正确清空最近 id 列表。

### statistic 始终显示 `missing-input` 或 `no-rounds`

检查 `basis.source` 是否有对应数据源，`basis.window` 是否匹配展示区间，以及 `reason` 是否为 `no-rounds`。`rounds` 为 0 和 `null` 代表不同语义：前者可能是确知没有样本，后者可能是还未统计完成。

### 播放列表展示被判无效

常见原因是 `selectedPlayers` 与实际玩家身份不符，导致 eligibility 的 `identity-mismatch`。由于该 schema 保持 unformatted 原始值，问题通常出现在身份映射、teamIndex 或 `entryId`，而非数值格式化。

### 诊断事件被 `isDocumentDiagnosticEvent` 拒绝

最常见的原因是：

- `producerKind` 不是 `document`；
- `producerRunId` 不是 8-4-4-4-12 UUID；
- `eventId` 不等同于 `producerRunId:sequence`；
- `kind` 不匹配 `/^[a-z][a-z0-9_.-]{0,127}$/`；
- `observedAt` 或 `recordedAt` 不是有限日期；
- coverage 缺少 `unknown`、`excluded` 或 `occurrences > 0`。

### schema 升级时的历史数据兼容策略

1. 先在旧 consumers 中加入未知字段容错。
2. 使用旧字段维持短期兼容。
3. 增量升级到新版 `schemaVersion`。
4. 服务端提供迁移逻辑，客户端在解析后填充缺失字段。
5. 只有在确认不再读取旧字段时才删除兼容代码。
6. 对版本不兼容的记录，应明确 `schema-invalid`，而不把部分解析的结果当作合法数据。

**章节来源**
- [packages/protocol/src/acceptance.ts:94-152](file://packages/protocol/src/acceptance.ts#L94-L152)
- [packages/protocol/src/program-cue-acceptance.ts:56-144](file://packages/protocol/src/program-cue-acceptance.ts#L56-L144)
- [packages/protocol/src/diagnostics.ts:46-105](file://packages/protocol/src/diagnostics.ts#L46-L105)

## 结论

`@mizar/protocol` 的快照机制通过三层约束保障可靠性：schema 结构、通道与生产者上下文，以及两层序号语义。

- `LOCAL_SNAPSHOT_CHANNELS` 与 `LOCAL_TRANSIENT_CHANNELS` 明确了持久快照与瞬时 Cue 的职责边界；
- `SnapshotAcceptance` 用 `lastAcceptedChannelSeq` 处理重复与乱序，用 `lastAcceptedRuntimeSeq` 检测运行时回溯；
- `ProgramCueAcceptance` 要求基线入场，并通过 `recentCueIds` 和 `PROGRAM_CUE_DEDUPE_MAX` 限制短期去重；
- Cue 的 `cue.mapEpoch` 与 `cue.source.generation` 必须与其游标字段一致，从而把消息内容与执行上下文强制对齐；
- `statistics`、`broadcast-stats-presentation` 和 `diagnostics` 分别从指标来源元信息、已选择展示数据和诊断证据契约三个方向完善下游消费的可观测性。

维护这类协议时最重要的原则是：**不要把 schema invalid、producer changed 和 sequence regression 混为同一种错误**。它们分别代表结构损坏、身份变化和数据回溯，需要不同的恢复动作。只有在这些边界清晰的情况下，Companion 才能基于同一个 `createSnapshotAcceptance()` 实例实现稳定、可恢复且低延迟的观察快照分发。

[本节为总结性内容，不直接分析具体源文件]