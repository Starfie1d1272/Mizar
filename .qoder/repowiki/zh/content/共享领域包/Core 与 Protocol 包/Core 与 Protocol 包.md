# Core 与 Protocol 包

<cite>
**本文引用的文件 **
- [index.ts](file://packages/core/src/index.ts)
- [map-name.ts](file://packages/core/src/map-name.ts)
- [package.json（@mizar/core）](file://packages/core/package.json)
- [runtime/index.ts](file://packages/core/src/runtime/index.ts)
- [identity/index.ts](file://packages/core/src/identity/index.ts)
- [projection/index.ts](file://packages/core/src/projection/index.ts)
- [series-progress/index.ts](file://packages/core/src/series-progress/index.ts)
- [telemetry/index.ts](file://packages/core/src/telemetry/index.ts)
- [protocol index.ts](file://packages/protocol/src/index.ts)
- [acceptance.ts](file://packages/protocol/src/acceptance.ts)
- [version.ts](file://packages/protocol/src/version.ts)
- [shared.ts](file://packages/protocol/src/shared.ts)
- [statistics.ts](file://packages/protocol/src/statistics.ts)
- [broadcast-stats-presentation.ts](file://packages/protocol/src/broadcast-stats-presentation.ts)
- [program-cue-acceptance.ts](file://packages/protocol/src/program-cue-acceptance.ts)
- [diagnostics.ts](file://packages/protocol/src/diagnostics.ts)
- [package.json（@mizar/protocol）](file://packages/protocol/package.json)
- [output/projector.ts](file://apps/companion/src/output/projector.ts)
- [server.ts](file://apps/companion/src/server.ts)
- [checkpoint-store.ts](file://apps/companion/src/series-progress/checkpoint-store.ts)
- [program-runtime.ts](file://apps/companion/src/runtime/program-runtime.ts)
- [projection-coordinator.ts](file://apps/companion/src/projections/projection-coordinator.ts)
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

`@mizar/core` 和 `@mizar/protocol` 是 Mizar 的运行时领域契约层。前者维护“真实状态是什么”，后者定义“两个进程之间传输的数据长什么样、如何被安全接受”。

`@mizar/core` 的定位是运行期核心契约：它暴露运行时归约、身份解析、投影模型、系列进度、地图名称规范化和遥测观察类型，但不负责持久化或网络序列化的具体实现细节。所有跨包依赖都应通过显式的子路径导出进入，而不是直接访问源代码内部模块。

`@mizar/protocol` 的核心价值在于版本迁移与边界校验。它以 Zod Schema、常量、通道名和 Acceptance 函数组成协议契约。对于 Companion、网站以及未来的下游消费者，这些导出共同回答三个问题：

1. 某个快照属于哪个协议版本。
2. 这个实例是否已经换过生产者、频道、数据源生成号或地图纪元。
3. 接收方是应该消费快照、忽略重复消息，还是重置整个连接。

因此，“为什么需要 Snapshot Acceptance”可以理解为：本地观察者、Companion、网页端和回放工具可能从不同来源收到乱序、重复、旧数据源切换后的残留帧或损坏 JSON；如果直接把每个传入对象写进状态机，就会导致分数跳跃、玩家身份错乱、雷达与程序不一致甚至死循环。Snapshot Acceptance 把这些风险统一收敛为可诊断的结果。

## 项目结构

### @mizar/core 的结构定位

`@mizar/core` 是一个受控导出的运行时契约包。它的顶层 `index.ts` 明确声明“运行期和遥测契约通过显式子路径暴露”，然后仅导出地图名称规范化函数。这意味着调用方不能只写 `from '@mizar/core'` 来获取状态机类型，而必须按功能选择 `runtime`、`identity`、`projection`、`series-progress` 或 `telemetry` 子路径。

| 导入路径 | 职责 | 适用场景 |
|---|---|---|
| `@mizar/core` | 当前仅导出地图名称相关函数 | 地图字符串比较、持久化键准备 |
| `@mizar/core/runtime` | 运行时状态机、新鲜度、计时器和统计数据 | `reduceRuntime`、`createInitialRuntimeState`、统计指标 |
| `@mizar/core/identity` | 观察输入到玩家身份的映射 | `resolveIdentity`、`createIdentityResolver`、阵容差异 |
| `@mizar/core/projection` | 投影函数及其产物类型 | `projectProgram`、`selectProgramSafeRuntimeView`、BP 等 |
| `@mizar/core/series-progress` | 多局系列赛进度、检查点识别、团队结果合并 | `createSeriesProgress`、`syncSeriesProgress` |
| `@mizar/core/telemetry` | 观测型遥测数据结构 | 事件类型、回合阶段、玩家状态模型 |

这种“目录存在 ≠ 自动对外暴露”的设计防止下游误用内部模块，同时允许构建脚本对每个功能块做独立的类型检查和构建目标管理。

### @mizar/protocol 的结构定位

`@mizar/protocol` 使用一个聚合 `index.ts` 导出主要类型、Zod Schema 和函数，并把完整子路径注册在 `package.json` 的 `exports` 中。它包含以下概念区块：

| 导出类别 | 主要文件 | 用途 |
|---|---|---|
| 版本与通道 | `version.ts` | 协议版本号、本地通道名、一致性审查标识 |
| 快照接受 | `acceptance.ts` | 去重、顺序校验、生产者与生命周期切换判定 |
| 共享 Schema | `shared.ts` | envelope 基础结构、Projection Cursor |
| 节目提示接受 | `program-cue-acceptance.ts` | 瞬态 cue 的去重与基线约束 |
| 统计数据 | `statistics.ts` | `playerStatistics` 与单一度量 Schema |
| 展示广播统计 | `broadcast-stats-presentation.ts` | 本地选中展示的强验证描述 |
| 诊断 | `diagnostics.ts` | 诊断事件、水印与文档交接覆盖报告 |

**本节引用**
- [index.ts:1-5](file://packages/core/src/index.ts#L1-L5)
- [package.json（@mizar/core）:5-46](file://packages/core/package.json#L5-L46)
- [protocol index.ts:1-91](file://packages/protocol/src/index.ts#L1-L91)
- [package.json（@mizar/protocol）:9-101](file://packages/protocol/package.json#L9-L101)

## 核心组件

### Core 中的运行时核心契约

Core 不直接在这里集中编写主循环，而是暴露一组可组合、可测试且带类型的纯函数与类型。最关键的契约包括：

- 初始化 `createInitialRuntimeState`。
- 单条输入归约 `reduceRuntime`。
- 来源新鲜度判定 `getProgramSourceFreshness` 与计时器租约。
- 身份状态机与阵容变化能力。
- 基于真实游戏数据的投影函数族。
- 系列进度增量归约和检查点。
- 观察型遥测类型。

`reduceRuntime` 是典型的状态机函数：它把运行时输入转换为转换结果、新状态和可能的丢弃原因。Companion 的 `ProgramRuntime` 在其之上保留最近转移动作、身份上下文和系列进度，而不是把状态机逻辑散落在业务代码里。

**本节引用**
- [runtime/index.ts:1-68](file://packages/core/src/runtime/index.ts#L1-L68)
- [program-runtime.ts:20-90](file://apps/companion/src/runtime/program-runtime.ts#L20-L90)

### MapName 的职责与不可逆性

`canonicalizeCs2MapName` 承担的是“输入 → 规范化键”的职责，不是“查询地图元数据”。其行为有三层：

1. 去除首尾空白。
2. 全部转为小写。
3. 把连续空白替换为单个空格。
4. 通过 `@cs2-toolkit/game-data` 查找映射 ID；若无法解析，则返回原始输入。
5. 空输入返回 `null`。

`cs2MapNamesEqual` 要求两侧都能正常解析，只有两者规范值都不为空且相等才返回真。因此，如果一个名称既无法解析又来自不同拼写，会比较为不相等。

这一点非常重要：`canonicalizeCs2MapName` 是唯一推荐用来把用户输入或日志中的地图字符串转为稳定表示的位置。下游不应直接对原始字符串做 `toLowerCase()` 后缓存。

```mermaid
flowchart TD
    Input["原始地图字符串"] --> TrimLower["去除两端空白并转小写"]
    TrimLower --> CollapseWhitespace["连续空白归一为单个空格"]
    CollapseWhitespace --> Empty{"是否为空？"}
    Empty -->|是| NullOutput["返回 null"]
    Empty -->|否| Resolve["通过 game-data 查询映射 ID"]
    Resolve --> Found{"是否找到已知映射？"}
    Found -->|是| CanonicalId["返回规范化映射 ID"]
    Found -->|否| Passthrough["返回标准化后的原始输入"]
    NullOutput --> End(["完成"])
    CanonicalId --> End
    Passthrough --> End
```

**图示引用**
- [map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

### 身份匹配模型

身份模块将 Steam 侧的观察输入与战队名单映射起来。其关键抽象包括：

- 输入侧的身份观察记录。
- 当前活跃阵容。
- 最终身份解析。
- 身份问题、严重程度和修复建议。
- 阵容变化检测。

`ProjectionCoordinator` 会把 `resolveActiveLineup` 输出注入投影结果，并由输出层判断是否可以向外部发布。如果 `program.status.identity` 是 `mismatch`，直播快照会被拒绝；如果仅有阵容差异且满足特定条件，才可降级输出。

**本节引用**
- [identity/index.ts:1-33](file://packages/core/src/identity/index.ts#L1-L33)
- [projection-coordinator.ts:1-60](file://apps/companion/src/projections/projection-coordinator.ts#L1-L60)
- [output/projector.ts:30-90](file://apps/companion/src/output/projector.ts#L30-L90)

### SeriesProgress：状态、检查结果与持久化边界

SeriesProgress 处理的是“系列赛的选图、比分、当前图和回合历史”，而不是单场对局内的剩余时间。它提供：

- `createSeriesProgress` 初始状态。
- `syncSeriesProgress` 增量归约。
- 检查点创建与兼容性判断。
- 团队结果归并。
- 检查点标识与指纹，用于磁盘历史记录区分同一匹配的不同选图计划。

`JsonSeriesProgressCheckpointStore` 是 Companion 对 `SeriesProgressCheckpointStore` 的实现：它保存当前检查点和按匹配、格式、双方队伍与选图指纹分桶的历史记录。写入时先把历史快照落盘，再更新当前检查点；读取时先尝试待提交缓冲，再回到历史文件，最后回退到根检查点。

值得注意的是，持久化文件的文件名并不直接使用匹配 ID。它由 matchId、format、entryAId、entryBId 和 mapPlanFingerprint 一起哈希，避免公开敏感信息的同时仍然能精确复现历史路径。

**本节引用**
- [series-progress/index.ts:1-41](file://packages/core/src/series-progress/index.ts#L1-L41)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [server.ts:30-60](file://apps/companion/src/server.ts#L30-L60)
- [program-runtime.ts:30-70](file://apps/companion/src/runtime/program-runtime.ts#L30-L70)

### Projection 类型与输出边界

`projection/index.ts` 把复杂的运行时状态转化为 UI 可消费的数据结构，例如：

- `projectProgram`。
- `projectSeries`。
- `completedSeriesMapForProgram`。
- BP 投影与规则。
- 装备与经济投影。
- 观战辅助、玩家显示名、炸弹伤害等。

这些类型构成下游的契约。`output/projector.ts` 并不直接使用底层 `RuntimeState`，而是订阅 `ProjectionBundle`，再进行发布前资格校验。这样可以把“能否发布”“发布什么版本”和“投影算法”分离开。

**本节引用**
- [projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)
- [output/projector.ts:1-100](file://apps/companion/src/output/projector.ts#L1-L100)

### Telemetry 子路径的导出边界

`core/src/telemetry/index.ts` 目前只导出类型，例如地图、回合、玩家、手雷、炸弹和观察覆盖率等。这符合“Core 的遥测部分是类型契约，序列化、采集和传输逻辑放在其他模块”的设计。

因此，在 API 使用中应写成 `import type { TelemetryObservation } from '@mizar/core/telemetry'`，而不是直接访问未导出的 `observation.js`。

**本节引用**
- [telemetry/index.ts:1-27](file://packages/core/src/telemetry/index.ts#L1-L27)

## 架构总览

下面这张图展示 Companion 如何将 Core 的运行时契约和 Protocol 的版本契约组合起来：

```mermaid
graph TB
    subgraph "Companion 应用"
        ProgramRuntime["ProgramRuntime<br/>持有运行时状态、身份和系列进度"]
        Coordinator["ProjectionCoordinator<br/>组织投影与本地频道发布"]
        Projector["Live Snapshot 产出器"]
        Checkpoint["JsonSeriesProgressCheckpointStore"]
    end

    subgraph "领域契约"
        CoreRuntime["@mizar/core/runtime"]
        CoreIdentity["@mizar/core/identity"]
        CoreProjection["@mizar/core/projection"]
        CoreSeries["@mizar/core/series-progress"]
        CoreMapName["@mizar/core/map-name"]
        CoreTelemetry["@mizar/core/telemetry"]
    end

    subgraph "协议契约"
        ProtocolAcceptance["Snapshot Acceptance"]
        ProtocolVersion["Schema 版本与通道常量"]
        ProtocolStats["playerStatistics 指标模式"]
        ProtocolPresentation["broadcastStatsPresentation"]
        ProtocolDiagnostics["diagnostics 导出"]
    end

    Gsi["GSI 与比赛源"] --> ProgramRuntime
    ProgramRuntime --> CoreRuntime
    ProgramRuntime --> CoreIdentity
    ProgramRuntime --> CoreSeries
    ProgramRuntime --> CoreTelemetry

    Coordinator --> CoreProjection
    Coordinator --> CoreRuntime
    Coordinator --> ProtocolVersion
    Coordinator --> ProtocolAcceptance

    Projector --> CoreMapName
    Projector --> ProtocolStats
    Projector --> ProtocolPresentation

    Checkpoint --> CoreSeries
    Projector --> ProgramRuntime
```

**图示引用**
- [program-runtime.ts:20-90](file://apps/companion/src/runtime/program-runtime.ts#L20-L90)
- [projection-coordinator.ts:1-60](file://apps/companion/src/projections/projection-coordinator.ts#L1-L60)
- [output/projector.ts:1-40](file://apps/companion/src/output/projector.ts#L1-L40)
- [checkpoint-store.ts:1-40](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L40)

## 详细组件分析

### 版本常量与通道语义

`protocol/src/version.ts` 是当前协议迁移的主要入口：

| 常量 | 含义 | 影响范围 |
|---|---|---|
| `PROGRAM_SCHEMA_VERSION = 10` | 节目快照 Schema 编号 | `LOCAL_SNAPSHOT_CHANNELS.program` |
| `PROGRAM_CUE_SCHEMA_VERSION = 1` | 节目提示瞬态通道版本 | `LOCAL_TRANSIENT_CHANNELS['program-cue']` |
| `RADAR_SCHEMA_VERSION = 2` | 雷达 Schema 编号 | `LOCAL_SNAPSHOT_CHANNELS.radar` |
| `OPERATOR_SCHEMA_VERSION = 4` | 操作者快照 Schema 编号 | `LOCAL_SNAPSHOT_CHANNELS.operator` |
| `ASSIST_SCHEMA_VERSION = 5` | 观战辅助快照 Schema 编号 | `LOCAL_SNAPSHOT_CHANNELS.assist` |
| `LOCAL_PROTOCOL_VERSION = 1` | 本进程通信协议号 | envelope 中的 `protocolVersion` |
| `LOCAL_PROTOCOL_SUBPROTOCOL = 'mizar.local.v1'` | 子协议标识 | 上层通道协商 |
| `DIAGNOSTIC_CONSENT_REVISION = 'technical-diagnostics-v3'` | 诊断同意版本 | 数据保留范围变更追踪 |

通道分为两类：

- `LOCAL_SNAPSHOT_CHANNELS`：`program`、`radar`、`operator`、`assist`。它们有 `channelSeq`、`cursor` 和可接受的幂等历史。
- `LOCAL_TRANSIENT_CHANNELS`：`program-cue`。没有 replayable cue 历史，靠基线和队列位置保证基本顺序。

`LOCAL_CHANNEL_VERSIONS` 还把 `program-cue` 纳入统一的频道版本表，这对校验“某频道是否被协议支持”十分有用。

**本节引用**
- [version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)

### Snapshot Acceptance 详解

#### createSnapshotAcceptanceState

该方法创建初始接受状态。此时还没有确定频道、生产者、最后一个序列号和游标，因此都是 `null`。第一次有效消息会填充这些字段；之后只要频道或生产者改变，就会触发拒绝分支。

#### acceptLocalSnapshot

这是 `acceptSnapshot` 的别名，语义与通用函数完全一致。它适合只想处理 `snapshot` envelope 的业务逻辑，便于类型约束。

#### acceptSnapshot 参数与期望输出

| 参数 | 类型 | 说明 |
|---|---|---|
| `input` | `unknown` | 原始网络或队列数据，不会被假定为合法 |
| `schema` | `SnapshotSchema<TSnapshot>` | 具备 `parse(input): TSnapshot` 的方法，通常由 Zod Schema 包装 |
| `previous` | `SnapshotAcceptanceState` | 可选，默认为全新状态 |

期望返回 `SnapshotAcceptanceResult<TSnapshot>`，它是一个判别联合：

| `kind` | 何时发生 | 是否需要重置 |
|---|---|---|
| `accepted` | Schema 合法、频道未切换、生产者未切换、`channelSeq` 严格递增、`runtimeSeq` 未回退 | 不，可直接推进消费方状态 |
| `ignored` | `channelSeq` 小于等于已接受值，即重复或乱序 | 保持已有状态 |
| `rejected` | Schema 无效、频道变化、生产者变化、`runtimeSeq` 回退 | 通常需要重置会话或重新建立连接 |

#### 返回结构语义

- `reset` 信号描述上游生命周期是否发生变化：`liveSessionChanged`、`programSourceGenerationChanged`、`mapEpochChanged`。
- `accepted` 返回值中的 `state` 是已提交的新状态，调用方应立即使用该状态而非继续传递旧的 `previous`。
- `ignore` 和 `rejected` 都返回原状态，使调用方能够安全地进行错误统计、监控上报和 UI 诊断。

```mermaid
sequenceDiagram
    participant Peer as "数据提供方"
    participant Publisher as "本地频道发布者"
    participant Accepter as "acceptSnapshot"
    participant Consumer as "业务消费者"

    Peer->>Publisher: "发送未知输入"
    Publisher->>Accepter: "acceptLocalSnapshot(input, schema, previous)"
    Accepter->>Accepter: "schema.parse(input)"
    alt Schema 非法
        Accepter-->>Publisher: "rejected(schema-invalid)"
    else 频道切换
        Accepter-->>Publisher: "rejected(channel-changed)"
    else 生产者切换
        Accepter-->>Publisher: "rejected(producer-changed)"
    else channelSeq 非递增
        Accepter-->>Publisher: "ignored(duplicate-or-out-of-order)"
    else runtimeSeq 回退
        Accepter-->>Publisher: "rejected(runtime-seq-regression)"
    else 全部通过
        Accepter-->>Consumer: "accepted(snapshot, state, reset)"
        Consumer-->>Peer: "更新 Cursor 并消费 payload"
    end
```

**图示引用**
- [acceptance.ts:60-160](file://packages/protocol/src/acceptance.ts#L60-L160)

#### Cursor 语义

`SnapshotCursorLike` 表示上游游标，但它是接受层的内联接口，不一定要求实际对象拥有相同属性名。协议还提供一个更严格的 `ProjectionCursor`，用于 `localSnapshotEnvelopeSchema.cursor` 和投影链路校验。

关键约定如下：

| 字段 | 含义 | 迁移注意点 |
|---|---|---|
| `producerInstanceId` | 数据生产者实例 | 一旦改变，旧历史不再可信 |
| `liveSessionId` | 实时会话 | 变化通常会触发现实流程重建 |
| `runtimeSeq` | 运行时序列 | 不允许向前回退 |
| `programSourceGeneration` | 节目数据来源生成号 | 配合 `reset` 信号通知刷新 |
| `programReceiveSequence` | 接收序列 | 可用于下游调试 |
| `mapEpoch` | 地图纪元 | 地图切换时应触发状态重置 |

**本节引用**
- [acceptance.ts:1-175](file://packages/protocol/src/acceptance.ts#L1-L175)
- [shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)

### Program Cue 去重上限与瞬时通道

`PROGRAM_CUE_DEDUPE_MAX = 128` 限制每次 acceptance state 中记录的最近 cue ID 数量。它的作用是：

1. 避免无界增长；
2. 在短时间窗口内拒绝重复 cue；
3. 与 `cue-baseline` 协同工作——收到基线后，`recentCueIds` 清空。

`acceptProgramCue` 的校验链是：

1. 使用 `programCueEnvelopeSchema` 校验；
2. 校验生产者实例；
3. 校验 `channelSeq` 单调性；
4. `cue-baseline` 会重置状态；
5. 如果没有基线或游标，视为“cue 早于基线”而忽略；
6. 游标不一致会拒绝；
7. 已记录的 cue ID 被视为重复。

注意 `createProgramCueAcceptance` 在 `accepted` 和 `ignored` 两种情况下都会使用最新状态，因为 ignored 也可能更新了 `recentCueIds` 或 `lastAcceptedChannelSeq`。这是与 `acceptSnapshot` 封装行为相似的设计：封装方法比裸函数更具防御性。

**本节引用**
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)

### statistics 与 playerStatistics 指标模式

`statistics.ts` 定义了 `metricNumberSchema` 和 `playerStatisticsSchema`。

`metricNumberSchema` 由四个部分构成：

- `value`：有限数值，允许 `null`。
- `basis.source`：`gsi`、`program-events`、`gsi-and-program-events`。
- `basis.window`：计分板、当前回合、已完成观测回合、已完成加当前回合。
- `basis.definition`：计分板计数、KD 比值、ADR、KAST 百分比、影响近似评分、Rating2 近似评分、回合伤害、回合花费金额等。
- `basis.rounds` 与 `basis.coverage`：采样规模与可用程度。
- `reason`：缺失输入、无回合、覆盖不完整、事件不可信、输入无效、除数为零等。

`playerStatisticsSchema` 则把这组指标组织成记分板、已完成回合、含当前回合、当前回合四个维度。新增统计项时应当添加新的 `metricNumberSchema`，而不是在 consumer 里放宽类型。

**本节引用**
- [statistics.ts:1-54](file://packages/protocol/src/statistics.ts#L1-L54)

### broadcastStatsPresentation 字段

`broadcastStatsPresentationSchema` 描述的是“已选择的本地呈现方案”，不是权威广播统计原文。权威数据仍在 `broadcast-stats.js`；该 Schema 的作用是保证前端渲染所需字段确实存在且类型安全。

重要结构包括：

| 字段 | 语义 |
|---|---|
| `schemaVersion` | 固定为 `mizar.broadcast-stats-presentation.v1` |
| `matchId`、`competitionId`、`sourceRevision` | 数据血缘与匹配关联 |
| `sourceGeneratedAt` | 数据生成时间 |
| `teams` | 固定长度为两队的团队元数据 |
| `selectedPlayers` | 参与对比和属性视图的两名玩家 |
| `maps`、`recent`、`lineups` | 地图页、近期比赛和阵容列表 |
| `pistol`、`economy`、`utility` | 手枪局、经济、道具统计 |
| `playerComparison` | Rating、ADR 对比 |
| `playerAttributes` | 火力、突破、残局狙击等七维能力 |

`eligibility` 是贯穿多个分区的字段，表示该项是否可渲染及原因。允许的失败原因包括数据缺失、样本不足、作用域不兼容、数据无效和身份不匹配。

历史页面部分的 `displayMetric` 使用 `null` 表示未知，而不只是省略字段，这使得前端可以在可视化中将“未知”与“零值”区分开。单位枚举覆盖了数字、百分比、每百次、每回合、秒数和计数。

**本节引用**
- [broadcast-stats-presentation.ts:1-70](file://packages/protocol/src/broadcast-stats-presentation.ts#L1-L70)

### diagnostics 导出边界

`diagnostics.ts` 导出诊断契约，但不直接绑定业务流程枚举，以保持诊断独立。

| 导出 | 用途 |
|---|---|
| `DIAGNOSTIC_EVENT_SCHEMA` | 诊断事件 Schema 标识 |
| `DiagnosticProducerKind` | 产生者类别 |
| `DiagnosticEvent` | 统一事件模型 |
| `DiagnosticCoverage` | 可达性与回放统计 |
| `isDiagnosticEvent` | 基本结构守卫 |
| `isDocumentDiagnosticEvent` | 文档交接增强守卫 |
| `DocumentHandoffCoverage` | HTTP 文档交接报告 |

`isDocumentDiagnosticEvent` 比基础检查更严格：它强制文档侧使用 UUID 格式的 `producerRunId`，生成形如 `producerRunId:sequence` 的事件 ID，并对观测时间与记录时间分别进行日期解析。它特别说明这是请求 bounded 交接报告的工具，不是跨文档持久化证明。

**本节引用**
- [diagnostics.ts:1-105](file://packages/protocol/src/diagnostics.ts#L1-L105)

### apps/companion 中的上下游引用场景

#### observation-commit 与本地快照发布

`ProjectionCoordinator` 从 Core 投影出程序、雷达、操作者和辅助四路投影，再通过 `createLocalChannelPublisher` 写入本地协议通道。虽然源码中没有直接调用 `acceptLocalSnapshot`，但它通过 Channel Publisher 把 Schema 与通道 ID 绑定，从而实现“发出什么 Schema，就按哪个 Version 对外承诺”。

这解释了为何 `program-cue-acceptance.ts` 与 `acceptance.ts` 要分开：前者处理瞬态 cue，后者处理带 replay 能力的快照通道。Companion 侧既有常驻的 program/radar/operator/assist，也有临时推送的 program-cue，因此需要在 protocol 层明确分离接受策略。

#### projection-coordinator 与版本常量

`ProjectionCoordinator` 直接从 `@mizar/protocol/version` 引入 `LOCAL_PROTOCOL_VERSION`、`PROGRAM_SCHEMA_VERSION`、`RADAR_SCHEMA_VERSION`、`OPERATOR_SCHEMA_VERSION` 和 `ASSIST_SCHEMA_VERSION`，这说明版本号不是硬编码在业务类里，而是由协议包统一维护。

当 `programSnapshotSchema` 的 schemaVersion 提升时，下游只需升级对应常量；只要 envelope 的向后兼容约定不变，旧消费者仍可继续拒绝非法内容而不崩溃。

**本节引用**
- [projection-coordinator.ts:1-60](file://apps/companion/src/projections/projection-coordinator.ts#L1-L60)

#### series-progress 持久化与检查点恢复

`server.ts` 根据环境变量或默认路径确定 `series-progress.json`，并用 `JsonSeriesProgressCheckpointStore` 包装它。`checkpoint-store.ts` 的 `load` 遵循“待提交优先 → 历史文件 → 根检查点”的顺序，读取失败或结构不符不会抛给调用方，而是走 `onDiagnostic`。

`save` 的关键点是把历史写入完成后才更新当前检查点，从而减少进程崩溃时的中间态污染。`flush` 还会重试未完成写入的记录。

**本节引用**
- [server.ts:30-60](file://apps/companion/src/server.ts#L30-L60)
- [checkpoint-store.ts:60-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L60-L126)

#### map-name 在输出层的用途

`output/projector.ts` 导入 `canonicalizeCs2MapName` 和 `completedSeriesMapForProgram`，随后参与直播快照产出。它把地图名称规范化作为可靠标识的一部分，避免用户输入差异导致同一个物理地图出现在两条不同的持久化路径上。

`output/projector.ts` 中还有一个重要设计：`liveSnapshotBlockedReason` 集中表达“为什么不能发布”。它可以区分缺少绑定、绑定过期、缺少比赛、匹配 ID 不一致、遥测不可用、身份不匹配、不在正式地图内和身份未确认等多种原因。

**本节引用**
- [output/projector.ts:1-100](file://apps/companion/src/output/projector.ts#L1-L100)

### API 参考要点

#### Core 导出方式与误用清单

推荐使用以下方式导入：

- `from '@mizar/core/map-name'` 获取 `canonicalizeCs2MapName`、`cs2MapNamesEqual`。
- `from '@mizar/core/runtime'` 获取 `reduceRuntime`、`createInitialRuntimeState` 和运行时类型。
- `from '@mizar/core/identity'` 获取身份解析、证据与阵容差异。
- `from '@mizar/core/projection'` 获取投影函数和投影产物类型。
- `from '@mizar/core/series-progress'` 获取系列进度状态、归约和检查点。
- `from '@mizar/core/telemetry'` 获取遥测类型。

常见误用如下：

| 误用方式 | 后果 | 正确做法 |
|---|---|---|
| `from '@mizar/core'` 直接获取运行时类型 | 顶层不包含运行时导出 | 改导入对应子路径 |
| 直接 `import ... from './runtime/reducer.js'` | 绕过包的 `exports` 边界，构建和升级风险高 | 使用 `@mizar/core/runtime` |
| 把原始字符串当作持久化键 | 不同大小写和空白会生成多个存储条目 | 先用 `canonicalizeCs2MapName` |
| 用 `cs2MapNamesEqual` 判断单个名称合法性 | 未知地图会因 `null` 被判为不相等 | 单独判断返回值是否为 `null` |
| 跳过 `schema.parse` 直接消费输入 | 损坏数据会导致运行时异常 | 始终经 `acceptSnapshot` |
| 忽略 `reset` 信号 | 地图或数据源切换后状态漂移 | 根据 `reset` 重建视图或连接 |

#### Protocol 常用 API 与错误语义

| API | 入参 | 期望输出 | 错误行为 |
|---|---|---|---|
| `createSnapshotAcceptanceState` | 无 | 空的接受状态 | 不抛错 |
| `acceptLocalSnapshot` | `input`、`schema`、`previous` | accepted / ignored / rejected | 输入非法不抛错，返回 rejected |
| `acceptSnapshot` | `input`、`schema`、`previous` | accepted / ignored / rejected | Schema 抛出的错误被捕获为 rejected |
| `createSnapshotAcceptance` | `schema` | 带内存状态的接受器 | 不修改外部状态，需自行调用 reset |
| `acceptProgramCue` | `input`、`previous` | accepted / ignored / rejected | Schema 非法或游标不一致返回 rejected |
| `createProgramCueAcceptance` | 无 | 带内存状态的 cue 接受器 | ignored 也会推进去重队列 |

向后兼容约定总结为五条：

1. 不要假定任意通道都存在，应先校验通道是否在 `LOCAL_CHANNELS` 内。
2. envelope 中的 `protocolVersion` 应由上层决定握手，不能只看 `schemaVersion`。
3. 遇到 rejected 时必须区分“可忽略的重复”和“需要重置的连接”。
4. 新版本字段应保持可选或由 Schema 提供默认值，而不能移除已存在的必需字段。
5. 诊断和 coverage 应随版本或事实更新，不应用旧版 `null` 掩盖真实问题。

**本节引用**
- [package.json（@mizar/core）:5-46](file://packages/core/package.json#L5-L46)
- [acceptance.ts:60-175](file://packages/protocol/src/acceptance.ts#L60-L175)
- [program-cue-acceptance.ts:1-162](file://packages/protocol/src/program-cue-acceptance.ts#L1-L162)

## 依赖关系分析

```mermaid
graph LR
    Core["@mizar/core"]
    Runtime["@mizar/core/runtime"]
    Identity["@mizar/core/identity"]
    Projection["@mizar/core/projection"]
    Series["@mizar/core/series-progress"]
    Telemetry["@mizar/core/telemetry"]
    MapName["@mizar/core/map-name"]
    Protocol["@@mizar/protocol"]
    App["apps/companion"]

    App --> Runtime
    App --> Identity
    App --> Projection
    App --> Series
    App --> Telemetry
    App --> MapName
    App --> Protocol

    Projection --> Runtime
    Projection --> Identity
    Series --> App
    MapName --> App
    Protocol --> App
```

**图示引用**
- [program-runtime.ts:20-90](file://apps/companion/src/runtime/program-runtime.ts#L20-L90)
- [projection-coordinator.ts:1-60](file://apps/companion/src/projections/projection-coordinator.ts#L1-L60)
- [output/projector.ts:1-40](file://apps/companion/src/output/projector.ts#L1-L40)

依赖方向清晰：

- Companion 同时依赖 Core 的运行时/身份/投影/系列进度类型与 Protocol 的版本、Schema 和 Acceptance。
- Core 内部各模块通过明确的 TypeScript 类型相互引用，并通过 `package.json` 的 `exports` 限制外部可见面。
- Protocol 依赖 Zod，但不依赖业务状态枚举；它只在 `diagnostics.ts` 中用有限的 producer kind 常量保护自己。
- `broadcast-stats-presentation.ts` 依赖 `broadcast-stats.js` 和 `program-scenes.js`，形成“权威统计 + 本地呈现校验”的双结构。

## 性能考量

1. `canonicalizeCs2MapName` 在模块加载时会请求 `@cs2-toolkit/game-data` 快照。它应该在模块顶层执行一次，不要在热点调用路径内重复请求。
2. `cs2MapNamesEqual` 会并行规范化两侧输入。如果需要批量比较，应在调用前做一次规范化后再比较。
3. `PROGRAM_CUE_DEDUPE_MAX` 把去重记录限制在 128 条；调用方不需要自己实现有界环形数组，但要理解重复超过阈值后仍会走去重分支。
4. `acceptSnapshot` 和 `acceptProgramCue` 的 rejection 成本很低，主要用于快速拒绝；真正的昂贵操作应在 `accepted` 分支执行。
5. `JsonSeriesProgressCheckpointStore` 使用串行提交队列，保证历史文件优先于当前检查点落盘。高频写入会被队列吸收，但 `flush` 仍需避免在热路径中同步阻塞。
6. `playerStatisticsSchema` 的 nested object 结构适合单元测试与调试；如果成为极高吞吐量的 hot path，可考虑为只读消费端提供更轻量的预解析视图。

[本节不直接分析具体源码行，因此不附加“本节引用”]

## 故障排查指南

### “地图名一直不相等”

检查是否直接比较了原始字符串。如果一侧来自界面输入，另一侧来自 GSI 或程序事件，应当先经过 `canonicalizeCs2MapName`。如果返回 `null`，说明规范化后的输入为空；如果返回非已知映射 ID，则返回的是标准化后的原始字符串，但仍需用 `cs2MapNamesEqual` 整体判断。

**本节引用**
- [map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [output/projector.ts:1-40](file://apps/companion/src/output/projector.ts#L1-L40)

### “快照不断被 ignored 或 rejected”

请按顺序检查：

1. Schema 校验失败通常是 `schema-invalid`。确认调用方的 `schema.parse` 与实际传入通道一致。
2. `channel-changed` 说明同一条连接上频道发生了变化，通常意味着连接复用不当。
3. `producer-changed` 说明生产者实例切换。此时应关闭旧消费者并重建。
4. `duplicate-or-out-of-order` 表示 `channelSeq` 未严格递增，可能是重放、重试或连接错位。
5. `runtime-seq-regression` 说明 `runtimeSeq` 回退，代表上游时钟或回放状态异常。

**本节引用**
- [acceptance.ts:60-160](file://packages/protocol/src/acceptance.ts#L60-L160)

### “系列进度检查点无法恢复”

读取失败有两种常见原因：

1. 文件不存在时返回 `undefined`，这是预期行为。
2. JSON 解析失败或 `isSeriesProgressCheckpoint` 校验失败时记录 `checkpoint_invalid` 诊断。

写入失败会进入 `writeFailed` 状态并上报 `checkpoint_write_failed`，`flush` 会重试未完成的记录。排查时应查看诊断中的文件系统错误码和写入顺序，而不是假设 save 总是立即生效。

**本节引用**
- [checkpoint-store.ts:60-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L60-L126)

### “诊断事件在网络端丢失或被重复丢弃”

`isDiagnosticEvent` 只做最小契约检查；`isDocumentDiagnosticEvent` 还要求文档侧的 `producerRunId` 是 UUID、事件 ID 是 `producerRunId:sequence`，并校验观测时间和记录时间是有效 ISO 时间。如果事件不符合文档交接约束，就会被判定为不符合，但不能仅凭它断定事件体完全合法。

**本节引用**
- [diagnostics.ts:1-105](file://packages/protocol/src/diagnostics.ts#L1-L105)

## 结论

`@mizar/core` 和 `@mizar/protocol` 的共同目标是让 Mizar 的多进程边界变得可测试、可诊断且可控地演进。

Core 提供了真实状态的契约边界：运行时归约、身份解析、投影结果、系列进度和地图名称规范化。它把持久化和网络传输交给上层实现，但明确要求外部调用方通过 `exports` 中的子路径访问。

Protocol 提供了传输契约和状态机的安全边界：版本号、通道、cursor、Schema、诊断以及两套 Acceptance。Snapshot Acceptance 的价值不是阻止所有错误，而是让每种错误变成明确的 `accepted`、`ignored` 或 `rejected`，并附带足够的上下文来判断是否需要重启连接或重建视图。

对于初学者，可以先记住三点：

1. 永远通过显式子路径导入 Core 的功能。
2. 所有远程输入必须先经 Schema 和 Acceptance。
3. 每次 accepted 都要更新接受状态，并根据 reset 信号处理数据源切换。

对于高级开发者，协议迁移应以 `version.ts` 中的常量为中心：升级 `PROGRAM_SCHEMA_VERSION`、`RADAR_SCHEMA_VERSION` 等，扩展 Zod Schema 而不是破坏既有字段；对瞬态 cue 使用单独的 `PROGRAM_CUE_DEDUPE_MAX` 预算；用 `diagnostics.ts` 的覆盖信息追踪新旧数据源切换的影响；并在 Companion 的 projection coordinator 和 snapshot projector 中保持 schemaVersion、cursor 与通道的一致性。