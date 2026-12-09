# 可靠事件出队（Outbox）与序列化缓存

<cite>
**本文档引用的文件**
- [projector.ts](file://apps/companion/src/output/projector.ts)
- [reliable-outbox.ts](file://apps/companion/src/output/reliable-outbox.ts)
- [outbox-codec.ts](file://apps/companion/src/output/outbox-codec.ts)
- [outbox-repository.ts](file://apps/companion/src/output/outbox-repository.ts)
- [reliable-delivery.ts](file://apps/companion/src/output/reliable-delivery.ts)
- [service.ts](file://apps/companion/src/output/service.ts)
- [website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts)
- [business-journal.ts](file://apps/companion/src/support/business-journal.ts)
- [output.ts](file://packages/protocol/src/output.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与职责边界](#项目结构与职责边界)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [投影到可靠事件的构造流程](#投影到可靠事件的构造流程)
6. [SQLite 磁盘队列与状态机](#sqlite-磁盘队列与状态机)
7. [网络投递、回退目标与前端再水合](#网络投递回退目标与前端再水合)
8. [依赖关系分析](#依赖关系分析)
9. [性能与批处理特征](#性能与批处理特征)
10. [故障排查](#故障排查)
11. [结论](#结论)

## 引言

可靠事件子系统负责把实时比赛投影转换为可持久化、可重试、幂等的前端可靠事件，并在后端失败时继续投递。完整链路从 `ProgramRuntime` 的 `reduce` 触发投影更新开始，进入输出服务的 `afterRuntimeMutation` 钩子，由投影器生成 `ReliableEventV2`，再由 `ReliableOutbox` 持久化为 SQLite 记录；后台定时任务调用 `flushOutbox`，通过 `sink.send` 将事件发送到远端连接或离线回退目标，最后由前端接收并再水合。

该设计把“计算”和“投递”解耦：即使网络不可用，事件仍保存在本地数据库中，服务重启后由 `start()` 恢复加载，并在下一个定时周期内重放。

[无需来源，本节为总体说明]

## 项目结构与职责边界

```mermaid
graph TB
    subgraph "输入层"
      Program["ProgramRuntime reduce"]
      Projection["ProjectionBundle"]
      Binding["MatchContextBinding"]
    end

    subgraph "输出层"
      Service["OutputService"]
      Projector["projectLiveSnapshotV1<br/>buildReliableEventV2"]
      Outbox["ReliableOutbox"]
      Repo["OutboxRepository"]
      Journal["BusinessJournal"]
    end

    subgraph "投递层"
      Sink["ReliableEventSink"]
      Connection["RivalHubConnection"]
      Offline["可选可靠发送回退目标"]
      Frontend["前端页面"]
    end

    Program --> Service
    Projection --> Service
    Binding --> Service
    Service --> Projector
    Projector --> Service
    Service --> Outbox
    Outbox --> Repo
    Outbox --> Journal
    Outbox --> Sink
    Sink --> Connection
    Sink --> Offline
    Connection --> Frontend
    Offline --> Frontend
```

**图表来源**
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [projector.ts:1-200](file://apps/companion/src/output/projector.ts#L1-L200)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [outbox-repository.ts:1-200](file://apps/companion/src/output/outbox-repository.ts#L1-L200)
- [website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)

职责划分如下：

| 模块 | 主要职责 |
|---|---|
| `projector.ts` | 投影合法性检查、LiveSnapshotV1 构建、MapRosterSnapshot 提取、可靠事件 V2 组合与幂等键哈希 |
| `reliable-outbox.ts` | 出队生命周期、延迟重试、保留策略、诊断日志与业务日志桥接 |
| `outbox-repository.ts` | SQLite WAL 存储、幂等插入、批读取、接受/拒绝/重试/过期标记及旧数据迁移 |
| `reliable-delivery.ts` | 统一结果类型与超时常量 |
| `service.ts` | 订阅运行时、维护 map roster 缓存、调度批量 flush、决定是否入队 |
| `website-lifecycle.ts` | 决定使用 RivalHub 直发还是离线 sink、解析 outbox 配置、注册业务证据 |
| `business-journal.ts` | 记录可靠事件的生命周期与恢复原因 |
| `packages/protocol/src/output.ts` | 定义 `ReliableEventV2`、`ReliableEventKindV2` 与校验 |

**小节来源**
- [service.ts:1-140](file://apps/companion/src/output/service.ts#L1-L140)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [outbox-codec.ts:1-14](file://apps/companion/src/output/outbox-codec.ts#L1-L14)
- [outbox-repository.ts:1-200](file://apps/companion/src/output/outbox-repository.ts#L1-L200)
- [website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)
- [output.ts:335-370](file://packages/protocol/src/output.ts#L335-L370)

## 核心组件

### `projectLiveSnapshotV1` 与 `LiveProjectionInput`

`LiveProjectionInput` 是一个选择性投影聚合接口，只包含发布快照所需的字段：

| 字段 | 含义 |
|---|---|
| `program` | 比赛程序状态、光标、地图、队伍、玩家、炸弹、时钟等运行态 |
| `radar` | 雷达帧游标、地图名、遥测新鲜度、身份状态以及玩家位 |
| `operator` | 选手名单进度、系列赛映射、身份信息 |
| `identity` | 全局身份状态 |
| `telemetryEligibleForMatch` | 当前遥测是否可用于该比赛 |

`projectLiveSnapshotV1` 首先执行可用性判断，然后在满足条件时产出 `mizar.live-snapshot.v1` 快照对象，并用 `parseLiveSnapshotV1` 再次做协议校验。若任一守卫不通过，函数返回 `null`。

**小节来源**
- [projector.ts:1-60](file://apps/companion/src/output/projector.ts#L1-L60)
- [projector.ts:60-245](file://apps/companion/src/output/projector.ts#L60-L245)

### 逐条快照守卫语义

`liveSnapshotBlockedReason` 的顺序决定了短路决策：

| 顺序 | 守卫 | 返回值 | 语义 |
|---|---|---|---|
| 1 | `!binding` | `binding_missing` | 还没有可用比赛上下文绑定 |
| 2 | binding.freshness 不是 `fresh` | `binding_stale` | 比赛上下文尚未刷新 |
| 3 | `context.competition === null` | `competition_missing` | 绑定没有赛事信息 |
| 4 | `program.match?.matchId !== context.matchId` | `snapshot_match_mismatch` | 当前比赛与绑定不一致 |
| 5 | `program.status.telemetry` 不是 `fresh` | `telemetry_unavailable` 或 `telemetry_stale` | 遥测不可用或已过旧 |
| 6 | `program.status.identity === 'mismatch'` | `identity_mismatch` | 身份出现明显冲突 |
| 7 | `!telemetryEligibleForMatch` | `telemetry_unavailable` | 本轮不能使用该遥测源 |
| 8 | `program.status.context !== 'fresh'` | `context_stale` | 上下文未处于新鲜态 |
| 9 | 非正式地图或未对齐 | `outside_formal_map` | 不在当前生效地图、地图阶段不是 live 或 intermission，或轮次/世代不对齐 |
| 10 | 身份未匹配且不是仅名单差异 | `identity_unconfirmed` | 选手尚未确认匹配 |

只有全部通过才返回 `null`，表示快照可发布。

**小节来源**
- [projector.ts:14-78](file://apps/companion/src/output/projector.ts#L14-L78)

### RadarFrame 对齐条件

快照中的雷达数据只有在以下条件同时满足时才被投射：

| 对齐字段 | 比较目标 |
|---|---|
| `producerInstanceId` | `program.cursor.producerInstanceId` |
| `liveSessionId` | `program.cursor.liveSessionId` |
| `mapName` | `program.map.name` |
| `telemetryFreshness` | 必须是 `fresh` |
| `identityState` | 不能是 `mismatch` |
| `programSourceGeneration` | `radar.cursor.programSourceGeneration` 必须等于 `program.cursor.programSourceGeneration` |
| `mapEpoch` | `radar.cursor.mapEpoch` 必须等于 `program.cursor.mapEpoch` |
| `programReceiveSequence` | `radar.cursor.programReceiveSequence` 必须等于 `program.cursor.programReceiveSequence` |

如果任意一条不一致，则不使用 `projectPublicRadarFrame` 的结果，公开雷达字段置空。随后再用 `publicRadarV1Schema.safeParse` 进行最终验证，成功值记入 `radarCurrent`，用于对外声明雷达能力。

当雷达可用时，代码还会基于 `program.players` 中证据为 `canonical` 的玩家填充 `canonicalPlayerId`，确保客户端得到稳定的选手标识。

**小节来源**
- [projector.ts:79-165](file://apps/companion/src/output/projector.ts#L79-L165)
- [projector.ts:165-200](file://apps/companion/src/output/projector.ts#L165-L200)

### mismatch 场景下的降级

在 mismatch 条件下存在两条不同路径：

1. `liveSnapshotBlockedReason` 检测到 `identity_mismatch` 时直接阻止快照发布。
2. 快照整体未被打断但存在 `hasLineupMismatchOnly` 差异时，快照的 `capability.lineupMismatchOnly` 会被设置为 true；对于身份未完全匹配的选手，其 `identityEvidence` 可能降级为 `observed`，从而允许客户端仍能渲染画面，只是身份完整性下降。
3. 在 map ended 构建中，如果只有 lineup 差异且符合 “display only” 条件，`map_ended` 会从 `sideMapping` 推导 `scoreCT / scoreT`，而不是完全放弃结果。

这意味着 mismatch 并不总是让输出崩溃，而是根据数据来源完整性选择降级视图。

**小节来源**
- [projector.ts:14-78](file://apps/companion/src/output/projector.ts#L14-L78)
- [projector.ts:165-245](file://apps/companion/src/output/projector.ts#L165-L245)
- [projector.ts:340-446](file://apps/companion/src/output/projector.ts#L340-L446)

### `ReliableEventV2` 的 kind 与 payload

`ReliableEventV2` 来自协议层，目前以判别联合形式支持三个 kind：

| kind | required payload |
|---|---|
| `match_started` | `lineupSteam64`，最多 10 个 Steam64 字符串 |
| `map_started` | `lineupSteam64`，最多 10 个 Steam64 字符串 |
| `map_ended` | `scoreA`、`scoreB`、`scoreCT`、`scoreT`、最多 10 个 `lineupSteam64`，可选最多 10 个玩家详情 |

基础结构包含 `schemaVersion`、`idempotencyKey`、`kind`、`observedAt`、`matchId`、`competitionId`、`entryAId`、`entryBId`、`mapId`、`mapName` 和 `session`。`session` 携带 `producerInstanceId`、`liveSessionId`、`authorityRevision`。

需要注意的是，虽然文档目标提到“kind 全集”，当前实现中并非任意 kind 都能产生有效事件：`map_changed` 等 kind 不会由 `buildReliableEventV2` 的 switch 分支生成，因此不会作为可靠事件进入出队流程。

**小节来源**
- [output.ts:335-370](file://packages/protocol/src/output.ts#L335-L370)

### `buildRelativeEventV2` 的事件组装逻辑

实际命名为 `buildReliableEventV2`，其构造步骤如下：

1. 检查 binding 是否存在、是否为 `online`、是否有 competition、是否与当前 matchId 一致，以及 `identity` 不为 `mismatch`。
2. 对非 `map_ended` 事件要求 binding freshness、context 和 telemetry 均为 fresh。
3. 要求 `cursor.liveSessionId` 非空。
4. 根据 `hasLineupMismatchOnly` 计算显示优先路径。
5. `map_ended` 优先使用已知的比分来源；若无比分则直接丢弃该事件。
6. 非 `map_ended` 事件必须有可计划的下一张地图。
7. 根据数据来源选择 `mapId` 与 `mapName`。
8. 同图时使用 `extractMapRosterSnapshot` 提取 player snapshot；非同图时使用空的 `lineupSteam64` 与 `players`。
9. 按 kind 填充 payload，其中 `map_ended` 会给出 `scoreA / scoreB / scoreCT / scoreT`，并按 `sideMapping` 把分数对应到 CT/T 侧。
10. 使用 `sha256` 对 kind、matchId、`producerInstanceId`、`liveSessionId`、`authorityRevision`、`mapEpoch`、`mapId`、`mapName` 与 `payloadCore` 生成幂等键。
11. 构造 `session` 和基础字段后，交由 `parseReliableEventV2` 做最终结构校验。

`observedAt` 来自运行时遥测接收时间或第一次 transition 的时间戳；`authorityRevision` 来自 exactSource 提供的权威 revision。

**小节来源**
- [projector.ts:340-446](file://apps/companion/src/output/projector.ts#L340-L446)
- [service.ts:120-210](file://apps/companion/src/output/service.ts#L120-L210)

### `MapRosterSnapshot` 的数据来源

`MapRosterSnapshot` 包括：

| 字段 | 获取方式 |
|---|---|
| `lineupSteam64` | 取 `lineupEvidence` 为 `current` 且 sourcePlayerId 符合 17 位数字格式的选手前 10 个 steam64 编号 |
| `players` | 取 same evidence 的选手前 10 项，含 `sourcePlayerId`、`canonicalPlayerId`、kill/assist/death |
| `scoreCT` / `scoreT` | 仅在 `program.map.score.ct` 和 `.t` 均非空时注入 |

`entrantsRelativeMapResult` 使用 `completedSeriesMapForProgram(bundle.program)` 获取 `mapId`、`mapName` 和 `finalScore.a/b`；若没有已完成比分，则 `map_ended` 会被拒绝。因此 `completedSeriesMapForProgram` 提供系列赛相对结果，而选手明细来自 `bundle.program.players`，比分最终也可能由 `sideMapping` 映射得到。

**小节来源**
- [projector.ts:180-260](file://apps/companion/src/output/projector.ts#L180-L260)
- [projector.ts:260-340](file://apps/companion/src/output/projector.ts#L260-L340)

## 架构总览

```mermaid
flowchart TD
    A["ProgramRuntime reduce"] --> B["afterRuntimeMutation"]
    B --> C["offerLive"]
    C --> D["updateMapRosterCache"]
    D --> E["enqueueConfirmedMapEnded"]
    B --> F{"是否适合入队"}
    F -->|否| X["结束本轮更新"]
    F -->|是| G["captureSource"]
    G --> H["buildReliableEventV2"]
    H --> I["outbox.enqueue"]
    I --> J["SQLite 幂等写入"]
    J --> K["记录 queued 业务日志"]
    L["定时任务 flushOutbox"] --> M["loadDuePending"]
    M --> N{"超过保留时间?"}
    N -->|是| O["markExpired + expired 日志"]
    N -->|否| P["sink.send"]
    P --> Q{"accepted?"}
    Q -->|是| R["markAccepted"]
    Q -->|否| S{"retry 或 rejected?"}
    S -->|retry| T["markRetry 指数退避"]
    S -->|rejected| U["markRejected"]
```

**图表来源**
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [outbox-repository.ts:201-272](file://apps/companion/src/output/outbox-repository.ts#L201-L272)

## 投影到可靠事件的构造流程

### 真实调用序列

```mermaid
sequenceDiagram
    participant Runtime as "ProgramRuntime.reduce"
    participant Service as "OutputService"
    participant Projector as "buildReliableEventV2"
    participant Outbox as "ReliableOutbox"
    participant Repo as "OutboxRepository"
    participant Sink as "ReliableEventSink"
    participant Frontend as "前端"

    Runtime->>Service: "afterRuntimeMutation(result, bundle)"
    Service->>Service: "updateMapRosterCache"
    Service->>Service: "enqueueConfirmedMapEnded"
    Service->>Service: "captureSource"
    Service->>Projector: "buildReliableEventV2(kind, bundle, binding, observedAt, authorityRevision)"
    Projector-->>Service: "ReliableEventV2"
    Service->>Outbox: "enqueue(event, now)"
    Outbox->>Repo: "insert(valid, nowIso)"
    Repo-->>Outbox: "true"
    Outbox->>Outbox: "记录 queued 业务日志"
    Service->>Service: "flushOutbox()"
    Service->>Outbox: "flush(sink, now)"
    Outbox->>Repo: "listDuePending(nowIso)"
    Repo-->>Outbox: "待处理记录"
    Outbox->>Sink: "send(event, signal)"
    Sink->>Frontend: "前端 receiveReliableEvent"
    Sink-->>Outbox: "accepted / retry / rejected"
    Outbox->>Repo: "markAccepted / markRetry / markRejected"
```

**图表来源**
- [service.ts:95-210](file://apps/companion/src/output/service.ts#L95-L210)
- [projector.ts:340-446](file://apps/companion/src/output/projector.ts#L340-L446)
- [reliable-outbox.ts:60-169](file://apps/companion/src/output/reliable-outbox.ts#L60-L169)
- [website-lifecycle.ts:88-136](file://apps/companion/src/output/website-lifecycle.ts#L88-L136)

### `OutputService.afterRuntimeMutation`

该方法是整条链路的调度入口。它保存最新 projection 与 binding，刷新 map roster 缓存，记录已确认的 map ended，然后：

1. 若已关闭、隔离或 outbox 未就绪，则跳过出队。
2. 通过 `isEligibleForStartEnqueue` 决定是否允许启动类事件。
3. 通过 `captureSource` 选择权威数据源。
4. 根据 match、`producerInstanceId`、`liveSessionId`、`authorityRevision` 生成唯一作用域，避免相同比赛在同一权威会话重复发送 `match_started`。
5. 根据 `lastMatchStartedScope` 和 `lastMapStartedScope` 去重。
6. 调用 `enqueueKind` 构造并 enqueue `match_started` 或 `map_started`。
7. 最后调用 `void this.flushOutbox()` 立即尝试投递，而不必等待 2 秒定时器。

**小节来源**
- [service.ts:120-210](file://apps/companion/src/output/service.ts#L120-L210)

## SQLite 磁盘队列与状态机

### `ReliableOutboxRecord` 结构

| 字段 | 含义 |
|---|---|
| `event` | 已解析的 `ReliableEventV2` |
| `status` | `pending`、`accepted`、`rejected`、`expired` |
| `attempts` | 已尝试次数 |
| `nextAttemptAt` | 下一次尝试时间戳 |
| `createdAt` | 首次持久化时间 |
| `updatedAt` | 最近状态变更时间 |
| `lastError` | 最近错误文本 |

**小节来源**
- [outbox-codec.ts:1-14](file://apps/companion/src/output/outbox-codec.ts#L1-L14)

### 幂等键生成规则

幂等键来自 `buildReliableEventV2`，输入键为：

| 字段 | 是否参与 |
|---|---|
| `kind` | 是 |
| `matchId` | 是 |
| `producerInstanceId` | 是 |
| `liveSessionId` | 是 |
| `authorityRevision` | 非 `map_ended` 时参与 |
| `mapEpoch` | `map_started` 时参与 |
| `mapId` | 是 |
| `mapName` | 是 |
| `payloadCore` | 是 |

`payloadCore` 对 `map_ended` 包含 `scoreA / scoreB / scoreCT / scoreT`，其他 kind 为空对象。同一 `idempotencyKey` 只会通过 SQLite `INSERT OR IGNORE` 插入一次。这既保证了应用层幂等，也保留了数据库约束幂等。

**小节来源**
- [projector.ts:420-446](file://apps/companion/src/output/projector.ts#L420-L446)
- [outbox-repository.ts:198-210](file://apps/companion/src/output/outbox-repository.ts#L198-L210)

### `enqueue`

`enqueue` 依次执行：

1. 若 repository 未加载或 outbox 已关闭，返回 `false`。
2. 用 `parseReliableEventV2` 做最终协议校验，非法事件不会进入 SQLite。
3. 调用 `repo.insert`，失败返回 `false`。
4. 插入成功后记录 `queued` 业务日志。

该方法返回布尔值而非抛错，因此上层应将其视为软信号；不过 `service.ts` 中调用方捕获了异常，以防 JSON 解析或数据库异常影响主线程。

**小节来源**
- [reliable-outbox.ts:52-75](file://apps/companion/src/output/reliable-outbox.ts#L52-L75)

### `load` 与 `isReady`

`load` 使用 promise 合并打开过程，避免并发多次打开 SQLite。`OutboxRepository.open` 会：

1. 创建数据库目录。
2. 以 `DatabaseSync` 打开 `{filePath}.sqlite`。
3. 尝试把权限改为 `0o600`，失败时被忽略。
4. 开启 WAL 模式并设置 `busy_timeout = 5000`。
5. 建表 `outbox_events_v2`，包含 `idempotency_key` 主键、索引 `(status, next_attempt_at, created_at)`。
6. 清理 30 天前已结束的 accepted、rejected、expired 记录。
7. 执行旧版 map ended 数据迁移。
8. 删除历史 pending/metadata 旧格式记录。

`isReady()` 只在 repository 非空且未关闭时返回 `true`。

**小节来源**
- [reliable-outbox.ts:36-52](file://apps/companion/src/output/reliable-outbox.ts#L36-L52)
- [outbox-repository.ts:164-200](file://apps/companion/src/output/outbox-repository.ts#L164-L200)

### `load`/`flush` 的批处理语义

- `flush(sink, now)` 是单飞 promise：多个并发 `flush` 会复用同一个 `runFlush` 任务。
- `runFlush` 使用 `repo.listDuePending(nowIso)` 查询所有 `status = 'pending'` 且 `nextAttemptAt <= nowIso` 的记录，默认排序是 `created_at ASC`，默认最大读取 64 条。
- 每条记录先判断保留时间：
  - `map_ended` 保留 7 天。
  - 其他事件保留 24 小时。
  - 超时后标记为 `expired`，不再重试。
- 发送使用统一的 `RELIABLE_SEND_TIMEOUT_MS = 5000` 毫秒超时。
- 发送结果分三态：

| 结果 | 操作 |
|---|---|
| `accepted` | `attempts + 1`，写入 note；如 `needs_attention` 触发诊断 |
| `rejected` | `attempts + 1`，记录 lastError |
| `retry` | 计算指数退避上限为 60 秒，最小间隔从 1 秒起步，按 `2^min(attempts,6)` 递增 |

失败 catch 会把任何异常转为 `retry`，避免单个损坏事件中断整个批。

**小节来源**
- [reliable-outbox.ts:76-169](file://apps/companion/src/output/reliable-outbox.ts#L76-L169)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)

### 状态机

```mermaid
stateDiagram-v2
    [*] --> pending : "enqueue"
    pending --> expired : "超出 24 小时或 7 天保留"
    pending --> accepted : "sink.send 返回 accepted"
    pending --> rejected : "sink.send 返回 rejected"
    pending --> retry : "sink.send 抛错或返回 retry"
    retry --> pending : "nextAttemptAt 到来"
    accepted --> [*]
    rejected --> [*]
    expired --> [*]
```

**图表来源**
- [outbox-repository.ts:211-272](file://apps/companion/src/output/outbox-repository.ts#L211-L272)
- [reliable-outbox.ts:76-169](file://apps/companion/src/output/reliable-outbox.ts#L76-L169)

### `getReliableRecords` 的读取路径

`OutputService.getReliableRecords` 转发到 `outbox.records(limit)`。它要求 repository 已加载且未关闭，否则返回空数组；否则使用 `repo.listRecent(100)` 返回最近 100 条记录。网站初始化阶段会在 `onReady` 中遍历这些记录并以 `restored` 原因写入 business journal。

需要注意的是，`OutputService` 的公开 API 暴露的是 `getReliableRecords`，而 `ReliableOutbox` 暴露的是 `records`；外部恢复主要通过 service 包装，或在 `website-lifecycle.ts` 中显式获取实例记录。

**小节来源**
- [service.ts:1-80](file://apps/companion/src/output/service.ts#L1-L80)
- [reliable-outbox.ts:144-150](file://apps/companion/src/output/reliable-outbox.ts#L144-L150)
- [website-lifecycle.ts:155-192](file://apps/companion/src/output/website-lifecycle.ts#L155-L192)

## 网络投递、回退目标与前端再水合

### 配置项

| 配置项 | 类型 | 作用 |
|---|---|---|
| `reliableOutboxPath` | `string \| undefined` | 非空时才创建 `ReliableOutbox`；为空则完全跳过磁盘队列 |
| `reliableSink` | `OutputServiceOptions['sink']` | RivalHub 连接缺失时的离线可靠发送目标 |
| `exactSource` | `(terminal?: boolean) => ExactSource \| undefined` | 由 rivalhub-source 决定的权威数据源 |
| `outboxLoadError` | callback | SQLite 打开失败的诊断回调 |

`server.ts` 默认把 outbox 路径设为 capture 目录下级的 `reliable-outbox.json` 对应的 sqlite 文件。`createWebsiteOutput` 在未提供 `reliableOutboxPath` 时让 `outbox` 保持 `undefined`，此时 `OutputService.start` 不会启动 flush 定时器。

**小节来源**
- [website-lifecycle.ts:56-140](file://apps/companion/src/output/website-lifecycle.ts#L56-L140)
- [app-options.ts:52-53](file://apps/companion/src/app-options.ts#L52-L53)

### `useRivalHubLive` 与直发路径

`useRivalHubLive(matchId)` 判定条件：

1. `connection.view().paired` 为真。
2. `binding.origin === 'online'`。
3. `binding.context.matchId === matchId`。

在该分支下，Snapshot 走 `connection.sendLive(snapshot)`，而可靠事件走 `connection.sendReliableV2(event, signal)`。这使在线对战伙伴可以零延迟收到事件，不需要经过本地 SQLite 队列。

在非 paired 或非 online 绑定情况下：

- 可靠事件仍然尝试 `options.reliableSink.send`；若也没有 sink，则返回 `{ status: 'retry', error: 'sink_unavailable' }`。
- Snapshot 尝试 `options.liveSink.send`，同样可退化解决。

这解释了“跨源请求可能被浏览器拦截”的原因：当 `paired` 为假或比赛来源不符合 online 条件时，网页端可能无法直接建立稳定连接，需要依赖离线 sink 或其他 delivery 通道。

**小节来源**
- [website-lifecycle.ts:56-140](file://apps/companion/src/output/website-lifecycle.ts#L56-L140)

### `afterRuntimeMutation → captureSource → buildReliableEventV2 → enqueue → flushOutbox → sink.send → rehydrate`

`captureSource` 由 `OutputService.captureSource` 提供，优先使用 options.exactSource，若为空则回退到 `binding.source`。

`buildReliableEventV2` 返回 `null` 的情况包括：

- binding 不存在、不是 `online`、无 competition。
- matchId 不一致。
- identity 为 `mismatch`。
- 非 map ended 的 freshness 或 telemetry 非 fresh。
- `liveSessionId` 为空。
- map ended 没有比分来源。
- 非 map ended 但没有 planned map。

这些快速失败可以避免无用事件占用 outbox。

**小节来源**
- [service.ts:290-320](file://apps/companion/src/output/service.ts#L290-L320)
- [projector.ts:340-446](file://apps/companion/src/output/projector.ts#L340-L446)

## 依赖关系分析

```mermaid
classDiagram
    class OutputService {
        -bundle
        -binding
        -timer
        -mapRosterCache
        -outbox
        -sink
        +setBinding(binding)
        +setCurrent(bundle, binding)
        +afterRuntimeMutation(result, bundle, binding)
        +flushOutbox()
        +start()
        +getReliableRecords()
    }

    class ReliableOutbox {
        -repo
        -loading
        -flushing
        +load()
        +isReady()
        +enqueue(event, now)
        +flush(sink, now)
        +records(limit)
        +close()
    }

    class OutboxRepository {
        +open(dbPath)
        +insert(event, nowIso)
        +listDuePending(nowIso, limit)
        +listRecent(limit)
        +markAccepted(key, nowIso, warning)
        +markRetry(key, attempts, nextAttemptAt, nowIso, error)
        +markRejected(key, nowIso, error)
        +markExpired(key, nowIso)
        +close()
    }

    class Projector {
        +liveSnapshotBlockedReason(bundle, binding)
        +projectLiveSnapshotV1(input)
        +extractMapRosterSnapshot(bundle)
        +plannedMapForStart(program, binding)
        +buildReliableEventV2(input)
    }

    class BusinessJournal {
        +runtime(...)
        +reliable(record, reason)
        +flush()
    }

    OutputService --> Projector : "构造事件与快照"
    OutputService --> ReliableOutbox : "enqueue/flush"
    ReliableOutbox --> OutboxRepository : "SQL 读写"
    ReliableOutbox --> BusinessJournal : "业务日志"
    OutputService --> BusinessJournal : "恢复时写入"
```

**图表来源**
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [outbox-repository.ts:1-200](file://apps/companion/src/output/outbox-repository.ts#L1-L200)
- [projector.ts:1-446](file://apps/companion/src/output/projector.ts#L1-L446)
- [business-journal.ts:180-240](file://apps/companion/src/support/business-journal.ts#L180-L240)

耦合关系总结：

- `OutputService` 是编排者，但不直接了解 SQLite 结构。
- `ReliableOutbox` 封装生命周期、重试与日志桥接。
- `OutboxRepository` 是唯一接触 SQL 结构的组件。
- `projector.ts` 同时服务于 LiveSnapshotV1 与 ReliableEventV2。
- `BusinessJournal` 是只读观察层，不能替代 outbox 的重试语义。

**小节来源**
- [service.ts:1-140](file://apps/companion/src/output/service.ts#L1-L140)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [business-journal.ts:1-301](file://apps/companion/src/support/business-journal.ts#L1-L301)

## 性能与批处理特征

- `OutboxRepository.open` 采用 SQLite WAL 模式与 `busy_timeout = 5000`，减少写入争用。
- `listDuePending` 默认每次最多拉取 64 条，按创建时间升序处理。
- `flush` 内部有单飞 promise，同一时刻只有一个 batch 在执行。
- 指数退避上限为 60 秒，初始 1 秒，增长按 `2^min(attempts, 6)`。
- `OUTPUT_SERVICE_OPTIONS.now` 允许测试覆盖确定性时间行为。
- 每 2 秒通过 `setInterval` 触发一次 `flushOutbox`，并且 `afterRuntimeMutation` 也会主动触发一次。
- 自动清理 30 天前已终结的 accepted、rejected、expired 行，防止长期膨胀。
- `ReliableSendTimeout` 为 5000 毫秒，避免单次发送阻塞整个批。

建议关注 `map_ended` 的 7 天保留时间与 `batch size = 64` 的组合：在高并发比赛中，若网络持续失败，内存中会持续持有更多记录直到被保留策略和定期清理回收。

[无需来源，本节为通用性能说明]

## 故障排查

### 事件幂等键冲突导致重复投递

幂等键依赖于 `kind`、`matchId`、`producerInstanceId`、`liveSessionId`、`authorityRevision`（非 `map_ended`）、`mapEpoch`（`map_started`）、`mapId`、`mapName` 和 `payloadCore`。若上游发生 session 切换却保留了旧 `liveSessionId`，或 `payloadCore` 变化很小，可能出现预期之外的重复行为；反之，若 `mapId` 或 `mapName` 因规范化的 `canonicalizeCs2MapName` 不同而产生差异，可能导致预期外的新增记录。

排查建议：

1. 核对 event.kind、matchId、mapId、mapName。
2. 检查 cursor 中 producerInstanceId 与 liveSessionId 是否随进程或游戏会话变化。
3. 对比 payloadCore 中的 scoreCT/scoreT 是否发生变化。
4. 观察数据库中是否出现相同 idempotencyKey 多条 attempted 记录——理论上不应出现，若出现需检查 `OutboxRepository.open` 是否被多点初始化。

**小节来源**
- [projector.ts:420-446](file://apps/companion/src/output/projector.ts#L420-L446)
- [outbox-repository.ts:198-210](file://apps/companion/src/output/outbox-repository.ts#L198-L210)

### `session.authorityRevision` 不一致导致 rejected

`authorityRevision` 来自 `exactSource`，并通过 `session.authorityRevision` 传到底层。若前端期望的 revision 与实际发送 revision 不一致，底层 sink 会返回 `rejected`，进而被 `ReliableOutbox.runFlush` 记录为 `rejected`，并附加 `lastError`。

恢复要点：

- `reject` 会增加 attempts，但不会自动重建事件。
- 若上游权威数据刷新后 need new events，应由 `OutputService.afterRuntimeMutation` 重新触发 `match_started` 或 `map_started` 构造。
- 检查 `ExactSource` 是否返回 `undefined`，此时 `captureSource` 回退到 binding 的原始 source，可能产生不同的 revision。

**小节来源**
- [service.ts:200-220](file://apps/companion/src/output/service.ts#L200-L220)
- [service.ts:290-320](file://apps/companion/src/output/service.ts#L290-L320)
- [reliable-outbox.ts:100-144](file://apps/companion/src/output/reliable-outbox.ts#L100-L144)

### outbox load 失败后业务日志未恢复

`OutputService.start()` 中 `outbox.load()` 失败只会设置 `outboxLoadFailed`，并调用 `onOutboxLoadError`。由于 `isReady()` 返回 false，flush 定时器也不会启动。

若在 `afterRuntimeMutation` 时 outbox 未就绪，新事件不会被持久化。恢复方式：

1. 查看 `onOutboxError` 日志中的 `outbox_local_error`。
2. 修复 SQLite 文件后重启服务。
3. `restart` 后会再次执行 `load`。
4. 初始化成功后由 website 生命周期在 `onReady` 中遍历 `getReliableRecords()` 并以 `restored` 原因写进 business journal。
5. 若 business journal 本身也未就绪，会通过 `createBusinessJournal` 的 failure callback 写出诊断日志。

需要注意：`onReady` 只会在 fastify 完成后调用一次，因此服务重启期间的 outbox 数据必须在下次 `onReady` 中完成恢复。

**小节来源**
- [service.ts:60-90](file://apps/companion/src/output/service.ts#L60-L90)
- [website-lifecycle.ts:155-192](file://apps/companion/src/output/website-lifecycle.ts#L155-L192)
- [business-journal.ts:260-301](file://apps/companion/src/support/business-journal.ts#L260-L301)

### 跨源请求被浏览器拦截

如果 `connection.paired` 为假、binding origin 不是 online、或当前 binding 不属于目标 matchId，网页端不会走 `sendReliableV2` / `sendLive`。此时：

- 可靠事件尝试 `options.reliableSink.send`。
- Snapshot 尝试 `options.liveSink.send`。
- 如果两者都为 undefined，可靠事件最终返回 `retry`，snapshot 直接 resolve，可能造成前端认为投递成功但实际上没有到达下游。

排查时应重点确认：

1. `RivalHubConnection.view().paired` 是否正确。
2. `binding.origin` 是否为 `online`。
3. `binding.context.matchId` 是否与前端展示的比赛一致。
4. 是否需要提供 `reliableSink`，例如 HTTP reliable sink 或 mock 消费端。

**小节来源**
- [website-lifecycle.ts:88-140](file://apps/companion/src/output/website-lifecycle.ts#L88-L140)

### 常见问题速查

| 现象 | 可能原因 | 定位位置 |
|---|---|---|
| 事件永远停留在 pending | `nextAttemptAt` 未来、sink 始终返回 retry、或 `listDuePending` 未被调用 | `reliable-outbox.ts`、`outbox-repository.ts` |
| 事件突然变为 expired | 达到 24 小时或 7 天保留阈值 | `reliable-outbox.ts` |
| 前端收到 map_ended 但分数为零 | `sameCurrentMap` 判断失败或 `sideMapping` 不可用 | `projector.ts` |
| 启动后没有恢复记录 | outbox 未创建或 records 为空 | `website-lifecycle.ts` |
| 同一比赛反复发送 match_started | scope 作用域变化、`authorityRevision` 或 session 变化 | `service.ts` |

**小节来源**
- [reliable-outbox.ts:76-169](file://apps/companion/src/output/reliable-outbox.ts#L76-L169)
- [projector.ts:260-446](file://apps/companion/src/output/projector.ts#L260-L446)
- [service.ts:120-210](file://apps/companion/src/output/service.ts#L120-L210)
- [website-lifecycle.ts:88-140](file://apps/companion/src/output/website-lifecycle.ts#L88-L140)

## 结论

可靠出队与序列化缓存子系统的关键价值在于：投影计算和网络投递之间有一条带幂等、带持久化和带诊断的缓冲带。`LiveProjectionInput` 与 `liveSnapshotBlockedReason` 确保投影质量，`RadarFrame` 对齐条件保护雷达一致性，`ReliableEventV2` 的 schema 约束保证下游可读性，而 SQLite 出队模型负责在网络不可用时保留事件、重启后可恢复投递。

对运维而言，最重要的观测点是：

- `Requeued`、`accepted`、`rejected`、`expired` 四类 journal reason。
- `lastError` 是否持续存在。
- `attempts` 是否无限上升。
- `outbox_load` 错误是否在启动阶段出现。
- `useRivalHubLive` 的判定条件是否始终满足。

未来若扩展新的 reliable kind，应优先扩展 `ReliableEventKindV2` 的判别联合、校验 schema 和 `buildReliableEventV2` 的开关分支，并确保幂等键中包含能够区分业务语义的关键字段，避免旧 session、旧 authority revision 或旧 map epoch 造成的误判。

[无需来源，本节为总结]