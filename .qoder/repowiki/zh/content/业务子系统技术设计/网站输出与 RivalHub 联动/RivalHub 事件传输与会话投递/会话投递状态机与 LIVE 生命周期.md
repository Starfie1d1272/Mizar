# 会话投递状态机与 LIVE 生命周期

<cite>
**本文档引用的文件**
- [rivalhub-event-transport.ts](file://apps/companion/src/match-context/rivalhub-event-transport.ts)
- [rivalhub-event-transport.test.ts](file://apps/companion/test/rivalhub-event-transport.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

`RivalHubEventTransport` 是 Mizar 伴生端中负责向 RivalHub 服务端持续推送实时比赛快照的核心传输类。它维护两份状态：一是每场源上正在进行的 `LiveDeliveryState`，反映当前帧的接收结果、失败原因和诊断阈值；二是整个交付执行上下文 `RivalHubDeliveryState`，控制网络退避、连续失败次数、控制权失败信息以及最后一次被接受的时间。

该类的关键设计目标是保证：同一时刻只有一份有效 LIVE 请求在飞；不同播放程序或匹配项之间不会互相污染投递句柄；网络与接收端问题有清晰的可观测计数；重复上报被抑制；授权丢失或诊断阈值触发时，调用方能快速重新获取源并恢复投递。

本文逐字段解释两个状态对象的语义，说明重置入口的清理约定，拆解 `sendLive` 的 suppression、校验、节流、请求构造、响应安全读取、结果判定、计数器更新、recovered 检测与异常传播，最后给出常见 suppression 原因的定位方法。

## 项目结构

`RivalHubEventTransport` 位于伴生端比赛上下文的传输层，不直接依赖浏览器渲染路径，而是通过宿主抽象完成授权、HTTP 请求、业务事件上报、诊断日志与错误包装。它的测试用例则用 `fetch` 与虚拟计时器验证 suppression、节流与 recovered 检测逻辑。

```mermaid
graph TB
  Host["主机 RivalHubEventTransportHost<br/>安装信息、当前源、停止比赛、suppression、时间"]
  Transport["RivalHubEventTransport<br/>LIVE 与可靠事件交付"]
  Control["RivalHubDeliveryState<br/>全局交付控制"]
  Delivery["LiveDeliveryState<br/>当前帧投递细节"]
  Counter["liveCounters<br/>attempted/accepted/dropped/<br/>authorizationLost/suppressed/failed/recovered"]
  Test["单元测试 rivalhub-event-transport.test.ts"]

  Host --> Transport
  Transport --> Control
  Control --> Delivery
  Transport --> Counter
  Test --> Transport
```

[该图为概念性结构图，不映射单一源码行，因此不提供图表来源]

## 核心组件

### LiveDeliveryState

`LiveDeliveryState` 描述“一次投放执行”内的帧级状态。它是每段有效 executionKey 独立维护的对象，不会因为其它匹配的失败而被误改。

| 字段 | 类型 | 语义 | 初始值 | 关键变化点 |
|---|---:|---|---:|---|
| `status` | `'idle' \| 'accepted' \| 'dropped' \| 'failing'` | 当前帧所处的投递状态。`idle` 表示尚未成功；`accepted` 表示最近一帧已被接收端接受；`dropped` 表示接收方明确丢弃；`failing` 表示持续未成功且可能进入诊断通知窗口。 | `'idle'` | 收到 accepted 后清零重建；非 dropped 失败保持或转为 failing；连续未接受达到阈值时标记为 failing。 |
| `cursor` | 快照游标或 `null` | 当前帧的执行句柄，即真正被放入 HTTP 请求体的 `LiveSnapshotV1.cursor`。它是 `beginDeliveryExecution` 比较执行范围是否变化的数据锚点。 | `null` | `beginDeliveryExecution` 初次建立；`sendLive` 每次记录本次提交的结果游标。 |
| `reason` | `string \| null` | 上次未接受的原因摘要，例如 `receiver_accepted`、`timeout`、`network_failed`、`response_too_large` 等。 | `null` | 非 dropped 失败分支写入；accepted 分支设为 `null`。 |
| `failure` | `LiveFailure \| undefined` | 上一次失败的阶段证据，包含 fetch/response/read/validate/cancel/parse/acceptance 位置及错误对象、HTTP 状态、服务端日期与发送时间。 | `undefined` | `catch` 分支填充；后续非 dropped 失败若已有旧证据则保留旧值，避免覆盖更有价值的最新上下文。 |
| `consecutiveUnaccepted` | `number` | 自上一帧 accepted 以来连续未接受的计数。达到 `5` 且持续时间超过 `10_000` 毫秒时，才产生一次诊断通知。 | `0` | 每次非 dropped 失败递增；接受后重建对象归零。 |
| `since` | `number \| null` | 本次失败窗口的首次失败时间戳。用于计算 `durationMs` 和决定 10 秒阈值。 | `null` | 第一个非 dropped 失败时写入 `monotonicNow()`，后续同窗口复用。 |
| `notified` | `boolean` | 标志“本轮窗口内已发出 `live` 诊断”。防止对同一失败周期反复报警。 | `false` | 阈值命中后置为 `true`；recovered 后重建对象再次为 `false`。 |

`LiveDeliveryState` 并不单独暴露给外部消费者；对外视图由 `liveDeliveryView` 以 `status`、`cursor`、`reason`、`failure`、`consecutiveUnaccepted` 和基于 `since` 计算的 `durationMs` 组成。这有助于界面或监控系统显示“已经多久没有成功”，同时避免把内部 `notified` 等实现细节泄露出去。

**本节来源**
- [rivalhub-event-transport.ts:21-37](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L21-L37)
- [rivalhub-event-transport.ts:156-168](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L156-L168)

### RivalHubDeliveryState

`RivalHubDeliveryState` 是 `RivalHubEventTransport` 实例上持久存在的交付控制状态。它把跨帧的退避、连续失败、控制权失败与最后一次接受时间汇聚在一起。

| 字段 | 类型 | 语义 | 初始值 | 关键变化点 |
|---|---:|---|---:|---|
| `controlFailure` | `string \| null` | 面向控制通道诊断的控制面失败原因，如 `authorization_expired`、`permission_denied`、`context_conflict` 等。 | `null` | `setControlFailure` 写入；`resetForNewClaim` 清空；`accepted` 后清空；LIVE 非 dropped 失败时可能更新。 |
| `controlFailureKey` | `string \| null` | 与 `controlFailure` 绑定的执行键。用于判断失败是否仍适用于当前执行范围。 | `null` | `setControlFailure`、`resetForNewClaim`、`sendLive` 非 dropped 失败更新。 |
| `nextLiveAt` | `number` | 下一次允许重试的最早单调时间点。超出该时间前，`sendLive` 会输出 `network_backoff`  suppressed 观察。 | `0` | 非 dropped 失败时按 `liveFailures` 指数衰减；transient network 基础值为 2000，receiver 基础值为 8000；受 `2^(min(failures,4)) * 500` 上限保护。 |
| `liveFailures` | `number` | 同类连续失败计数器。只有失败种类与上一次相同时才会递增；种类变化时从 1 重新开始。 | `0` | 非 dropped 失败递增；recovered 时归零。 |
| `liveFailureKind` | `'transport' \| 'receiver' \| null` | 区分传输层瞬断与接收方拒绝。这对设置下一延迟的基准很重要。 | `null` | `failed` 分支根据网络错误码或 `reason` 是否为 HTTP 状态码决定。 |
| `lastAcceptedAt` | `number` | 最近一次成功接受的时间。`liveStatusForCursor` 用它判断是否属于 15 秒内的“刚被接受”。 | `0` | `accepted` 分支更新。 |
| `liveDelivery` | `LiveDeliveryState` | 当前帧投递状态的容器。重置时整块替换为新对象，而不是只改属性。 | 含空 cursor 的 idle 对象 | `beginDeliveryExecution`、`resetForNewClaim`、`accepted`、所有失败分支均替换对象。 |

```mermaid
classDiagram
  class RivalHubDeliveryState {
    +string controlFailure
    +string controlFailureKey
    +number nextLiveAt
    +number liveFailures
    +string liveFailureKind
    +number lastAcceptedAt
    +LiveDeliveryState liveDelivery
  }

  class LiveDeliveryState {
    +string status
    +cursor
    +string reason
    +LiveFailure failure
    +number consecutiveUnaccepted
    +number since
    +boolean notified
  }

  class LiveFailure {
    +string stage
    +number httpStatus
    +string serverDate
    +string sentAt
    +string body
    +LiveErrorEvidence error
  }

  RivalHubDeliveryState --> LiveDeliveryState : "持有"
  LiveDeliveryState --> LiveFailure : "可选引用"
```

**图表来源**
- [rivalhub-event-transport.ts:19-37](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L19-L37)
- [rivalhub-event-transport.ts:98-117](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L98-L117)

**本节来源**
- [rivalhub-event-transport.ts:39-48](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L39-L48)
- [rivalhub-event-transport.ts:117-154](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L117-L154)

### 辅助统计对象

除两个核心状态外，`RivalHubEventTransport` 还维护一个 `liveCounters`：

- `attempted`：发起的 LIVE 请求数。
- `accepted`：成功被接受数。
- `dropped`：被接收方显式丢弃数。
- `authorizationLost`：授权失效分支计数。
- `suppressed`：被 match_stopped、another_producer_active、source_paused、authority_unconfirmed、source_draining、source_unavailable、match_mismatch、producer_mismatch、session_mismatch、network_backoff 拦截的请求数。
- `failed`：其余失败计数。
- `recovered`：在一次 non-accepted/non-dropped outcome 之后，遇到同一 matchId 的 accepted 时增加。

`observeLive` 还会把 snapshot、outcome、map、capability、httpStatus、sentAt、serverDate、receiptScope 等业务字段一并上报给宿主；其 `try/catch` 确保业务 sink 抛错不会影响真实投递行为。

**本节来源**
- [rivalhub-event-transport.ts:118-127](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L118-L127)
- [rivalhub-event-transport.ts:138-155](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L138-L155)

## 架构总览

`sendLive` 是一次完整的四赫兹投递生命周期。下图展示其主流程分支。

```mermaid
flowchart TD
  Start(["sendLive 入口"])
  FetchSource["获取 host.source()"]
  SuppressionCheck{"检查 suppression"}
  Stopped["match_stopped"]
  ProducerActive["another_producer_active"]
  Paused["source_paused"]
  Authority["authority_unconfirmed"]
  Draining["source_draining"]
  SourceValidation{"源和 session 匹配"}
  Missing["source_missing"]
  MatchMismatch["match_mismatch"]
  ProducerMismatch["producer_mismatch"]
  SessionMismatch["session_mismatch"]
  BeginExecution["beginDeliveryExecution 同步 cursor 与 backoff"]
  BackoffCheck{"nextLiveAt 已到？"}
  PacingCheck{"liveSendDelayMs 可用？"}
  BuildRequest["构造 JSON 并记录 nextLiveRequestAt"]
  FetchPhase["fetch /api/mizar/live"]
  ReadBody["限制 4096 字节读取"]
  ParseValidate["JSON 解析与形状校验"]
  Accepted["accepted=true"]
  Dropped["receiver 明确丢弃"]
  Failure["catch 分支生成 LiveFailure"]
  ScopeGuard{"源或 deliveryExecution 是否变化"}
  Observe["observeLive 统计与上报"]
  Recovered{"同一 matchId、上次非 accepted/dropped"}
  UpdateState["更新 nextLiveAt、kind、controlFailure"]
  NotifyThreshold["连续 5 次且 10 秒 → onDiagnostic"]
  ThrowUnavailable{"lostAuthority 或 newlyNotified"}
  End(["结束"])

  Start --> FetchSource
  FetchSource --> SuppressionCheck
  SuppressionCheck -->|match_stopped| Stopped
  SuppressionCheck -->|another_producer_active| ProducerActive
  SuppressionCheck -->|source_paused| Paused
  SuppressionCheck -->|authority/unconfirmed| Authority
  SuppressionCheck -->|draining| Draining
  SuppressionCheck -->|无| SourceValidation
  SourceValidation -->|缺失| Missing
  SourceValidation -->|match| MatchMismatch
  SourceValidation -->|producer| ProducerMismatch
  SourceValidation -->|session| SessionMismatch
  SourceValidation -->|匹配| BeginExecution
  SuppressionCheck --> End
  Stopped --> End
  ProducerActive --> End
  Paused --> End
  Authority --> End
  Draining --> End
  Missing --> End
  MatchMismatch --> End
  ProducerMismatch --> End
  SessionMismatch --> End
  BeginExecution --> BackoffCheck
  BackoffCheck -->|未到| SuppressedBackoff["suppressed network_backoff"]
  BackoffCheck -->|已到| PacingCheck
  PacingCheck -->|不可用| End
  PacingCheck -->|可用| BuildRequest
  BuildRequest --> FetchPhase
  FetchPhase --> ReadBody
  ReadBody --> ParseValidate
  ParseValidate --> Accepted
  ParseValidate --> Dropped
  ParseValidate --> Failure
  Accepted --> ScopeGuard
  Dropped --> ScopeGuard
  Failure --> ScopeGuard
  ScopeGuard -->|变化| Unavailable["抛出 rivalhub_live_unavailable"]
  ScopeGuard --> Observe
  Observe --> UpdatedState["更新 accepted/dropped/failed 计数"]
  UpdatedState --> Recovered
  Recovered -->|满足条件| IncrementRecovered["recovered++"]
  Recovered --> NonDropped{"是否非 dropped"}
  NonDropped -->|是| UpdateState
  NonDropped -->|否| NotifyThreshold
  UpdateState --> NotifyThreshold
  NotifyThreshold --> ThrowUnavailable
  ThrowUnavailable -->|是| End
  ThrowUnavailable -->|否| End
```

**图表来源**
- [rivalhub-event-transport.ts:243-586](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L243-L586)

**本节来源**
- [rivalhub-event-transport.ts:243-586](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L243-L586)

## 详细组件分析

### beginDeliveryExecution 的执行范围同步与重置语义

`beginDeliveryExecution(source, cursor)` 是每帧提交前强制执行的执行范围对齐步骤。它的工作顺序是：

1. 使用 `executionKey(cursor)` 得到本次 frame 的执行键。
2. 如果 `source.deliveryExecution` 已经等于该键，返回，不做任何重置。这是高频调用时的短路优化，避免重复清空状态导致诊断窗口无法正确累积。
3. 写入 `source.deliveryExecution = execution`。
4. 调用 `resetLiveBackoff()`，清除全局 `nextLiveAt`、`liveFailures`、`liveFailureKind`。
5. 用全新 `LiveDeliveryState` 覆盖 `state.liveDelivery`，cursor 指向本帧游标，status 回到 `idle`，累计计数与 `notified` 全部复位。

因此，当新的 `matchId`、`producerInstanceId`、`liveSessionId` 或任意影响 `executionKey` 的字段出现时，旧的失败累积立即失效；反之，同一 execution 中的多次失败可以持续累加，使 10 秒 5 次的诊断阈值能够生效。

```mermaid
flowchart TD
  Entry(["beginDeliveryExecution"])
  Key["执行键=executionKey(cursor)"]
  Compare{"source.deliveryExecution 等于新键？"}
  NoChange["直接返回"]
  NewScope["设置 source.deliveryExecution"]
  ResetBackoff["resetLiveBackoff"]
  ResetDelivery["替换 new LiveDeliveryState"]
  Exit(["返回"])

  Entry --> Key --> Compare
  Compare -->|是| NoChange --> Exit
  Compare -->|否| NewScope --> ResetBackoff --> ResetDelivery --> Exit
```

**图表来源**
- [rivalhub-event-transport.ts:313-328](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L313-L328)

**本节来源**
- [rivalhub-event-transport.ts:313-328](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L313-L328)

### sendLive 的 suppression 与源匹配校验

`sendLive` 首先读取 `host.source()`，然后按照固定优先级检查 suppression：

| 检查顺序 | 条件 | suppression 原因 | 行为 |
|---|---|---|---|
| 1 | `stoppedMatchId() === snapshot.matchId` | `match_stopped` | 仅 observe，不抛错。 |
| 2 | `isLiveSuppressed(snapshot)` 为真 | `another_producer_active` | 仅 observe，不抛错。 |
| 3 | `source.paused` | `source_paused` | 仅 observe，不抛错。 |
| 4 | `liveAuthorityRejected || leaseLost` | `authority_unconfirmed` | 仅 observe，不抛错。 |
| 5 | `source.draining` | `source_draining` | 仅 observe，不抛错。 |
| 6 | 无匹配以上 | 继续走正常投递路径。 | — |

任一 suppression 都会把 `liveOutcome` 记为 `suppressed` 并通过 `observeLive` 上报，然后直接 return。这意味着这些路径不会产生任何 HTTP 请求，也不会修改 `state.liveDelivery`。

紧接着是更强的身份校验：

- 没有 `source` 时，记录 `source_unavailable` 与 `source_missing`。
- `source.matchId !== snapshot.matchId` 时，记录 `source_unavailable` 与 `match_mismatch`。
- `source.producerInstanceId !== snapshot.cursor.producerInstanceId` 时，记录 `source_unavailable` 与 `producer_mismatch`。
- `source.liveSessionId !== snapshot.cursor.liveSessionId` 时，记录 `source_unavailable` 与 `session_mismatch`。

无论哪个 mismatch，都会 `throw new Error('rivalhub_live_unavailable')`。这个异常向上冒泡后由调用方捕获，通常是让上层重新 claim 或重新拉取 source。

```mermaid
sequenceDiagram
  participant Caller as "调用方"
  participant Transport as "RivalHubEventTransport"
  participant Host as "RivalHubEventTransportHost"
  participant Network as "后端 /api/mizar/live"

  Caller->>Transport: sendLive(snapshot)
  Transport->>Host: source()
  Host-->>Transport: ExactSource 或 null
  Transport->>Host: stoppedMatchId()/isLiveSuppressed()
  alt match_stopped
    Transport->>Host: business("business_live", suppressed)
    Transport-->>Caller: undefined
  else another_producer_active/source_paused/authority_unconfirmed/source_draining
    Transport->>Host: business("business_live", suppressed)
    Transport-->>Caller: undefined
  else source 缺失或身份不匹配
    Transport->>Host: business("business_live", suppressed, source_unavailable)
    Transport-->>Caller: 抛出 rivalhub_live_unavailable
  end
```

**图表来源**
- [rivalhub-event-transport.ts:255-301](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L255-L301)

**本节来源**
- [rivalhub-event-transport.ts:255-301](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L255-L301)

### 节流：nextLiveRequestAt、LIVE_SEND_INTERVAL_MS 与 liveSendDelayMs()

LIVE 投递有两层节流：

1. **全局回退窗口**：非 dropped 失败会更新 `state.nextLiveAt`。该时间来自 `monotonicNow()`，若当前时间早于该值，`sendLive` 记录 `suppressed: network_backoff` 并直接返回。这是应对服务端过载的全局冷却。
2. **单实例请求间隔**：每次准备 POST 前，先把 `this.nextLiveRequestAt` 设为 `monotonicNow() + 250`。调用方通常通过 `liveSendDelayMs()` 查询剩余等待时间，并在可发区间到来后才再提供下一个 snapshot。这样最多保持 4Hz 的发布速率，同时在仍有请求 in-flight 时不会堆积批量历史。

此外，`sendLive` 末尾还有一个额外保护：只要 `liveSendDelayMs() > 0` 就立即返回，不允许并发请求。这使得即使上游生产者以更高频率产出 snapshot，也只会提交最新的帧。

**本节来源**
- [rivalhub-event-transport.ts:241-242](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L241-L242)
- [rivalhub-event-transport.ts:303-307](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L303-L307)
- [rivalhub-event-transport.ts:334-337](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L334-L337)

### HTTP POST /api/mizar/live 请求构造与资源释放

成功通过 suppression 与身份校验后，`sendLive` 的完整网络动作包括：

| 步骤 | 处理逻辑 |
|---|---|
| 构建主体 | 将 snapshot 序列化为 JSON。LIVE 是 disposable 请求，不应缓存旧帧。 |
| 更新全局间隔 | `nextLiveRequestAt = monotonicNow() + 250`。 |
| 计数 | `attempted++`。 |
| 超时信号 | 使用 4000ms 的 AbortSignal。 |
| URL | `${installation.baseUrl}/api/mizar/live`。 |
| 方法 | `POST`，`redirect: 'manual'`。 |
| Header | `authorization: Bearer ${credential}`、`content-type: application/json`、`x-rivalhub-authority: authorityRevision`。 |
| 读取 Date | 若响应头 `date` 是可解析时间，保存为 `serverDate`。 |
| ok/429 分支 | 标记 stage 为 `read`，开始流式读取响应体。 |
| 其它状态码 | 记录 `http_${status}`，并把 `lostAuthority` 设为 true 当状态为 401 或 403；随后取消 body。 |
| 取消读取 | `reader?.cancel()` 与 `releaseLock()` 确保网络连接归还，即便解析提前失败。 |

LIVE 请求不重试，也不记录远程详情或完整 URL 到诊断；错误只包含阶段与受控的错误证据。

**本节来源**
- [rivalhub-event-transport.ts:339-371](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L339-L371)
- [rivalhub-event-transport.ts:373-399](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L373-L399)

### 响应体限制 4096 字节与安全读取

LIVE 响应采用“先读、后判”的流式结构：

1. 从响应体获取 reader。
2. 循环 `reader.read()`，累计字节。
3. 一旦 `bytes > 4096`，立刻抛出具有 `name='LiveResponseLimitError'`、`code='LIVE_RESPONSE_TOO_LARGE'` 的错误。
4. 若读取过程中发生异常，`readFailed=true` 并保存错误。
5. 尝试 `reader.cancel()`；若此前已失败，则将 cancel 异常作为最终失败，并把 stage 设置为 `cancel`。
6. 释放 reader lock。
7. 进入 `parse` 阶段进行 JSON 解析。
8. 进入 `validate` 阶段做形状校验。

此策略保证即使远端恶意或错误地返回超大正文，也会在读满 4096 字节后立即放弃，避免内存爆炸，也避免把服务端调试文本带入诊断数据。

**本节来源**
- [rivalhub-event-transport.ts:401-439](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L401-L439)

### accepted 与 dropped 判定规则

响应体形状必须是一个对象：不能是 `null`、基本类型、数组，并且在 `response.ok` 情况下必须包含布尔型 `accepted`。否则进入 `LIVE_RESPONSE_INVALID` 错误分支。

具体判定如下：

| 响应情况 | `accepted` | `dropped` | reason |
|---|---|---|---|
| `ok=true` 且 `accepted===true` | 是 | 否 | `receiver_accepted` |
| `ok=true` 且 `accepted===false`，reason 是 `frame_expired`、`contended`、`delivery_dropped` | 否 | 是 | 原样透传的 reason |
| `429` 且 reason 是 `capacity` | 否 | 是 | `capacity` |
| `ok=true`、`accepted=false` 但不在允许列表中 | 否 | 否 | `unknown_rejection` |
| 服务端返回 reason=`broadcast_unavailable` | 否 | 否 | `broadcast_unavailable` |
| `ok=false` 或 `429` 且未被识别为 dropped | 否 | 否 | `http_429` 或对应 HTTP 状态码 |

值得注意的是，“dropped”代表接收端知道这一帧应被丢弃；而“failed”则包含网络失败、超时、非法响应等仍需重发的情况。

**本节来源**
- [rivalhub-event-transport.ts:441-457](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L441-L457)
- [rivalhub-event-transport.ts:459-475](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L459-L475)

### observeLive 与 recovered 检测

`observeLive` 的行为如下：

1. 以 outcome 为 key 递增对应 counter。
2. 若 outcome 是 `accepted`，且 `snapshot.matchId === this.lastLiveMatch`，且 `lastLiveOutcome` 存在且不等于 `accepted` 与 `dropped`，则认为实现了 recovery，`recovered++`。
3. 写入 `lastLiveMatch=snapshot.matchId` 和 `lastLiveOutcome=accepted`。
4. 调用 `business('business_live', snapshot, fields)`，补充 mapId、mapName、liveOutcome、liveCounters，并在 recovered 为真时附加 `{ recovered: true }`。
5. 整个上报包裹 `try/catch`，确保业务 sink 不影响真实投递。

recovered 的条件相当克制：它要求同一 matchId、上次 outcome 确实是非 accepted 且非 dropped，这样才能表明投递链恢复了健康。单元测试中“被 suppression 阻断后又恢复”的场景正是利用 suppressed 作为非 accepted 的非 dropped 前态来触发了 recovered。

**本节来源**
- [rivalhub-event-transport.ts:129-155](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L129-L155)
- [rivalhub-event-transport.test.ts:46-97](file://apps/companion/test/rivalhub-event-transport.test.ts#L46-L97)

### authorizationLost 与 rivalhub_live_unavailable 的传播

LIVE 路径上有三个位置会抛出 `rivalhub_live_unavailable`：

| 位置 | 触发条件 | 影响 |
|---|---|---|
| 源或 session 校验失败 | source 缺失、match/mode/session 不匹配 | 立即 throw；调用方重新拉取或重新 claim 源。 |
| scope 变更守卫 | `source()` 已变化或 `source.deliveryExecution` 已离开本 execution | 先以 `response_after_scope_change` 上报，然后 throw。 |
| 最后统一判断 | `lostAuthority || newlyNotified` | 表示授权失效或诊断阈值已达到。 |

`lostAuthority` 是在 HTTP 状态码为 401 或 403 时置位；随后代码会把 `source.liveAuthorityRejected = true` 写回。由于 `sendLive` 的 suppression 分支优先检查 `liveAuthorityRejected`，下一次投递会转为 `authority_unconfirmed` suppression，形成清晰的自愈闭环。

此外，若 `accepted` 分支发现 previous `notified` 为真，会主动调用 `onDiagnostic('live_recovered', ...)` 表示失败窗口恢复。这是一个从 `failing` 恢复到 healthy 的双向可见信号。

**本节来源**
- [rivalhub-event-transport.ts:284-288](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L284-L288)
- [rivalhub-event-transport.ts:518-533](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L518-L533)
- [rivalhub-event-transport.ts:575-585](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L575-L585)

### 三个重置入口的清理语义对比

```mermaid
flowchart LR
  A["resetLiveBackoff()"]
  B["resetForNewClaim()"]
  C["beginDeliveryExecution(source, cursor)"]

  A1["nextLiveAt=0"]
  A2["liveFailures=0"]
  A3["liveFailureKind=null"]

  B1["controlFailure=null"]
  B2["调用 resetLiveBackoff()"]
  B3["替换全新 liveDelivery<br/>cursor/null、status/idle、<br/>consecutive=0、since/null、notified=false"]

  C1["executionKey 不变时跳过"]
  C2["设置 source.deliveryExecution"]
  C3["调用 resetLiveBackoff()"]
  C4["替换 liveDelivery 并绑定本 cursor"]

  A --> A1 --> A2 --> A3
  B --> B1 --> B2 --> B3
  C --> C1 --> C2 --> C3 --> C4
```

**图表来源**
- [rivalhub-event-transport.ts:157-173](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L157-L173)
- [rivalhub-event-transport.ts:313-328](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L313-L328)

**本节来源**
- [rivalhub-event-transport.ts:157-173](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L157-L173)
- [rivalhub-event-transport.ts:313-328](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L313-L328)

### 非 dropped 失败后的 backoff 与控制通道更新

若本次结果是 dropped，LIVE 投递不调整全局回退，只是记录 dropped 结果，然后走到最后的 `consecutiveUnaccepted + 1` 窗口更新；这使接收端拒绝可以快速重发，而不被 2~8 秒级别的网络退避拖累。

若非 dropped 失败，代码会：

1. 提取 `rootNetworkCode`；若 `httpStatus` 为 null，且 reason 是 `timeout`，或 reason 是 `network_failed` 且底层 code 属于 `ECONNRESET`、`ECONNREFUSED`、`ENETUNREACH`、`EHOSTUNREACH`、`EAI_AGAIN`、`ETIMEDOUT`、`UND_ERR_SOCKET`、`UND_ERR_CONNECT_TIMEOUT`，则认定为 transient transport。
2. 把 `liveFailureKind` 更新为 `transport` 或 `receiver`。
3. 若新旧 kind 相同则 `liveFailures++`，否则从 1 开始。
4. 把 `nextLiveAt` 设为 `monotonicNow() + min(base, 500 * 2^min(liveFailures, 4))`，其中 base 为 2000（transport）或 8000（receiver）。
5. 用 `failureExecutionKey(snapshot)` 作为 `controlFailureKey`，并把 `controlFailure` 设为 HTTP 状态码错误对应的语义化名称或直接使用 reason。

此后 `LiveDeliveryState` 的 status 会在 dropped 且 previously 不是 failing 时变为 `dropped`，否则变为 `failing`；`since` 只在第一个失败处设置；`consecutiveUnaccepted` 始终递增。

**本节来源**
- [rivalhub-event-transport.ts:535-574](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L535-L574)

### 诊断通知阈值：consecutiveUnaccepted 与 notified

诊断通知的关键条件是：

- 不是 dropped；
- `notified` 仍为 false；
- `consecutiveUnaccepted >= 5`；
- `since` 至当前时间的差值大于等于 10000 毫秒。

满足后，`status` 会被强制设为 `failing`，`notified` 置为 true，`newlyNotified = true`，并向 `onDiagnostic('live', ...)` 报告 `count`、`durationMs` 与失败 stage。同时，因为 `newlyNotified` 为 true，函数末段的 `lostAuthority \|\| newlyNotified` 会抛出 `rivalhub_live_unavailable`，迫使上层重新获取源或重试 claim。

下一次 success 会重建 `LiveDeliveryState`，`notified` 变回 false；下一次失败窗口则会再次有机会告警，直到成功打破它。

**本节来源**
- [rivalhub-event-transport.ts:575-585](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L575-L585)

## 依赖分析

`RivalHubEventTransport` 的输入完全来自 `RivalHubEventTransportHost` 抽象，这使它可以脱离实际后端、安装服务与 UI 独立测试。

| 依赖 | 方向 | 职责 |
|---|---|---|
| `host.authorization.request` | 入 | 可靠事件 V2 走授权封装，LIVE 直接走原始 `fetchImpl`。 |
| `host.fetchImpl` | 入 | 向后端 `/api/mizar/live` 发起一次性 POST。 |
| `host.installation` | 入 | 返回 baseUrl、credential、installationId；为空会导致 reliable v2 走 installation_missing，但 LIVE 构造 URL 时会直接访问。 |
| `host.source` | 入 | 每次投递都重新读取，以便检测到 scope 变化。 |
| `host.stoppedMatchId` | 入 | match 停止时 suppression。 |
| `host.isLiveSuppressed` | 入 | 其它设备活跃时的 suppression。 |
| `host.monotonicNow` | 入 | 所有节流、超时、回退与 duration 的统一时间源。 |
| `host.business` | 出 | 上报 `business_live` 与 `business_reliable`。 |
| `host.onDiagnostic` | 出 | `live`、`live_recovered` 诊断。 |
| `host.originalError` | 出 | 原始网络错误输出，便于日志系统收集。 |
| `host.failureExecutionKey` | 入 | 把 snapshot 映射为控制通道失败归属键。 |
| `@mizar/protocol/output` | 入 | `LiveSnapshotV1`、`ReliableEventV2` 类型。 |
| `../output/reliable-delivery.js` | 入 | `RELIABLE_SEND_TIMEOUT_MS`、`ReliableDeliveryResult`。 |
| `./rivalhub-http-errors.js` | 入 | `liveErrorEvidence`、`liveTimeout`、`readReliableBody`、`requestFailureCode`、`requestFailureReason`、`rootNetworkCode`。 |
| `./rivalhub-source.js` | 入 | `executionKey`，用于比对 frame 所属执行范围。 |

```mermaid
graph LR
  Host["RivalHubEventTransportHost"]
  Transport["RivalHubEventTransport"]
  Protocol["@mizar/protocol/output"]
  Reliable["reliable-delivery"]
  Errors["rivalhub-http-errors"]
  Source["rivalhub-source"]

  Host --> Transport
  Transport --> Protocol
  Transport --> Reliable
  Transport --> Errors
  Transport --> Source
```

**图表来源**
- [rivalhub-event-transport.ts:1-18](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L18)
- [rivalhub-event-transport.ts:49-96](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L49-L96)
- [rivalhub-event-transport.ts:243-586](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L243-L586)

**本节来源**
- [rivalhub-event-transport.ts:1-18](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L18)
- [rivalhub-event-transport.ts:49-96](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L49-L96)

## 性能考量

`RivalHubEventTransport` 已在多个地方显式避免不必要开销：

- 每次投递都重新读取 `source()`，从而天然支持上游 replacement，而不需要强一致的内部 cache invalidation。
- `beginDeliveryExecution` 在 execution 不变时短路返回，避免高频调用下的无意义重置。
- `LiveDeliveryState` 以整对象替换方式更新，减少隐藏状态漂移风险，代价是分配少量临时对象，代价远低于长驻复杂对象共享带来的竞态。
- 节流同时使用 250ms `nextLiveRequestAt` 与 2~8 秒级 `nextLiveAt`，避免无效请求打满远端。
- 响应体读上限为 4096 字节，且使用流式 reader，不构造大字符串后再 parse。
- 失败证据只记录必要阶段与错误对象，并在 catch 中阻止无限堆叠更严重场景；body 字段存在于结构定义中，但 LIVE 主路径不自动填充，符合“可丢弃请求不留日志”的设计约束。
- `buffered` 的 try/catch 保障业务事件上报不会成为性能瓶颈或投递阻塞点。

**本节来源**
- [rivalhub-event-transport.ts:138-155](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L138-L155)
- [rivalhub-event-transport.ts:313-328](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L313-L328)
- [rivalhub-event-transport.ts:401-439](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L401-L439)
- [rivalhub-event-transport.ts:575-585](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L575-L585)

## 故障排查指南

### source_unavailable

当 `sendLive` 无法拿到有效 source，或 snapshot 与 source 的 match、producer、session 不一致时，`liveOutcome` 为 `suppressed`，`reason` 为 `source_unavailable`，并追加二级 reason：

| 二级原因 | 含义 | 建议 |
|---|---|---|
| `source_missing` | `source()` 返回 null | 检查安装进程、竞争者 claim 流程与 `host.source()` 初始化时机。 |
| `match_mismatch` | `source.matchId !== snapshot.matchId` | 检查多场比赛切换时是否保留了旧 snapshot 的 producer/session。 |
| `producer_mismatch` | `source.producerInstanceId` 不同 | 通常意味着 OBS 或其他采集程序重启或更换。 |
| `session_mismatch` | `source.liveSessionId` 不同 | 典型表现是源重新启动或直播会话重置，此时应当让上层重新获取 source 并 `beginDeliveryExecution`。 |

由于这些路径一律抛出 `rivalhub_live_unavailable`，调用方不应静默吞掉：应重新 claim，并在新 source 上再次调用 `beginDeliveryExecution`。

### match_stopped

`stoppedMatchId() === snapshot.matchId` 时会 suppression。这是正常的业务关闭信号，不需要重试源；只需要确认 UI 与比赛列表已同步。

### another_producer_active

来自 `isLiveSuppressed(snapshot)`。这说明另一个设备或实例宣称了对该比赛的独占权。排查重点应是抢占协议、安装 id 冲突或 `host.isLiveSuppressed` 的实现是否因网络状态未刷新而产生误判。测试用例验证了 suppression 不触发网络请求，且 take over 后可立即恢复。

### source_paused

`source.paused` 为真时 suppression。暂停结束后需重新投递；若暂停长期持续，应观察上层是否在合适时机重新启用生产链路。

### authority_unconfirmed

当 `source.liveAuthorityRejected` 为真或 `leaseLost` 为真时 suppression。若它在 `sendLive` 中被观察到，很可能之前已经发生过 401/403 或 `lostAuthority` 分支。此时应让上层检查令牌、authority revision 与租约有效性。

### source_draining

`source.draining` 为真时 suppression，用于源退役或迁移阶段。

### network_backoff

当 `now < state.nextLiveAt` 时，`liveOutcome` 为 `suppressed`，`reason` 为 `network_backoff`。它会消耗 `attempted` 之前的 attempt 计数，但不产生新请求。排查时要同时查看 `liveFailures`、`liveFailureKind`、`controlFailure` 与 `controlFailureKey`：

- `liveFailureKind` 是 `transport` 时，通常对应网络层瞬断或连接类错误。
- `liveFailureKind` 是 `receiver` 时，多为远端应用层拒绝，此时回退基准更长。
- `controlFailure` 若落入 `authorization_expired`、`permission_denied`、`context_conflict`，需要转查控制层鉴权或权限变更。
- 其他 `controlFailure` 则是原始 reason 或 HTTP 状态码语义化结果。

### 其它常见状态

| 状态或指标 | 排查要点 |
|---|---|
| `response_too_large` | 服务端 `/api/mizar/live` 返回正文超过 4096 字节；应修复远端响应而非放宽限制。 |
| `invalid_response` | 响应不是合法 JSON，或在 `ok` 下缺少布尔 `accepted`。检查中间代理改写或降级模板。 |
| `network_failed` | 常见原因由 `rootNetworkCode` 与网络 code 共同确定。 |
| `timeout` | 超时需要结合 `signal` 的 4000ms 与上游消费者调度一起查看。 |
| `response_cancel_failed` | 读取失败后取消 stream 也失败；关注网络层锁释放问题。 |
| `response_read_failed` | 可读流中断或解码异常。 |
| `authorizedExpired` / `authorityRejected` | 前者对应 401，后者对应 403 或其他非授权语义错误。 |
| `recovered: true` | 说明上次 outcome 是非 accepted 且非 dropped，且 matchId 保持不变。测试用例已覆盖由 suppression 到 accepted 的 recovered 路径。 |

**本节来源**
- [rivalhub-event-transport.ts:255-301](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L255-L301)
- [rivalhub-event-transport.ts:303-307](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L303-L307)
- [rivalhub-event-transport.ts:459-475](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L459-L475)
- [rivalhub-event-transport.ts:535-574](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L535-L574)
- [rivalhub-event-transport.test.ts:16-97](file://apps/companion/test/rivalhub-event-transport.test.ts#L16-L97)

## 结论

`RivalHubEventTransport` 通过 `LiveDeliveryState` 与 `RivalHubDeliveryState` 分离了“当前帧投递上下文”和“跨帧控制上下文”，从而让失败累积、网络退避、授权控制和诊断阈值能够各自独立演进而不互相污染。`beginDeliveryExecution` 用 `executionKey` 作为边界，使同一播放程序的连续失败可被统计，而换场次、换 producer 或换 session 时立即归零。`sendLive` 的 suppression、身份校验、节流、单次 bounded 网络请求、4096 字节响应限制、明确的 accepted/dropped 判定、`observeLive` 的 recovered 检测以及最终的 `rivalhub_live_unavailable` 抛出，共同构成一个可在生产环境下被准确追踪的 LIVE 生命周期。

排查时应优先从 `liveOutcome`、`reason`、`source_unavailable` 二级原因、`consecutiveUnaccepted`、`durationMs`、`liveFailureKind`、`controlFailure`、`controlFailureKey` 与 `recovered` 这几个维度定位问题，而不是直接假设网络故障。这样可以在短时间内区分出匹配切换、生产者重启、会话重置、远端拒绝、服务器过载、授权过期与真实 socket 失败等不同根因。