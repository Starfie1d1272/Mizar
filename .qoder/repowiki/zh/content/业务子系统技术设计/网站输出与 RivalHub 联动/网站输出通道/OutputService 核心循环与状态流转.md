# OutputService 核心循环与状态流转

<cite>
**本文引用的文件**   
- [apps/companion/src/output/service.ts](file://apps/companion/src/output/service.ts)
- [apps/companion/src/output/projector.ts](file://apps/companion/src/output/projector.ts)
- [apps/companion/src/runtime/latest-wins.ts](file://apps/companion/src/runtime/latest-wins.ts)
- [apps/companion/src/output/reliable-outbox.ts](file://apps/companion/src/output/reliable-outbox.ts)
- [apps/companion/src/app.ts](file://apps/companion/src/app.ts)
- [apps/companion/src/output/http-sink.ts](file://apps/companion/src/output/http-sink.ts)
- [apps/companion/test/reliable-causality.test.ts](file://apps/companion/test/reliable-causality.test.ts)
</cite>

## 目录

1. 简介
2. 项目结构
3. 核心组件
4. 架构总览
5. 关键组件详解
6. 依赖关系分析
7. 性能注意事项
8. 故障排查指南
9. 结论

## 简介

OutputService 是 Mizar Companion 中负责“在线比赛输出”的核心服务。它承担三件互相耦合的事：把最新的程序投影转换为 `LiveSnapshotV1` 快照推送给消费端；把 match_started、map_started、map_ended 等关键事件持久化到 SQLite outbox，并通过后端 HTTP sink 可靠送达；维护 map_ended 所需的战队名单缓存。

它对外提供三个主要入口：

| 方法 | 作用 |
|---|---|
| `setCurrent(bundle, binding?)` | 更新当前 bundle 和可选 binding，立即投递最新快照；重新计算地图名单缓存并尝试入队 map_ended 事件 |
| `setBinding(binding)` | 仅更新绑定并触发快照重算；仅在已有 bundle 时继续处理缓存与 map_ended 事件 |
| `afterRuntimeMutation(result, bundle, binding)` | 运行时落库后的主链路，负责状态检查、match_started / map_started 去重入队和最终 flush |

构造时可传入可选的 `liveSink`，使其在构造阶段立即订阅最新快照消费者；也可选择关闭可靠的出栈投递。

## 项目结构

```mermaid
graph TB
  A["应用装配 app.ts"] --> B["OutputService service.ts"]
  B --> C["LatestWinsConsumer latest-wins.ts"]
  B --> D["projector.ts"]
  B --> E["ReliableOutbox reliable-outbox.ts"]
  D --> F["extractMapRosterSnapshot"]
  D --> G["plannedMapForStart"]
  D --> H["buildReliableEventV2"]
  E --> I["OutboxRepository 持久层"]
  E --> J["ReliableEventSink http-sink.ts"]
```

**图源**  
- [apps/companion/src/output/service.ts:1-40](file://apps/companion/src/output/service.ts#L1-L40)
- [apps/companion/src/output/projector.ts:1-20](file://apps/companion/src/output/projector.ts#L1-L20)
- [apps/companion/src/output/reliable-outbox.ts:1-20](file://apps/companion/src/output/reliable-outbox.ts#L1-L20)
- [apps/companion/src/app.ts:270-276](file://apps/companion/src/app.ts#L270-L276)

OutputService 位于 `apps/companion/src/output/`，不直接持有网络 IO、也不直接操作文件系统。它依赖 three 个外部契约：

- `LiveSnapshotConsumer.send()`：推送即时快照。
- `ReliableOutbox.enqueue()/flush()`：本地持久化 + 后端发送。
- `program.projector.projection(...)`：由调用方提供的投影构建通道，被 OutputService 通过 `bundle.projector.projection(...).catch(...)` 安全捕获。

**本节引用**  
- [apps/companion/src/output/service.ts:1-40](file://apps/companion/src/output/service.ts#L1-L40)
- [apps/companion/src/runtime/latest-wins.ts:1-30](file://apps/companion/src/runtime/latest-wins.ts#L1-L30)

## 核心组件

### 单实例生命周期字段

OutputService 是一个单例式服务，其关键私有字段构成完整生命周期语义：

| 字段 | 类型 | 含义 |
|---|---|---|
| `bundle` | `ProjectionBundle \| undefined` | 当前投影包，为 `current()` 和所有 projection 输入 |
| `binding` | `MatchContextBinding \| undefined` | 当前绑定，决定快照是否可用 |
| `consumers` | `Map<LatestWinsConsumer<LiveSnapshotV1>, boolean>` | 基于 LatestWins 的去抖消费者表 |
| `mapRosterCache` | `Map<string, MapRosterSnapshot>` | 已完成 series map 的队伍名单缓存 |
| `outbox` | `ReliableOutbox \| undefined` | 可选可靠投递队列 |
| `sink` | `ReliableEventSink \| undefined` | 可选后端 sink |
| `timer` | `ReturnType<typeof setInterval>` | 2 秒 flush 定时器 |
| `closed` | `boolean` | 关闭标志 |
| `trialQuarantined` | `boolean` | 试验性隔离开关 |
| `outboxLoadFailed` | `boolean` | outbox.load() 失败标记 |
| `lastMatchStartedScope` | `string \| undefined` | match_started 去重作用域 |
| `lastMapStartedScope` | `string \| undefined` | map_started 去重作用域 |

**本节引用**  
- [apps/companion/src/output/service.ts:41-60](file://apps/companion/src/output/service.ts#L41-L60)

### 构造函数与 liveSink 立即订阅

构造顺序如下：

1. 保存 `outbox`、`sink`。
2. 解析 `now`，默认为 `() => new Date()`。
3. **若传入 `liveSink`，立即调用 `subscribe(liveSink, true)`**。
4. `subscribe` 使用 `createLatestWinsConsumer({ id: 'live-snapshot', send, getSendDelayMs })` 创建唯一消费者，并以 `'live-snapshot'` 作为合并键。
5. 若当前 `current(includeRadar)` 已有快照，则立即 `wrapped.offer(snapshot)`。

因此，`liveSink` 会在构造完成后第一时间收到最新快照，而不是等待下一次 `setCurrent` 或 `setBinding`。

```mermaid
sequenceDiagram
    participant App as "调用方"
    participant Service as "OutputService"
    participant Consumer as "LatestWinsConsumer"
    participant Projector as "current()"

    App->>Service: new OutputService({ liveSink })
    Service->>Service: 保存 outbox/sink/now
    Service->>Service: subscribe(liveSink, includeRadar = true)
    Service->>Consumer: createLatestWinsConsumer("live-snapshot")
    Service->>Projector: current(true)
    Projector-->>Service: LiveSnapshotV1 | null
    alt 存在快照
      Service->>Consumer: offer(snapshot)
    else 无快照
      Note over Service,Consumer: 暂不发送，等待 setCurrent/setBinding
    end
```

**图源**  
- [apps/companion/src/output/service.ts:61-70](file://apps/companion/src/output/service.ts#L61-L70)
- [apps/companion/src/output/service.ts:354-370](file://apps/companion/src/output/service.ts#L354-L370)
- [apps/companion/src/runtime/latest-wins.ts:98-107](file://apps/companion/src/runtime/latest-wins.ts#L98-L107)

### start()：加载 outbox 与启动 2 秒刷新定时器

`start()` 的行为有明确分层：

```mermaid
flowchart TD
  Start(["start()"]) --> Closed{"已 closed ?"}
  Closed -->|是| ReturnEmpty["直接返回"]
  Closed -->|否| HasOutbox{"存在 outbox ?"}
  HasOutbox -->|是| LoadOutbox["await outbox.load()"]
  HasOutbox -->|否| ReadyCheck["outbox 就绪校验"]
  LoadOutbox --> LoadSuccess{"加载成功 ?"}
  LoadSuccess -->|否| SetFailed["outboxLoadFailed = true<br/>onOutboxLoadError(error)"]
  LoadSuccess -->|是| ReadyCheck
  SetFailed --> ReadyCheck
  ReadyCheck --> CanFlush{"outbox.isReady() && sink && !timer ?"}
  CanFlush -->|是| CreateTimer["setInterval(2000ms)<br/>timer.unref()<br/>void flushOutbox()"]
  CanFlush -->|否| End(["结束"])
  CreateTimer --> End
```

关键点：

| 场景 | 结果 |
|---|---|
| `outbox.load()` 抛错 | `outboxLoadFailed = true`，再调用 `options.onOutboxLoadError?.(error)`；仍继续后续逻辑 |
| `outbox.isReady()` 为假 | 不会创建定时器 |
| `sink` 不存在 | 不会创建定时器 |
| 定时器已存在 | 跳过，避免重复 `setInterval` |
| 定时任务本身 | 以 `FLUSH_INTERVAL_MS = 2000` 执行 `void this.flushOutbox()`，并使用 `timer.unref()` 避免阻塞进程退出 |

**本节引用**  
- [apps/companion/src/output/service.ts:72-96](file://apps/companion/src/output/service.ts#L72-L96)

### `setCurrent(bundle, binding?)` 与 `setBinding(binding)` 的差异

| 行为 | `setCurrent(bundle, binding?)` | `setBinding(binding)` |
|---|---|---|
| 更新 `bundle` | 是 | 否 |
| 更新 `binding` | 是（当参数存在） | 是 |
| 调用 `offerLive()` | 是 | 是 |
| `updateMapRosterCache` | 仅在 `bundle` 存在时 | 仅在已有 `bundle` 时 |
| `enqueueConfirmedMapEnded` | 仅在 `bundle` 存在时 | 仅在已有 `bundle` 时 |

重要细节：`setCurrent` 只在第二个参数显式传入时覆盖 `binding`；这意味着调用方可以只提交新的 `bundle`，而不替换已有的 `binding`。而 `setBinding` 只改变当前上下文，适合比赛场次切换后保持同一 `bundle` 但更换绑定的场景。

```mermaid
flowchart LR
  S1["setCurrent(bundle, binding?)"] --> U1["this.bundle = bundle"]
  U1 --> U2{"binding 是否显式传递 ?"}
  U2 -->|是| SetB1["this.binding = binding"]
  U2 -->|否| KeepB1["保留旧 binding"]
  SetB1 --> O1["offerLive()"]
  KeepB1 --> O1
  O1 --> C1{"bundle 是否存在 ?"}
  C1 -->|是| R1["updateMapRosterCache<br/>enqueueConfirmedMapEnded"]
  C1 -->|否| E1["结束"]

  S2["setBinding(binding)"] --> U3["this.binding = binding"]
  U3 --> O2["offerLive()"]
  O2 --> C2{"this.bundle 是否存在 ?"}
  C2 -->|是| R2["updateMapRosterCache<br/>enqueueConfirmedMapEnded"]
  C2 -->|否| E2["结束"]
```

**图源**  
- [apps/companion/src/output/service.ts:109-121](file://apps/companion/src/output/service.ts#L109-L121)
- [apps/companion/src/output/service.ts:123-134](file://apps/companion/src/output/service.ts#L123-L134)

**本节引用**  
- [apps/companion/src/output/service.ts:109-134](file://apps/companion/src/output/service.ts#L109-L134)

### `offerLive()`：消费最新投影快照

`offerLive()` 的职责非常集中：遍历所有消费者，对每个消费者调用 `current(includeRadar)`，拿到非空快照就 `offer`，否则 `discardPending()`。

`current()` 最终落到 `projectLiveSnapshotV1()`；后者会先调用 `liveSnapshotBlockedReason()`，然后构建 `LiveSnapshotV1` 对象，并用 `parseLiveSnapshotV1(snapshot)` 做协议级校验。

因此，`offerLive()` 不是“读取历史快照”，而是“重新投影当前 bundle”。这保证了客户端收到的永远是最新 bundle + binding 的合成结果。

```mermaid
flowchart TD
  Offer(["offerLive()"]) --> Closed{"closed 或 trialQuarantined ?"}
  Closed -->|是| EndOffer["直接返回"]
  Closed -->|否| HasConsumers{"consumers.size > 0 ?"}
  HasConsumers -->|否| EndOffer
  HasConsumers --> Iterate["遍历 consumers"]
  Iterate --> Current["snapshot = current(includeRadar)"]
  Current --> HasSnapshot{"snapshot 存在 ?"}
  HasSnapshot -->|是| Consume["consumer.offer(snapshot)"]
  HasSnapshot -->|否| Discard["consumer.discardPending()"]
  Consume --> Next["下一个消费者"]
  Discard --> Next
  Next --> Iterate
```

**图源**  
- [apps/companion/src/output/service.ts:371-380](file://apps/companion/src/output/service.ts#L371-L380)
- [apps/companion/src/output/service.ts:334-352](file://apps/companion/src/output/service.ts#L334-L352)

**本节引用**  
- [apps/companion/src/output/service.ts:334-380](file://apps/companion/src/output/service.ts#L334-L380)
- [apps/companion/src/output/projector.ts:155-239](file://apps/companion/src/output/projector.ts#L155-L239)

### `LiveSnapshotStatus` 与 `liveSnapshotBlockedReason` 分支

`currentStatus()` 按以下顺序返回 `LiveSnapshotStatus`：

| 前置判断 | `blockedReason` |
|---|---|
| `closed` | `output_unavailable` |
| `trialQuarantined` | `output_quarantined` |
| 没有 `bundle` | `projection_unavailable` |
| `liveSnapshotBlockedReason(bundle, binding)` 非空 | 原样返回该原因 |
| `projectLiveSnapshotV1()` 抛出异常 | `snapshot_projection_failed` |
| 投影返回空对象 | `projection_unavailable` |
| 全部通过 | `null` |

`liveSnapshotBlockedReason()` 负责“能否产出有效快照”的策略判断，常见分支包括：

- `binding_missing`
- `binding_stale`
- `competition_missing`
- `snapshot_match_mismatch`
- `telemetry_unavailable`
- `telemetry_stale`
- `identity_mismatch`
- `outside_formal_map`
- `identity_unconfirmed`
- `context_stale`

注意：枚举文档中出现的 `projection_unavailable`、`output_unavailable`、`output_quarantined`、`snapshot_projection_failed` 并不在 `LiveSnapshotBlockedReason` 联合类型内，它们是 `currentStatus()` 内部产生的状态码，供上层观察器或 UI 使用。

```mermaid
stateDiagram-v2
  [*] --> 未关闭
  未关闭 --> 已关闭 : "closed"
  未关闭 --> 孤立 : "trialQuarantined"
  未关闭 --> 无投影 : "没有 bundle"
  未关闭 --> 投影不可用 : "bundle 存在但 blocked"
  未关闭 --> 投影成功 : "blocked 为空且 project 返回非空"
  投影不可用 --> 已崩溃 : "projectLiveSnapshotV1 抛出异常"
  投影成功 --> 未关闭 : "offerLive() 再次消费"
  孤立 --> 未关闭 : "setQuarantined(false)"
  已关闭 --> [*]
```

**图源**  
- [apps/companion/src/output/service.ts:334-352](file://apps/companion/src/output/service.ts#L334-L352)
- [apps/companion/src/output/projector.ts:33-86](file://apps/companion/src/output/projector.ts#L33-L86)

**本节引用**  
- [apps/companion/src/output/service.ts:1-31](file://apps/companion/src/output/service.ts#L1-L31)
- [apps/companion/src/output/service.ts:334-352](file://apps/companion/src/output/service.ts#L334-L352)
- [apps/companion/src/output/projector.ts:33-86](file://apps/companion/src/output/projector.ts#L33-L86)

### `afterRuntimeMutation(result, bundle, binding)` 完整链路

这是整个输出服务的核心事件流。它的处理步骤可拆成三个阶段：

#### 第一阶段：同步状态与缓存

```mermaid
flowchart TD
  Entry(["afterRuntimeMutation(result, bundle, binding)"]) --> Save["this.bundle = bundle"]
  Save --> BindingCheck{"binding 是否显式 ?"}
  BindingCheck -->|是| SetBinding["this.binding = binding"]
  BindingCheck -->|否| KeepBinding["保留已有 binding"]
  SetBinding --> Offer["offerLive()"]
  KeepBinding --> Offer
  Offer --> Cache["updateMapRosterCache(bundle, binding)"]
  Cache --> ObservedAt["computed observedAt"]
  ObservedAt --> Ended["enqueueConfirmedMapEnded(bundle, activeBinding, observedAt)"]
```

其中 `observedAt` 优先取 `result.state.programTelemetry.receive.receivedAt`，其次 `result.transitions[0].at.utc`，最后回退到 `now().toISOString()`。

#### 第二阶段：可靠投递门槛校验

进入第二阶段前，函数依次检查：

1. `closed` → 直接返回。
2. `trialQuarantined` → 直接返回。
3. `outbox.isReady()` 为假 → 直接返回。
4. `isEligibleForStartEnqueue(bundle, binding)` 为假 → 直接返回。
5. `captureSource(bundle, activeBinding)` 为 `undefined` → 直接返回。

`isEligibleForStartEnqueue` 要求：

| 条件 | 说明 |
|---|---|
| `binding` 存在 | 必须 |
| `binding.origin === 'online'` | 仅限在线来源 |
| `binding.context.competition !== null` | 必须有赛事 |
| `binding.freshness === 'fresh'` | 绑定新鲜 |
| `bundle.program.status.context === 'fresh'` | context 新鲜 |
| `bundle.program.match?.matchId === binding.context.matchId` | 场次一致 |
| `bundle.program.status.telemetry === 'fresh'` | telemetry 新鲜 |
| `bundle.program.status.identity !== 'mismatch'` | 身份未 mismatch |
| `bundle.telemetryEligibleForMatch` | 具备 telemetry 资格 |
| `isActiveOnlineBinding(binding)` 为真 | 若提供该筛选，也须通过 |

#### 第三阶段：作用域去重与入队

```mermaid
flowchart TD
  Eligible["通过 isEligibleForStartEnqueue"] --> Source["source = captureSource()"]
  Source --> SourceOK{"source 存在 ?"}
  SourceOK -->|否| Stop["终止链"]
  SourceOK -->|是| Cursor["cursor = bundle.program.cursor"]
  Cursor --> MatchScope["matchScope = JSON.stringify([matchId, producerInstanceId,<br/>liveSessionId, authorityRevision])"]
  MatchScope --> Plan["plannedMap = plannedMapForStart(program, binding)"]
  Plan --> PlanOK{"plannedMap 存在 ?"}
  PlanOK -->|否| Stop
  PlanOK -->|是| LiveOk{"series.live 且<br/>liveEligible 或 matchedWarmup ?"}
  LiveOk -->|是| MatchNotDup{"lastMatchStartedScope 不同 ?"}
  MatchNotDup -->|是| EnqMatch["enqueueKind('match_started')"]
  MatchNotDup -->|否| MapCheck["判断 map_started 条件"]
  EnqMatch --> UpdateMatch["lastMatchStartedScope = matchScope"]
  UpdateMatch --> MapCheck
  MapCheck --> MapPhase{"program.map.phase === 'live'<br/>且 liveEligible<br/>且 lastMapStartedScope 不同 ?"}
  MapPhase -->|是| EnqMap["enqueueKind('map_started')"]
  MapPhase -->|否| FlushAll["flushOutbox()"]
  EnqMap --> UpdateMap["lastMapStartedScope = scope"]
  UpdateMap --> FlushAll
```

`enqueueKind(kind)` 内部：

1. 调用 `buildReliableEventV2({ kind, bundle, binding, observedAt, authorityRevision })`。
2. 若返回 falsy，返回 `false` 且不标记作用域。
3. 调用 `outbox.enqueue(event, now())`。注释指出 SQLite insert 与唯一键共同证明“已入队”。
4. catch 块将诊断码记为 `event_projection_failed` 并返回 `false`。

match_started 与 map_started 的 scope 不同：前者使用 `[matchId, producerInstanceId, liveSessionId, authorityRevision]`；后者在其基础上追加 `[mapEpoch, mapId, mapName]`。

```mermaid
sequenceDiagram
    participant Runtime as "ProgramRuntime"
    participant Output as "OutputService"
    participant Projector as "projector.buildReliableEventV2"
    participant Outbox as "ReliableOutbox"
    participant Timer as "setInterval"

    Runtime->>Output: afterRuntimeMutation(result, bundle, binding)
    Output->>Output: set bundle/binding
    Output->>Output: updateMapRosterCache
    Output->>Output: enqueueConfirmedMapEnded(...)
    Output->>Output: isEligibleForStartEnqueue
    Output->>Output: captureSource
    Output->>Projector: buildReliableEventV2(kind, ...)
    Projector-->>Output: ReliableEventV2 | null
    Output->>Outbox: enqueue(event, now())
    Output->>Output: lastMatchStartedScope / lastMapStartedScope
    Output->>Outbox: flushOutbox()
    Timer->>Outbox: flush(sink, now())
    Outbox->>Timer: sink.send(event, signal)
```

**图源**  
- [apps/companion/src/output/service.ts:123-199](file://apps/companion/src/output/service.ts#L123-L199)
- [apps/companion/src/output/projector.ts:344-446](file://apps/companion/src/output/projector.ts#L344-L446)
- [apps/companion/src/output/reliable-outbox.ts:88-92](file://apps/companion/src/output/reliable-outbox.ts#L88-L92)

**本节引用**  
- [apps/companion/src/output/service.ts:123-199](file://apps/companion/src/output/service.ts#L123-L199)

### `updateMapRosterCache` 与 `MapRosterSnapshot` 缓存策略

`updateMapRosterCache(bundle, binding)` 在满足以下条件时才写入缓存：

| 前置条件 | 值 |
|---|---|
| `binding` 不为空 | 必须 |
| `binding.origin === 'online'` | 只能 online |
| `binding.context.competition !== null` | 必须有赛事 |
| `bundle.program.match?.matchId === binding.context.matchId` | 场次一致 |
| `bundle.program.status.identity !== 'mismatch'` | 未 mismatch |
| `bundle.telemetryEligibleForMatch` | 需具备 telemetry 资格 |
| `bundle.program.status.telemetry === 'fresh'` | telemetry 新鲜 |
| `bundle.program.map.phase` | 必须是 `live` 或 `gameover` |

Key 生成规则见 `mapCacheKey(bundle, matchId)`：

```
{matchId}:{liveSessionId ?? ''}:{mapEpoch}:{mapName}
```

写入条件中的“已完成的 series map 结果”体现在这里：如果 `roster.lineupSteam64.length === 10`，无论缓存是否已有记录都删除旧项并写入新项；若已有旧缓存且旧记录的 `lineupSteam64.length < 10`，也覆盖旧记录。这样做是为了让“已经确定 10 人阵容”的结果尽快取代未完成快照。

分数继承策略：

| 优先级 | 值来源 |
|---|---|
| 1 | 当前 roster 的 `scoreCT` 与 `scoreT`（都存在时） |
| 2 | 缓存中已有的分数（都存在时） |
| 3 | 不写入 score 字段 |

容量上限为 32 条，超出时删除最旧的 key。

```mermaid
flowchart TD
  Entry(["updateMapRosterCache(bundle, binding)"]) --> Guard{"前置条件全部满足 ?"}
  Guard -->|否| ReturnEarly["直接返回"]
  Guard -->|是| Key["key = {matchId}:{liveSessionId}:{mapEpoch}:{mapName}"]
  Key --> Roster["roster = extractMapRosterSnapshot(bundle)"]
  Roster --> Empty{"lineupSteam64 与 players 都为空 ?"}
  Empty -->|是| ReturnEarly
  Empty -->|否| Existing["existing = mapRosterCache.get(key)"]
  Existing --> ShouldWrite{"lineupSteam64.length === 10<br/>或无 existing<br/>或 existing.lineupSteam64.length < 10 ?"}
  ShouldWrite -->|是| Write["delete + set(newMapRosterSnapshot)"]
  ShouldWrite -->|否| NoWrite["保持缓存不变"]
  Write --> Size{"cache.size > 32 ?"}
  Size -->|是| EvictOldest["删除最早 key"]
  Size -->|否| End(["结束"])
  NoWrite --> End
  EvictOldest --> End
```

**图源**  
- [apps/companion/src/output/service.ts:203-228](file://apps/companion/src/output/service.ts#L203-L228)

**本节引用**  
- [apps/companion/src/output/service.ts:203-228](file://apps/companion/src/output/service.ts#L203-L228)
- [apps/companion/src/output/projector.ts:240-270](file://apps/companion/src/output/projector.ts#L240-L270)

### `isEligibleForStartEnqueue` 与 `captureSource` 的职责边界

| 方法 | 职责 | 返回值语义 |
|---|---|---|
| `isEligibleForStartEnqueue` | 判断“本次运行是否允许发起 match_started/map_started 入队” | `true` 表示允许继续；`false` 直接 return |
| `captureSource` | 验证 exact source、matchId、competitionId、producerInstanceId、liveSessionId 的一致性 | 通过返回 `ExactSource`，否则返回 `undefined` |

`captureSource` 支持第三个参数 `terminal`，默认 `false`。`enqueueConfirmedMapEnded` 以 `terminal = true` 调用，表示 map_ended 需要更严格的 source 一致性，因为它是“终局确认”事件；而 `afterRuntimeMutation` 用于比赛开始，使用 `terminal = false`。

```mermaid
classDiagram
  class OutputService {
    - bundle
    - binding
    - consumers
    - mapRosterCache
    - outbox
    - sink
    - timer
    - closed
    - trialQuarantined
    - outboxLoadFailed
    - lastMatchStartedScope
    - lastMapStartedScope
    + start()
    + setQuarantined(value)
    + setBinding(binding)
    + setCurrent(bundle, binding)
    + afterRuntimeMutation(result, bundle, binding)
    + currentStatus(includeRadar)
    + current(includeRadar)
    + subscribe(consumer, includeRadar)
    + retry()
    + isReliableAvailable()
    + stopDelivery()
    + close()
    # offerLive()
    # mapCacheKey(bundle, matchId)
    # updateMapRosterCache(bundle, binding)
    # enqueueConfirmedMapEnded(bundle, binding, observedAt)
    # captureSource(bundle, binding, terminal)
    # isEligibleForStartEnqueue(bundle, binding)
    # flushOutbox()
  }

  class ReliableOutbox {
    - repo
    - loading
    - flushing
    - closeAbort
    - closed
    + load()
    + isReady()
    + enqueue(event, now)
    + flush(sink, now)
    + records(limit)
    + close()
  }

  class LatestWinsConsumer~T~ {
    + offer(snapshot)
    + discardPending()
    + getHealth()
    + close()
  }

  OutputService --> ReliableOutbox : "写入 + flush"
  OutputService --> LatestWinsConsumer : "latest snapshot"
```

**图源**  
- [apps/companion/src/output/service.ts:41-60](file://apps/companion/src/output/service.ts#L41-L60)
- [apps/companion/src/output/service.ts:286-323](file://apps/companion/src/output/service.ts#L286-L323)
- [apps/companion/src/output/reliable-outbox.ts:19-27](file://apps/companion/src/output/reliable-outbox.ts#L19-L27)
- [apps/companion/src/runtime/latest-wins.ts:22-29](file://apps/companion/src/runtime/latest-wins.ts#L22-L29)

**本节引用**  
- [apps/companion/src/output/service.ts:286-323](file://apps/companion/src/output/service.ts#L286-L323)

### `close()`：停止定时与释放 pending

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Service as "OutputService"
    participant Consumers as "LatestWinsConsumer[]"
    participant Outbox as "ReliableOutbox"

    Caller->>Service: close()
    Service->>Service: closed = true
    Service->>Service: stopDelivery()
    Service->>Consumers: consumer.close()
    Service->>Service: consumers.clear()
    Service->>Outbox: await outbox?.close()
    Outbox->>Outbox: mark closed<br/>close abort<br/>await loading + flushing<br/>repo.close()
```

`stopDelivery()` 完成两件事：

1. `clearInterval(timer)`，使下次 2 秒周期不再调度新的 flush。
2. 遍历所有消费者调用 `consumer.close()`，并把 `consumers` 清空。

`close()` 随后 `await this.outbox?.close()`，从而保证 inflight 的 flush 与 SQLite loading 结束后才真正关闭仓库。

需要注意的是：`close()` 自身不会主动 `await Promise.allSettled([...])`，它把 outbox 的资源清理交给 `ReliableOutbox.close()`。

**本节引用**  
- [apps/companion/src/output/service.ts:389-399](file://apps/companion/src/output/service.ts#L389-L399)
- [apps/companion/src/output/reliable-outbox.ts:144-153](file://apps/companion/src/output/reliable-outbox.ts#L144-L153)

## 架构总览

```mermaid
graph LR
  subgraph "数据源"
    Program["ProgramRuntime"]
    Coordinator["ProjectionsCoordinator"]
  end

  subgraph "输出服务"
    Service["OutputService"]
    Consumer["LatestWinsConsumer"]
    Outbox["ReliableOutbox"]
  end

  subgraph "持久与远端"
    Sqlite["SQLite outbox 数据库"]
    Sink["ReliableEventSink"]
  end

  Program --> Coordinator
  Coordinator --> Service
  Service --> Consumer
  Service --> Outbox
  Outbox --> Sqlite
  Outbox --> Sink
```

**图源**  
- [apps/companion/src/app.ts:270-276](file://apps/companion/src/app.ts#L270-L276)
- [apps/companion/src/output/service.ts:72-96](file://apps/companion/src/output/service.ts#L72-L96)
- [apps/companion/src/output/reliable-outbox.ts:29-48](file://apps/companion/src/output/reliable-outbox.ts#L29-L48)

真实调用路径可分为两层：

- **投影链路**：`ProgramRuntime.reduce` 或 `acceptObservation` → `ProjectionsCoordinator.afterRuntimeMutation` → `OutputService.afterRuntimeMutation` → `projector.buildReliableEventV2` → `outbox.enqueue`。
- **消费链路**：`setInterval.flushOutbox` → `outbox.flush(sink, now)` → `sink.send`。

**本节引用**  
- [apps/companion/src/app.ts:270-276](file://apps/companion/src/app.ts#L270-L276)

## 关键组件详解

### 投影构建与可靠事件

`buildReliableEventV2` 不仅序列化 payload，还负责计算幂等键。其关键输入是：

| 字段 | 参与幂等键 | 作用 |
|---|---|---|
| `kind` | 是 | `match_started`、`map_started`、`map_ended` |
| `binding.context.matchId` | 是 | 场次维度 |
| `cursor.producerInstanceId` | 是 | 生产者维度 |
| `cursor.liveSessionId` | 是 | session 维度 |
| `authorityRevision` | `map_ended` 外参与 | 区分权威版本 |
| `cursor.mapEpoch` | `map_started` 额外参与 | 防止跨小局误重放 |
| `mapId`、`mapName` | 是 | 地图维度 |
| `payloadCore` | 是 | 内容变化触发新 key |

对于 `map_ended`，`entrantRelativeMapResult(bundle)` 会从 `completedSeriesMapForProgram(bundle.program)` 取出 finalScore；同时考虑 `displayOnly` 场景下的侧映射分数还原。

```mermaid
flowchart TD
  Build(["buildReliableEventV2(input)"]) --> Validate{"binding / competition / matchId / identity 合法 ?"}
  Validate -->|否| NullReturn["返回 null"]
  Validate --> Fresh{"kind != map_ended<br/>且 freshness/context/telemetry fresh ?"}
  Fresh -->|否| NullReturn
  Fresh --> Session{"cursor.liveSessionId 存在 ?"}
  Session -->|否| NullReturn
  Session --> KindSwitch{"input.kind"}
  KindSwitch --> MatchStart["match_started"]
  KindSwitch --> MapStart["map_started"]
  KindSwitch --> MapEnd["map_ended"]
  MatchStart --> PayloadCore["payloadCore = {}<br/>payload = lineupSteam64"]
  MapStart --> PayloadCore
  MapEnd --> Score["计算 scoreA/B/CT/T 与 players"]
  PayloadCore --> IdKey["hash SHA-256"]
  Score --> IdKey
  IdKey --> Parse["parseReliableEventV2(...)"]
  Parse --> Return(["ReliableEventV2 | null"])
```

**图源**  
- [apps/companion/src/output/projector.ts:344-446](file://apps/companion/src/output/projector.ts#L344-L446)
- [apps/companion/src/output/projector.ts:115-155](file://apps/companion/src/output/projector.ts#L115-L155)

**本节引用**  
- [apps/companion/src/output/projector.ts:115-155](file://apps/companion/src/output/projector.ts#L115-L155)
- [apps/companion/src/output/projector.ts:344-446](file://apps/companion/src/output/projector.ts#L344-L446)

### ReliableOutbox 写入与重试

`ReliableOutbox` 维护一个 `OutboxRepository` 句柄，并通过 `flushing` 串行化并发 flush。

| 阶段 | 行为 |
|---|---|
| `enqueue(event, now)` | 校验 `parseReliableEventV2`，插入 SQLite，发出 journal `queued` |
| `flush(sink, now)` | 复用上次 flush Promise，避免并行 |
| `runFlush` | 查询待发送、按 retention 过期、逐个 send 并标记 accepted / rejected / retry |
| `close()` | abort close signal，await loading/flushing，关闭 repo |

retention 有两种：

| event.kind | retention |
|---|---|
| `map_ended` | `MAP_ENDED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000` |
| 其他 | `RELIABLE_OUTBOX_RETENTION_MS` |

retry 采用指数退避：

| 计算项 | 取值 |
|---|---|
| `baseRetryBackoffMS` | 1000 ms |
| `maxRetryBackoffMS` | 60000 ms |
| 退避公式 | `min(MAX, BASE_RETRY_BACKOFF_MS * 2^min(attempts, 6))` |

`flush()` 中的异常会被吞掉，由下轮 interval 继续重试。这正是“永不阻塞本地投影”的实现点。

```mermaid
flowchart TD
  Flush["outbox.flush(sink, now)"] --> Exists{"已刷新中 ?"}
  Exists -->|是| ReturnPromise["返回同一个 flush Promise"]
  Exists -->|否| Run["runFlush"]
  Run --> Due["repo.listDuePending(now)"]
  Due --> ForEach{"还有到期记录 ?"}
  ForEach -->|否| Done(["flush 结束"])
  ForEach --> Record["record = 下一条记录"]
  Record --> Retention{"已超过 retention ?"}
  Retention -->|是| Expired["markExpired + journal expired"]
  Retention -->|否| Send["sink.send(record.event, signal)"]
  Send --> Accepted{"accepted ?"}
  Accepted -->|是| MarkAccepted["markAccepted + journal accepted"]
  Accepted -->|否| Rejected{"rejected ?"}
  Rejected -->|是| MarkRejected["markRejected + journal rejected"]
  Rejected -->|否| Retry["markRetry(nextAttempts, nextAttemptAt)"]
  Expired --> More["下一条记录"]
  MarkAccepted --> More
  MarkRejected --> More
  Retry --> More
  More --> ForEach
```

**图源**  
- [apps/companion/src/output/reliable-outbox.ts:49-143](file://apps/companion/src/output/reliable-outbox.ts#L49-L143)

**本节引用**  
- [apps/companion/src/output/reliable-outbox.ts:49-153](file://apps/companion/src/output/reliable-outbox.ts#L49-L153)

### LatestWinsConsumer 去抖与丢弃

`LatestWinsConsumer` 是 OutputService 实现“只推送最新快照”的基础构件。其行为可概括为：

- `offer(snapshot)`：覆盖 `pendingLatest`，设置 `hasPendingLatest = true`，并调度一次异步投递。
- `discardPending()`：清除 `sendTimer`、`pendingLatest`、`hasPendingLatest`。
- `getSendDelayMs`：允许消费方延迟投递，由 BoundedLatestWinsConsumer 内部用 `setTimeout` 处理。
- `close()`：进入 `closing` 状态，等待 in-flight 完成或 `LATEST_WINS_CLOSE_TIMEOUT_MS`。

`coalesced` 计数能直观反映多次 offer 被合并的次数；这对判断“投影变化频率过高导致消费者压力过大”很有帮助。

```mermaid
stateDiagram-v2
  [*] --> 接受
  接受 --> 投递中 : "offer"
  投递中 --> 接受 : "completeDelivery(true)"
  投递中 --> 接受 : "completeDelivery(false)"
  投递中 --> 取消等待 : "discardPending"
  接受 --> 关闭中 : "close"
  关闭中 --> 已关闭 : "inFlight 完成或超时"
```

**图源**  
- [apps/companion/src/runtime/latest-wins.ts:63-160](file://apps/companion/src/runtime/latest-wins.ts#L63-L160)

**本节引用**  
- [apps/companion/src/runtime/latest-wins.ts:1-29](file://apps/companion/src/runtime/latest-wins.ts#L1-L29)
- [apps/companion/src/runtime/latest-wins.ts:63-160](file://apps/companion/src/runtime/latest-wins.ts#L63-L160)

## 依赖关系分析

```mermaid
graph TD
  Service["OutputService"] --> Projector["projector.ts"]
  Service --> Outbox["reliable-outbox.ts"]
  Service --> LatestWins["latest-wins.ts"]
  Projector --> Protocol["@mizar/protocol/output"]
  Projector --> CoreProjection["@mizar/core/projection"]
  Projector --> Radar["@mizar/radar"]
  Outbox --> OutboxCodec["outbox-codec.js"]
  Outbox --> Repo["outbox-repository.js"]
  Outbox --> Delivery["reliable-delivery.js"]
```

**图源**  
- [apps/companion/src/output/service.ts:1-19](file://apps/companion/src/output/service.ts#L1-L19)
- [apps/companion/src/output/projector.ts:1-21](file://apps/companion/src/output/projector.ts#L1-L21)
- [apps/companion/src/output/reliable-outbox.ts:1-8](file://apps/companion/src/output/reliable-outbox.ts#L1-L8)

依赖特点：

- OutputService 对 projection 与 protocol 只做接口依赖，不直接知道前端 schema。
- ReliableOutbox 与后端网络 IO 完全解耦，只通过 `ReliableEventSink` 接口交互。
- `liveSnapshotBlockedReason` 同时服务于 `currentStatus` 与 `projectLiveSnapshotV1`，避免两套合法性判断。

**本节引用**  
- [apps/companion/src/output/service.ts:1-19](file://apps/companion/src/output/service.ts#L1-L19)
- [apps/companion/src/output/projector.ts:1-21](file://apps/companion/src/output/projector.ts#L1-L21)

## 性能注意事项

### 批量构建 `LiveSnapshotV1` 的 CPU 开销

每次 `offerLive()` 都会遍历所有消费者并重新执行 `current()`，进而调用 `projectLiveSnapshotV1`。该方法需要：

- 遍历 `program.players` 构建玩家投影。
- 可能执行 `projectPublicRadarFrame`。
- 对所有玩家武器做 `weapons.filter(active || reloading)` 过滤。
- 执行 `parseLiveSnapshotV1` JSON Schema 校验。

在高帧率 GSI 场景下，建议关注：

| 指标 | 关注方式 |
|---|---|
| `consumer.getHealth().offered` | 是否远高于 `sent` |
| `consumer.getHealth().coalesced` | 合并是否足够高 |
| `consumer.getHealth().sent` | 实际消费速率 |
| `consumer.getHealth().failed` | 消费端是否频繁 reject |

### 2 秒 flush 间隔对写入风暴的削峰

`FLUSH_INTERVAL_MS = 2000` 是一个全局节流阀：

- 即使 `afterRuntimeMutation` 被高频调用，SQLite write 仍是 `outbox.enqueue`，属于内存映射+少量磁盘写入。
- 真正的后端 HTTP 调用由 `setInterval` 统一驱动，因此网络请求数量最多等于“待发送积压数 × 每轮 batch 数”，而非“每次 mutation × n”。
- `flush()` 中的 `this.flushing` Promise 保证同一次 `flush()` 不会被并发调度，但仍可能在下一轮 interval 中被重新调度。

优化方向：

- 避免在 `afterRuntimeMutation` 中进行任何同步耗时操作，因为它会直接阻塞下一次 GSI reduce。
- 如需降低网络请求频率，应在 `ReliableEventSink.send` 层进行 batch 聚合，而不应改 OutputService 的 2 秒周期，因为该周期也会影响 map_ended 的事件及时性与回放对齐。

### SQLite 写入与后端 HTTP 调用的时序解耦

解耦体现在三层：

| 层次 | 责任 |
|---|---|
| `OutputService.afterRuntimeMutation` | 同步写入 outbox，不做网络 IO |
| `ReliableOutbox.enqueue` | 只做 `parseReliableEventV2` + SQLite insert |
| `ReliableOutbox.runFlush` | 独立于 main loop 的异步派发 |

因此，`afterRuntimeMutation` 的成功语义仅是“已尝试入队”，不等于“后端已接收”。若要确认持久化可用，应查询 `isReliableAvailable()` 或 `getReliableRecords()`，以及监听 outbox journal。

`RELIABLE_SEND_TIMEOUT_MS` 与 `AbortSignal.any([closeAbort.signal, AbortSignal.timeout(...)])` 确保单次网络发送不会永久挂起进程。

```mermaid
sequenceDiagram
    participant Main as "GSI 主循环"
    participant Service as "OutputService"
    participant Repo as "SQLite"
    participant Queue as "ReliableOutbox"
    participant Network as "后端 HTTP"

    Main->>Service: afterRuntimeMutation(result, bundle, binding)
    Service->>Queue: enqueue(event, now)
    Queue->>Repo: insert(valid, iso)
    Repo-->>Queue: inserted
    Queue-->>Service: true
    Note over Service,Main: 此时尚未发生网络 IO
    Service->>Service: flushOutbox()
    Service->>Queue: flush(sink, now)
    Queue->>Network: sink.send(event, signal)
    Network-->>Queue: accepted / rejected / retry
```

**图源**  
- [apps/companion/src/output/service.ts:123-199](file://apps/companion/src/output/service.ts#L123-L199)
- [apps/companion/src/output/reliable-outbox.ts:60-124](file://apps/companion/src/output/reliable-outbox.ts#L60-L124)

**本节引用**  
- [apps/companion/src/output/service.ts:72-96](file://apps/companion/src/output/service.ts#L72-L96)
- [apps/companion/src/output/reliable-outbox.ts:1-48](file://apps/companion/src/output/reliable-outbox.ts#L1-L48)

## 故障排查指南

### quarantineRecoveredTrial 为何要 `setQuarantined(true)`

当前 `setQuarantined(value)` 只会更新 `trialQuarantined` 标志并在置真时遍历 `consumers` 调用 `consumer.discardPending()`。它**不会**自动调用 `flushOutbox()`。

如果业务期望“从 quarantined 恢复后立即尝试发送”，应该在解除隔离后显式调用：

```ts
await outputService.retry()
// 或
await outputService.flushOutbox()
```

否则，`flushOutbox()` 会在下一次 2 秒 interval 中才被调度，并且 `flushOutbox()` 开头会立即因 `this.closed || !this.outbox?.isReady() || !this.sink` 返回，只有在 `start()` 成功创建 timer 后才会有周期性 flush。

另一个需要注意的副作用是：`offerLive()` 在 `trialQuarantined = true` 时会直接返回，不会向任何 consumer 投递快照。因此 quarantined 期间消费者看到的是 stale 或已被 `discardPending()` 的快照窗口。

```mermaid
flowchart TD
  On["setQuarantined(true)"] --> SetFlag["trialQuarantined = true"]
  SetFlag --> Discard["遍历 consumers.discardPending()"]
  Discard --> OfferBlock["offerLive() 被短路"]
  OfferBlock --> Stale["消费端保持上一个已发送快照"]
  Stale --> Recovery["业务解除隔离"]
  Recovery --> ManualFlush["手动调用 retry() 或 flushOutbox()"]
  ManualFlush --> IntervalFlush["2 秒定时器恢复 flush"]
```

**本节引用**  
- [apps/companion/src/output/service.ts:99-107](file://apps/companion/src/output/service.ts#L99-L107)
- [apps/companion/src/output/service.ts:371-380](file://apps/companion/src/output/service.ts#L371-L380)

### flushOutbox 被 `await` 阻塞导致本地投影卡顿

`OutputService.flushOutbox()` 内部是 `await this.outbox.flush(...)`，而 `flush` 最终调用 `sink.send`，可能是 async function。如果上游调用方写成了 `await outputService.afterRuntimeMutation(...)`，那么：

1. `afterRuntimeMutation` 最后确实有 `void this.flushOutbox()`；
2. 由于使用的是 `void`，**它本身不会返回 promise**。

但如果调用方改为手动 await，或者 `sink.send` 长时间不 resolve/reject，就会阻塞事件循环，表现为 GSI reduce 卡顿、UI 掉帧、后续投影无法更新。

推荐做法：

- 不要 `await OutputService` 的任何方法，除非明确等待 `close()`。
- 把 `setInterval(() => void this.flushOutbox(), 2000)` 当作“best-effort delivery”。
- 如果必须观测 flush 结果，应该监听 `ReliableOutbox` 的 journal callback，而不是阻塞主线程。
- 如需强一致检查，使用 `isReliableAvailable()` + `records()` 做事后分析。

**本节引用**  
- [apps/companion/src/output/service.ts:98-106](file://apps/companion/src/output/service.ts#L98-L106)
- [apps/companion/src/output/reliable-outbox.ts:88-92](file://apps/companion/src/output/reliable-outbox.ts#L88-L92)

### match_started / map_started 重复入队原因

出现重复的可能原因主要有三类：

| 原因 | 表现 | 排查位置 |
|---|---|---|
| 作用域 key 相同但事件重新构建 | `lastMatchStartedScope` / `lastMapStartedScope` 未被更新 | `afterRuntimeMutation` 第 160–196 行 |
| `bundle` 重建后 `binding` 被覆盖 | `captureSource` 重新匹配成功 | `captureSource` 校验 matchId/liveSessionId |
| `authorityRevision` 变化 | match_scope 中 `authorityRevision` 不同，导致认为是新 match | `JSON.stringify([... authorityRevision])` |

特别注意：map_started 的作用域还包含 `mapEpoch`。若地图切换后 epoch 未更新，可能出现同地图重复 enqueue；反之 epoch 跳动过快也会造成 map_started 反复触发。

`enqueueKind` 对 `outbox.enqueue` 的返回值没有做进一步判断，因此即使返回 `false`，也不会影响下一步 `flushOutbox()`。若怀疑幂等键异常，可通过日志观察 `idempotencyKey` 是否发生变化。

```mermaid
flowchart TD
  Dup["match_started 或 map_started 重复?"] --> CheckType{"重复出现在哪一层?"}
  CheckType -->|输出协议层| CheckId["检查 parseReliableEventV2<br/>是否解析为不同事件"]
  CheckType -->|入库层| CheckSqlite["检查 SQLite 唯一键"]
  CheckType -->|应用层| CheckScope["检查 lastMatchStartedScope / lastMapStartedScope"]
  CheckScope --> ScopeChanged{"scope 是否真的变化?"}
  ScopeChanged -->|是| Authority["authorityRevision / mapEpoch 变化"]
  ScopeChanged -->|否| BundleRecompute["bundle 重建导致 recompute"]
```

**本节引用**  
- [apps/companion/src/output/service.ts:151-196](file://apps/companion/src/output/service.ts#L151-L196)
- [apps/companion/src/output/projector.ts:417-432](file://apps/companion/src/output/projector.ts#L417-L432)

### `outbox.load()` 失败时的诊断路径

如果 `start()` 中 `outbox.load()` 失败：

1. `outboxLoadFailed = true`
2. 调用 `options.onOutboxLoadError?.(error)`
3. `outbox.isReady()` 返回 `false`
4. `start()` 中不会创建 2 秒 timer
5. `isReliableAvailable()` 返回 `false`

此时 `afterRuntimeMutation` 会因为 `!this.outbox?.isReady()` 提前 return，所以 match_started 与 map_started 都不会入队。这是符合预期的降级行为：在 outbox 不可用时不产生“半可信”输出。

**本节引用**  
- [apps/companion/src/output/service.ts:72-96](file://apps/companion/src/output/service.ts#L72-L96)
- [apps/companion/src/output/service.ts:381-388](file://apps/companion/src/output/service.ts#L381-L388)

## 结论

OutputService 的核心价值在于把“实时投影”与“可靠投递”解耦成两条清晰的管线：

- 快照管线：`setCurrent` / `setBinding` → `offerLive()` → `currentStatus()` → `projectLiveSnapshotV1()` → `LatestWinsConsumer`。
- 可靠事件管线：`afterRuntimeMutation` → `isEligibleForStartEnqueue` → `captureSource` → `buildReliableEventV2` → `ReliableOutbox.enqueue` → 2 秒 flush → `ReliableEventSink.send`。

理解该类的关键在于四条边界：

| 边界 | 代码位置 |
|---|---|
| 构造即订阅 | `constructor` 中的 `if (options.liveSink) this.subscribe(options.liveSink, true)` |
| 失败不阻塞 | `outbox.load()` catch 与 `flushOutbox()` catch |
| 去重作用域 | `lastMatchStartedScope`、`lastMapStartedScope` |
| 隔离即暂停投递 | `trialQuarantined` 阻止 `offerLive()` 与 reliable 入队 |

扩展建议：

- 如需增强恢复语义，应在 `setQuarantined(false)` 后显式 `retry()`，目前行为仅为标记恢复。
- 如需降低 CPU 压力，应优先调整消费者侧 `getSendDelayMs` 或减少 consumer 数量，而不是缩小 `FLUSH_INTERVAL_MS`。
- 如需强一致信号，应基于 outbox journal 或 `isReliableAvailable()` 组合判定，而不是依赖 `afterRuntimeMutation` 的同步返回值。

**本节不引用具体源码文件**