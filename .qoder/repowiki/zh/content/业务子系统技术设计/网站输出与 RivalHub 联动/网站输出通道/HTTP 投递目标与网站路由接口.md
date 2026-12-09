# HTTP 投递目标与网站路由接口

<cite>
**本文档引用的文件**
- [http-sink.ts](file://apps/companion/src/output/http-sink.ts)
- [reliable-delivery.ts](file://apps/companion/src/output/reliable-delivery.ts)
- [website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts)
- [routes.ts](file://apps/companion/src/output/routes.ts)
- [service.ts](file://apps/companion/src/output/service.ts)
- [reliable-outbox.ts](file://apps/companion/src/output/reliable-outbox.ts)
- [projector.ts](file://apps/companion/src/output/projector.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构概览](#架构概览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介
本文件系统化文档化 Companion 侧“HTTP 输出投递”能力与“网站端路由接口”。它覆盖以下主题：`HttpOutputConfig` 字段约束、`validateConfig` 安全检查、`createHttpReliableSink` 的可靠事件 POST 语义（请求头 / 超时控制 / 响应归一 / 重试判定）、`createHttpLiveSink` 的快照投递语义（失败即抛、无重试反馈）、环境变量装配 `configuredHttpOutputs(env)`，以及两个 Fastify GET 路由 `/local/v1/live-snapshot` 与 `/local/v1/reliable-output-status`。最后回到网站生命周期编排：`createWebsiteOutput` 如何按条件启用 ReliableOutbox、如何根据在线绑定判定选择 RivalHub 或回退 sink、如何决定延迟决策，以及 `registerWebsiteOutputRuntime` 在 onReady 阶段的执行顺序语义。

## 项目结构
HTTP 输出相关源码集中在 `apps/companion/src/output` 下，由数个小模块分工协作：

```mermaid
graph TB
  subgraph "output 模块"
    A["http-sink.ts<br/>配置校验 + HttpReliableSink + HttpLiveSink"]
    B["reliable-delivery.ts<br/>类型定义 + RELIABLE_SEND_TIMEOUT_MS"]
    C["reliable-outbox.ts<br/>SQLite 出队 + backoff 重排"]
    D["service.ts<br/>OutputService 调度/FLUSH_INTERVAL_MS"]
    E["projector.ts<br/>liveSnapshotBlockedReason / projectLiveSnapshotV1"]
    F["routes.ts<br/>/local/v1/* 路由注册"]
  end

  A --> B
  A --> D
  B --> C
  D --> C
  D --> E
  F --> D
```

**图表来源**
- [http-sink.ts:1-123](file://apps/companion/src/output/http-sink.ts#L1-L123)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [projector.ts:38-106](file://apps/companion/src/output/projector.ts#L38-L106)
- [routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)

**章节来源**
- [http-sink.ts:1-123](file://apps/companion/src/output/http-sink.ts#L1-L123)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [projector.ts:38-106](file://apps/companion/src/output/projector.ts#L38-L106)
- [routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)

## 核心组件

### HttpOutputConfig 与 validateConfig
`HttpOutputConfig` 是 HTTP 输出的统一输入契约，包含以下字段：

| 字段 | 类型 | 是否必填 | 说明 |
| --- | --- | --- | --- |
| `url` | `string` | 必填 | 投递目标地址，会被 `new URL(...)` 解析；协议必须为 `https:`，不能含用户名、密码、hash。 |
| `token` | `string` | 必填 | 鉴权令牌；trim 后非空且不允许出现 `\r` / `\n`。 |
| `timeoutMs` | `number` | 可选 | 请求超时毫秒数；缺省为 4000；必须是正有限数且不大于 4000。 |
| `fetch` | `typeof fetch` | 可选 | 自定义网络实现，供测试或浏览器环境替换原生 `fetch`。 |

`validateConfig(config)` 的安全检查行为如下：

1. 使用 `new URL(config.url)` 构造 URL，若非法则抛出；随后强制要求 `url.protocol === 'https:'`，否则视为配置无效。
2. 检查 URL 中不得携带用户信息（`username`、`password` 必须为空）以及 fragment（`hash` 必须为空）。
3. 校验 `token.trim()` 非空，并用正则 `/\r|\n/` 禁止换行符出现在 token 中——防止通过多行 payload 注入额外 HTTP 头。
4. 计算 `timeoutMs = config.timeoutMs ?? 4_000`，并要求 `Number.isFinite(timeoutMs)`、`timeoutMs > 0`、`timeoutMs <= 4_000`；任一项不满足则抛错。
5. 成功时返回解包后的 `{ url, timeoutMs }`，供下游重复消费。

异常码约定：
- URL 或 token 不合规则抛出 `http_output_config_invalid`。
- `timeoutMs` 越界抛出 `http_output_timeout_invalid`。

**章节来源**
- [http-sink.ts:5-29](file://apps/companion/src/output/http-sink.ts#L5-L29)

### createHttpReliableSink — 可靠事件投递
`createHttpReliableSink(config)` 返回一个 `ReliableEventSink`，其 `send(event, signal?)` 语义如下：

- **请求方式**：`POST url`，`redirect: 'manual'` 避免自动重定向绕过白名单。
- **请求头**：
  - `authorization: Bearer ${token}`
  - `content-type: application/json`
  - `x-rivalhub-authority: ${event.session.authorityRevision}`（强制字符串化，避免布尔/数字歧义）
- **请求体**：`JSON.stringify(event)`（`ReliableEventV2` 序列化结果）。
- **超时控制**：每次调用创建独立 `AbortController`，并用 `setTimeout(..., timeoutMs)` 驱动 `controller.abort()`；timer 用 `unref()` 释放进程存活占用。
- **信号融合**：当外部传入 `signal` 时使用 `AbortSignal.any([signal, controller.signal])`，二者任一中止即中断请求。
- **响应处理**：
  - 若被外部信号或 controller 中止，直接返回 `{ status: 'retry', error: 'timeout' }`。
  - 对 `response.ok`（2xx）尝试 `response.json()`；即使返回空体或非法 JSON，也视为接受，仅跳过 body 解析。若解析出对象且 `body.outcome === 'needs_attention'`，则在返回结构中透传 `{ outcome: 'needs_attention' }`；若 `body.warning` 是非空字符串，则透传 `{ warning }`。
  - 对其他状态码：先调用 `response.body?.cancel()` 消耗连接并捕获失败，再分类：
    - `status === 408`、`status === 429`、`status >= 500` → `{ status: 'retry', error: 'http_{statusCode}' }`
    - 其它错误码 → `{ status: 'rejected', error: 'http_{statusCode}' }`
  - 任何上层捕获（含网络层异常）→ `{ status: 'retry', error: error.message 或 'network_error' }`。
- **清理**：`finally` 中 `clearTimeout(timer)` 保证 timer 不会泄漏。

`ReliableDeliveryResult` 的类型契约为三态联合：`accepted`（可选带 `outcome` / `warning`）、`retry`（可选 `error`）、`rejected`（必带 `error`）。

**章节来源**
- [http-sink.ts:31-86](file://apps/companion/src/output/http-sink.ts#L31-L86)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)

### createHttpLiveSink — 快照投递
`createHttpLiveSink(config)` 返回一个 `LiveSnapshotConsumer`，其 `send(snapshot)` 语义与可靠投递有本质区别：

- 同样构造 AbortController + 超时定时器（`unref()`），同样设置 `authorization` / `content-type` 头，并将 `LiveSnapshotV1` 序列化为 JSON。
- 不设置 `x-rivalhub-authority` 头（该字段只对可靠事件有意义）。
- 成功后 `await response.body?.cancel()` 回收响应体，然后判断 `response.ok`：**非 2xx 则抛出 `snapshot_http_delivery_failed`**。
- 上层没有捕获该异常时，由调用方（`OutputService` 的 latest-wins 消费通道）丢弃本次快照；也就是说 **Live 路径不提供重试反馈**。
- `finally` 中清理 timer，保证每次调用都是隔离的资源生命周期。

**章节来源**
- [http-sink.ts:88-115](file://apps/companion/src/output/http-sink.ts#L88-L115)

### configuredHttpOutputs — 环境变量装配
`configuredHttpOutputs(env)` 从进程环境变量组装输出配置，其行为如下：

1. 读取三个环境变量：`MIZAR_LIVE_OUTPUT_URL`、`MIZAR_RELIABLE_OUTPUT_URL`、`MIZAR_OUTPUT_TOKEN`。
2. 三者都为 `undefined` 时，返回空对象 `{}`（表示不启用任何 HTTP 输出）。
3. 若 `token === undefined` 或 `(liveUrl === undefined && reliableUrl === undefined)` 同时成立，抛出 `http_output_config_incomplete`。
4. 否则按需构造 sink：`liveUrl` 存在则构建 `liveSink`，`reliableUrl` 存在则构建 `reliableSink`（均经 `validateConfig` 校验）。

这一设计确保“有 URL 就必须提供 token”，并且“至少需要提供其中之一”，避免只配了 token 却无任何目标的畸形组合。

**章节来源**
- [http-sink.ts:117-123](file://apps/companion/src/output/http-sink.ts#L117-L123)

## 架构概览

下图展示从事件生成到远端投递的全链路交互，包括 Web 界面查询路由与本地 SQLite 落盘：

```mermaid
sequenceDiagram
  participant App as "Companion 应用"
  participant OS as "OutputService"
  participant RO as "ReliableOutbox"
  participant HS as "HttpReliableSink"
  participant LS as "HttpLiveSink"
  participant RH as "RivalHubConnection"
  participant Server as "远端服务器"

  App->>OS: setCurrent(bundle, binding)
  OS->>RO: enqueue(event, now)
  Note over OS,RO: 每 2s flushOutbox()
  OS->>RO: flush(sink, now)
  RO->>HS: send(event, signal)
  HS->>Server: POST / json + auth header
  Server-->>HS: 2xx / 4xx / 5xx
  HS-->>RO: accepted / retry / rejected
  RO->>RO: backoff + 标记 accept/retry/reject
  OS->>LS: send(snapshot)
  LS->>Server: POST snapshot
  Server-->>LS: 非 2xx 则抛异常(丢弃)
```

**图表来源**
- [service.ts:47-120](file://apps/companion/src/output/service.ts#L47-L120)
- [reliable-outbox.ts:64-160](file://apps/companion/src/output/reliable-outbox.ts#L64-L160)
- [http-sink.ts:31-115](file://apps/companion/src/output/http-sink.ts#L31-L115)

## 详细组件分析

### ReliableEventSink 类型与超时边界
`RELIABLE_SEND_TIMEOUT_MS = 5_000` 是 Outbox 主动 abort 的上限超时；而 `HttpOutputConfig.timeoutMs` 是单次 `fetch` 的超时上限，默认 4000、最大 4000。两者共同构成“双层超时防护”：内部以 `RELIABLE_SEND_TIMEOUT_MS` 兜底，外部以 `timeoutMs` 控制实际等待窗口。

`ReliableDeliveryResult` 的三种状态：

| status | 含义 | 典型 error |
| --- | --- | --- |
| `accepted` | 远端已接受（含可选 `outcome` / `warning`） | — |
| `retry` | 可重试的网络/超时类问题 | `http_408`、`http_429`、`http_5xx`、`timeout`、`network_error` |
| `rejected` | 不可重试的业务拒绝 | `http_4xx`（除 408/429） |

**章节来源**
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)
- [http-sink.ts:20-29](file://apps/companion/src/output/http-sink.ts#L20-L29)

### 可靠事件投递时序
下面的时序图反映了一次可靠事件从 `ReliableOutbox.flush` 到远端的完整流程：

```mermaid
sequenceDiagram
  participant RX as "ReliableOutbox.runFlush"
  participant RS as "ReliableEventSink.send"
  participant AC as "AbortController"
  participant Srv as "远端服务器"

  RX->>RX: listDuePending(nowIso)
  loop 每条 pending 记录
    RX->>RS: send(event, signal)
    RS->>AC: new AbortController()
    RS->>AC: setTimeout(timeoutMs -> abort)
    RS->>Srv: POST / authorization + content-type + x-rivalhub-authority
    Srv-->>RS: 2xx / 4xx / 5xx / network error
    alt 2xx
      RS-->>RX: { status: 'accepted', ... }
    else 408/429/5xx 或 network error
      RS-->>RX: { status: 'retry', error }
    else 其他 4xx
      RS-->>RX: { status: 'rejected', error }
    end
    RX->>RX: backoff 计算 + markRetry/markAccepted/markRejected
  end
```

**图表来源**
- [reliable-outbox.ts:64-160](file://apps/companion/src/output/reliable-outbox.ts#L64-L160)
- [http-sink.ts:31-86](file://apps/companion/src/output/http-sink.ts#L31-L86)

### 可靠投递的状态机
Outbox 内部对每次投递结果进行分类处理：

```mermaid
flowchart TD
  Start(["flush 进入 runFlush"]) --> Due["listDuePending(now)"]
  Due --> Loop{"还有 due 记录？"}
  Loop -->|否| End(["结束"])
  Loop -->|是| Retention{"是否超过保留期？"}
  Retention -->|是| MarkExpired["markExpired + journal expired"]
  Retention -->|否| SendCall["sink.send(event, signal)"]
  SendCall --> ResultStatus{"result.status"}
  ResultStatus -->|accepted| MarkAccepted["markAccepted + journal accepted"]
  ResultStatus -->|rejected| MarkRejected["markRejected + journal rejected"]
  ResultStatus -->|retry| CalcBackoff["backoff = min(60s, 1s * 2^attempts, capped at 6)"]
  CalcBackoff --> MarkRetry["markRetry(nextAttempts, nextAttemptAt, lastError)"]
  MarkExpired --> Loop
  MarkAccepted --> Loop
  MarkRejected --> Loop
  MarkRetry --> Loop
```

**图表来源**
- [reliable-outbox.ts:64-160](file://apps/companion/src/output/reliable-outbox.ts#L64-L160)

### Live 快照投递分支
Live 路径的关键差异在于“失败即抛、不落地”：

```mermaid
flowchart TD
  S(["OutputService.offerLive / getSendDelayMs"]) --> CheckBinding{"isActiveOnlineBinding ?"}
  CheckBinding -->|否| UseFallback["fallback liveSink.send(snapshot)"]
  CheckBinding -->|是| UseRH["connection.sendLive(snapshot)"]
  UseFallback --> OkOk{"response.ok ?"}
  OkOk -->|是| Done(["完成(丢弃上抛异常)"])
  OkOk -->|否| ThrowErr["throw snapshot_http_delivery_failed"]
  UseRH --> Done
```

**图表来源**
- [http-sink.ts:88-115](file://apps/companion/src/output/http-sink.ts#L88-L115)
- [website-lifecycle.ts:130-152](file://apps/companion/src/output/website-lifecycle.ts#L130-L152)

### WebsiteLifecycle：在线绑定判定与双分支发送
`createWebsiteOutput(options)` 负责拼装 `OutputServiceOptions`，其中关键逻辑：

- **可靠投递目标的选择**：当 `options.connection !== undefined` 时，优先走 `RivalHubConnection`：
  - `sink.send`：若 `connection.view().paired === true`，走 `connection.sendReliableV2(event, signal)`；否则回退到 `options.reliableSink?.send(event, signal)`，若 sink 不存在则返回 `{ status: 'retry', error: 'sink_unavailable' }`。
  - `liveSink.getSendDelayMs`：由 `useRivalHubLive(matchId)` 决定——若当前绑定的 origin 为 `online` 且 matchId 一致则采用 `connection.liveSendDelayMs()`，否则返回 0（即时投递）。
  - `liveSink.send`：`useRivalHubLive(matchId) ? connection.sendLive(snapshot) : options.liveSink?.send(snapshot) ?? Promise.resolve()`。
- **ReliableOutbox 的创建**：仅在 `options.reliableOutboxPath !== undefined` 时才 `new ReliableOutbox(...)`；同时注册诊断回调 `recordDiagnostic(code)` 与 journal 回调 `journal.reliable(record, reason)`。
- **`isActiveOnlineBinding`**：通过闭包持有的 `peers.context` 做综合判定。只要下列任一条件成立即返回 `false`：
  - 未接入 context / loading / 仍有 pending online candidate / `isTrialPending()` 为真 / `production.get().mode !== 'live'` / 当前 active binding 不等于入参。
  只有全部通过后才认为在线绑定活跃，从而开启实时投递与 map 开始事件入队。
- **诊断与降级**：`onOutboxLoadError` 会记录 “发送队列无法打开，网站同步不可用；原始数据保留” 错误日志；`onDiagnostic` 透传给 `recordDiagnostic`。

`closeWebsiteOutput` 负责关闭时的远端收尾，以 9000ms 超时兜底 `shutdownSource`，并把异常交给 `onRemoteFailure`。

**章节来源**
- [website-lifecycle.ts:1-34](file://apps/companion/src/output/website-lifecycle.ts#L1-L34)
- [website-lifecycle.ts:36-192](file://apps/companion/src/output/website-lifecycle.ts#L36-L192)

### OutputService 与 FLUSH_INTERVAL_MS
`OutputService.start()` 在 outbox 就绪后启动一个 `setInterval(flushOutbox, 2_000)`（`FLUSH_INTERVAL_MS`），并通过 `unref()` 让定时任务不影响进程退出。`flushOutbox` 被 try/catch 包裹，**任何失败都不会阻塞本地投影管道**，仅留待下一轮重试。`setQuarantined(true)` 会对所有 consumer 调用 `discardPending()`，使试验隔离期间积压快照被清空。

**章节来源**
- [service.ts:47-120](file://apps/companion/src/output/service.ts#L47-L120)
- [service.ts:122-200](file://apps/companion/src/output/service.ts#L122-L200)

### registerWebsiteOutputRuntime：onReady 阶段顺序语义
该函数将两条路由注册到 Fastify，并在 `app.addHook('onReady')` 中严格按顺序执行业务初始化：

1. `outputService.setCurrent(projection, binding)` —— 建立当前投影与绑定引用。
2. `await outputService.start()` —— 加载 outbox（失败置 `outboxLoadFailed` 并上报）并启动 2s flush 循环。
3. `businessJournal?.runtime(projection, binding, telemetry)` —— 写入运行时基线日志。
4. 遍历 `outputService.getReliableRecords()`，逐一写入 journal（原因 `restored`），实现旧实例重启后的可靠记录恢复。
5. `await businessJournal?.flush()` —— 批量刷新，保证幂等落盘。
6. `options.recordConfiguration()` —— 写入配置快照，失败时经由 `sessionJournal.record('diagnostic_delivery_failure', { phase: 'configuration_snapshot', error })` 上报。

此外通过 `registerOutputRoutes(app, outputService, refreshProjection)` 暴露本地诊断接口。

**章节来源**
- [website-lifecycle.ts:157-192](file://apps/companion/src/output/website-lifecycle.ts#L157-L192)
- [routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)

## 依赖关系分析

```mermaid
classDiagram
  class HttpOutputConfig {
    +string url
    +string token
    +number timeoutMs
    +Function fetch
  }

  class ReliableEventSink {
    +send(event, signal) ReliableDeliveryResult
  }

  class LiveSnapshotConsumer {
    +send(snapshot) void
    +getSendDelayMs?(snapshot) number
  }

  class ReliableDeliveryResult {
    <<union>>
  }

  class ReliableOutbox {
    +load()
    +enqueue(event, now) boolean
    +flush(sink, now)
    +records(limit)
    +close()
  }

  class OutputService {
    +start()
    +setCurrent(bundle, binding)
    +setQuarantined(value)
  }

  HttpOutputConfig --> ReliableEventSink : "createHttpReliableSink"
  HttpOutputConfig --> LiveSnapshotConsumer : "createHttpLiveSink"
  ReliableEventSink --> ReliableDeliveryResult
  ReliableOutbox --> ReliableEventSink : "flush()"
  OutputService --> ReliableOutbox : "option.outbox"
  OutputService --> ReliableEventSink : "option.sink"
```

**图表来源**
- [http-sink.ts:5-115](file://apps/companion/src/output/http-sink.ts#L5-L115)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [service.ts:1-120](file://apps/companion/src/output/service.ts#L1-L120)

## 性能考量

- **每次投递都新建 HTTP client / 超时控制器**：`createHttpReliableSink` / `createHttpLiveSink` 均在 `send` 内新建 `AbortController` 与 `setTimeout`，因此不会有跨调用的 state 污染，但也意味着不存在连接池复用；频繁快照投递（如高频 UI 刷新）会带来一定分配开销。
- **2 秒 flush 周期**：`FLUSH_INTERVAL_MS = 2_000` 让可靠投递的重试节奏可预测，避免抖动式重试风暴。
- **背指数退避限制**：`BASE_RETRY_BACKOFF_MS = 1_000`、`MAX_RETRY_BACKOFF_MS = 60_000`，并以 `2^min(attempts, 6)` 增长，上限 60 秒，保证长期失败不会无限放大网络压力。
- **批量序列化成本取决于快照体积**：`JSON.stringify(event)` 与 `JSON.stringify(snapshot)` 是 CPU 热点；`LiveSnapshotV1` 若包含大对象（例如雷达/地图清单）会显著放大序列化成本，应关注投影裁剪策略。
- **Timer 不持有进程**：两处 `setTimeout` 都调用 `unref()`，避免长驻服务因后台 timer 阻止进程退出。
- **响应体消费**：两种 sink 均调用 `response.body?.cancel()`，确保 TCP 连接及时回收，防止连接耗尽。

[本节为通用性能指导，不直接分析具体代码文件]

## 故障排查指南

### 配置类错误
| 现象 | 触发路径 | 排查要点 |
| --- | --- | --- |
| `http_output_config_invalid` | `validateConfig` 中 URL 协议不是 `https:`，或含用户名/密码/hash，或 token 为空、含换行 | 确认 `MIZAR_*_OUTPUT_URL` 为 HTTPS；不要在 URL 里写凭据；token 不要换行 |
| `http_output_timeout_invalid` | `validateConfig` 中 `timeoutMs` 非有限数、<=0、>4000 | 超时必须 ∈ (0, 4000]；默认 4000 |
| `http_output_config_incomplete` | `configuredHttpOutputs` 中 token 缺失或 live/reliable URL 同时缺失 | 保证 token 与至少一个 URL 都存在 |

### 网络与远程错误
| 现象 | 判定条件 | 行为 |
| --- | --- | --- |
| 408 超时 | `response.status === 408` | `{ status: 'retry', error: 'http_408' }`，Outbox backoff 重试 |
| 429 限流 | `response.status === 429` | `{ status: 'retry', error: 'http_429' }`，Outbox backoff 重试 |
| 5xx 服务端错误 | `response.status >= 500` | `{ status: 'retry', error: 'http_5xx' }`，Outbox backoff 重试 |
| 其他 4xx（如 401/403/404） | 不在上述三类 | `{ status: 'rejected', error: 'http_4xx' }`，不再重试 |
| Cross-Origin 被拦截 | `fetch` 抛出网络错误 | `{ status: 'retry', error: error.message 或 'network_error' }` |
| 窗口失活导致 Live 退避 | `isActiveOnlineBinding` 未通过 | Live 走 `options.liveSink` 分支（若无则直接丢弃） |

### 试验隔离（trial quarantine）影响
`isActiveOnlineBinding` 在 `isTrialPending()` 为真时一律返回 `false`，因此：
- `match_started` / `map_started` 等可靠事件**不会入队**。
- `setQuarantined(true)` 会调用所有 consumer 的 `discardPending()`，清空在途快照。
表现为：部署到 trial 场景后，远端收不到地图开始事件，且实时快照“断流”。可通过 `setQuarantined(false)`（见 `quarantineRecoveredTrial`）恢复。

### 本地调试
- `/local/v1/live-snapshot?radar=1`：返回当前快照（含 radar），当无可用快照时返回 **503 + `{ error: "live_snapshot_unavailable" }`**，并设置 `cache-control: no-store`。
- `/local/v1/reliable-output-status`：返回 `{ available, records }`；`records` 在不可用时为 `null`，否则为 `idempotencyKey / kind / status / attempts / updatedAt / lastError` 列表。
- 若 outbox 打开失败，日志输出“发送队列无法打开，网站同步不可用；原始数据保留”，可通过该路由确认 `available` 状态。

**章节来源**
- [routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)
- [reliable-outbox.ts:20-160](file://apps/companion/src/output/reliable-outbox.ts#L20-L160)
- [website-lifecycle.ts:1-34](file://apps/companion/src/output/website-lifecycle.ts#L1-L34)

## 结论
HTTP 输出层以 `HttpOutputConfig` 为输入门控，用严格的 `validateConfig` 把协议、凭据、超时三道防线前置化，再由 `ReliableEventSink` 与 `LiveSnapshotConsumer` 两种交付语义分流：前者结合 Outbox + 指数退避实现可恢复投递，后者“尽力而为、失败即弃”以保障最新性。`createWebsiteOutput` 在此基础上叠加了基于在线绑定的双分支路由（RivalHub 首选、可靠 sink 回退）与延迟决策，`registerWebsiteOutputRuntime` 以确定性顺序完成 `setCurrent → start → journal → restore → flush → recordConfiguration`。配合 `/local/v1/live-snapshot` 与 `/local/v1/reliable-output-status` 两大诊断接口，运维可以在不进入生产链路的前提下定位配置、超时、限流与服务端错误带来的差异表现。