# RivalHub 事件传输与会话投递

<cite>
**本文档引用的文件**
- [apps/companion/src/match-context/rivalhub-event-transport.ts](file://apps/companion/src/match-context/rivalhub-event-transport.ts)
- [apps/companion/src/match-context/rivalhub-http-errors.ts](file://apps/companion/src/match-context/rivalhub-http-errors.ts)
- [apps/companion/src/match-context/rivalhub-connection.ts](file://apps/companion/src/match-context/rivalhub-connection.ts)
- [apps/companion/test/rivalhub-event-transport.test.ts](file://apps/companion/test/rivalhub-event-transport.test.ts)
</cite>

## 目录

1. [设计目标与范围](#设计目标与范围)
2. [项目结构中的定位](#项目结构中的定位)
3. [核心状态对象](#核心状态对象)
4. [HTTP 错误映射与证据采集](#http-错误映射与证据采集)
5. [可靠事件 V2 发送流程](#可靠事件-v2-发送流程)
6. [LIVE 事件投递流程](#live-事件投递流程)
7. [诊断视图与近期接受判定](#诊断视图与近期接受判定)
8. [吞吐、节流与背压控制](#吞吐节流与背压控制)
9. [真实调用示例](#真实调用示例)
10. [常见问题排查](#常见问题排查)
11. [性能与健壮性小结](#性能与健壮性小结)

### 设计目标与范围

`RivalHubEventTransport` 是 Companion 侧负责将匹配上下文推送到 RivalHub 网络服务的专用传输层。它不直接管理连接生命周期，而是以“当前执行 + 交付状态”为核心模型，把 HTTP 请求、响应校验、计数、失败回退和 Web 诊断暴露为单一可观察对象。

该组件关注以下边界：

- **LIVE 快照是无状态的瞬时帧**，每次推送独立处理；成功接收后更新 `lastAcceptedAt` 并恢复背压，失败后按短期传输错误或长期服务端拒绝分别计算下一次尝试时间。
- **可靠事件使用幂等键、权威修订号和超时信号**，只关心是否被接收器接受、需要关注或重试。
- **业务日志与诊断不能阻塞网络 I/O**，所有写入都通过 `try/catch` 静默隔离，确保一条日志异常不会改变投递状态。
- **状态对象是面向调用的稳定契约**：外部只能读取 `liveDeliveryView`，而内部由 `sendLive`、`beginDeliveryExecution`、`resetLiveBackoff` 和 `resetForNewClaim` 维护一致性。

#### 类结构与职责关系

```mermaid
classDiagram
    class RivalHubEventTransport {
        -state : RivalHubDeliveryState
        -liveCounters : object
        -lastLiveMatch : string
        -nextLiveRequestAt : number
        -lastLiveOutcome : string
        +setControlFailure(key, reason) void
        +controlFailureFor(key) string
        +resetLiveBackoff() void
        +resetForNewClaim() void
        +liveDeliveryView(now) object
        +liveStatusForCursor(cursorKey, now) object
        +sendReliableV2(event, signal) Promise
        +beginDeliveryExecution(source, cursor) void
        +liveSendDelayMs() number
        +sendLive(snapshot) Promise
        -observeLive(snapshot, outcome, fields) void
    }

    class RivalHubDeliveryState {
        +controlFailure : string
        +controlFailureKey : string
        +nextLiveAt : number
        +liveFailures : number
        +liveFailureKind : string
        +lastAcceptedAt : number
        +liveDelivery : LiveDeliveryState
    }

    class LiveDeliveryState {
        +status : string
        +cursor : object
        +reason : string
        +failure : LiveFailure
        +consecutiveUnaccepted : number
        +since : number
        +notified : boolean
    }

    class RivalHubEventTransportHost {
        +authorization.request(path, init) Promise
        +fetchImpl(url, init) Promise
        +installation() object
        +source() object
        +stoppedMatchId() string
        +isLiveSuppressed(snapshot) boolean
        +monotonicNow() number
        +isCurrentInstallation(scope) boolean
        +business(stage, payload, fields) void
        +onDiagnostic(operation, error) void
        +originalError(operation, error) void
        +failureExecutionKey(payload) string
    }

    RivalHubEventTransport --> RivalHubDeliveryState : "持有"
    RivalHubDeliveryState --> LiveDeliveryState : "嵌套"
    RivalHubEventTransport ..> RivalHubEventTransportHost : "通过接口调用"
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:27-188](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L27-L188)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:190-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L190-L200)

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)

### 项目结构中的定位

`rivalhub-event-transport.ts` 位于 Companion 应用的 `match-context` 模块中，属于运行时匹配上下文的数据出口。与之直接协作的文件包括：

| 文件 | 责任 |
|---|---|
| `rivalhub-event-transport.ts` | LIVE 推送节奏、可靠事件发送、交付状态和诊断计数 |
| `rivalhub-http-errors.ts` | HTTP/JSON/Timing 错误的统一分类、有限证据提取与正文安全读取 |
| `rivalhub-connection.ts` | 安装信息、授权、设备锁定、租约、暂停/排空标志，以及将 host 能力注入 transport |
| `test/rivalhub-event-transport.test.ts` | 抑制与恢复、每秒四次上限、单次请求约束、调度丢弃语义 |

```mermaid
graph TB
    connection["RivalHubConnection<br/>安装、授权与源"]
    transport["RivalHubEventTransport<br/>LIVE 与可靠事件投递"]
    errors["rivalhub-http-errors<br/>错误分类与安全读取"]
    source["RivalHubSource<br/>执行标识与源标志"]
    test["单元测试<br/>节奏、抑制与恢复"]

    connection --> transport
    transport --> source
    transport --> errors
    connection --> errors
    test --> transport
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-connection.ts:1-115](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L115)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:1-30](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L30)
- [apps/companion/src/match-context/rivalhub-http-errors.ts:1-20](file://apps/companion/src/match-context/rivalhub-http-errors.ts#L1-L20)
- [apps/companion/test/rivalhub-event-transport.test.ts:1-15](file://apps/companion/test/rivalhub-event-transport.test.ts#L1-L15)

**小节来源**
- [apps/companion/src/match-context/rivalhub-connection.ts:1-115](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L115)
- [apps/companion/test/rivalhub-event-transport.test.ts:1-156](file://apps/companion/test/rivalhub-event-transport.test.ts#L1-L156)

### 核心状态对象

#### `LiveDeliveryState`

`LiveDeliveryState` 描述“最近一次尝试的 LIVE 快照在投递层所处的状态”，而非整个会话的全局健康。其字段含义如下：

| 字段 | 类型 | 语义 |
|---|---|---|
| `status` | `idle \| accepted \| dropped \| failing` | `idle` 表示新执行开始但未产生结果；`accepted` 表示最近一次快照被接收器接受；`dropped` 表示服务端明确放弃该帧；`failing` 表示连续未被接受或发生错误 |
| `cursor` | `LiveSnapshotV1['cursor'] \| null` | 当前承载本次 LIVE 状态的快照游标 |
| `reason` | `string \| null` | 最后一次结果的简短原因，如接收器接受、服务端放弃、超时或具体 HTTP 状态 |
| `failure` | `LiveFailure \| undefined` | 非 `accepted` 路径上的可观测错误证据 |
| `consecutiveUnaccepted` | `number` | 同一执行内连续未被接受的次数，用于累积到一定阈值后再发出持续未接收诊断 |
| `since` | `number \| null` | 本段失败窗口起点的单调时间戳，供 `durationMs` 与 `liveDeliveryView` 使用 |
| `notified` | `boolean` | 防止同一次失败窗口反复重复输出持续未接收诊断 |

#### `RivalHubDeliveryState`

`RivalHubDeliveryState` 维护更高层的生命周期与节流：

| 字段 | 类型 | 语义 |
|---|---|---|
| `controlFailure` | `string \| null` | 当前生效的控制失败原因，例如令牌过期、权限拒绝或上下文冲突 |
| `controlFailureKey` | `string \| null` | 导致该失败匹配的 `failureExecutionKey`，避免不同 matchId 之间互相覆盖 |
| `nextLiveAt` | `number` | 下一次允许发起 LIVE 请求的单调时间下限 |
| `liveFailures` | `number` | 同一 `liveFailureKind` 下的连续失败计数 |
| `liveFailureKind` | `'transport' \| 'receiver' \| null` | 区分底层网络错误与服务端拒绝，从而正确叠加指数回退 |
| `lastAcceptedAt` | `number` | 最近一次接收器接受的时间，配合 15 秒窗口做“近期接受”判断 |
| `liveDelivery` | `LiveDeliveryState` | 低层 LIVE 快照级状态 |

#### 状态清理语义

| 方法 | 影响状态 | 清理语义 |
|---|---|---|
| `resetLiveBackoff()` | `nextLiveAt`、`liveFailures`、`liveFailureKind` | 仅清除下一次请求时间与失败计数器，不清除当前 `liveDelivery` 与 `controlFailure` |
| `resetForNewClaim()` | 全部状态 | 清除 `controlFailure`，调用 `resetLiveBackoff()`，并用初始值重建 `liveDelivery.cursor` 等字段 |

`resetLiveBackoff` 适用于“仍然处于同一执行但环境恢复”的场景，例如前一次因临时网络错误进入回退，随后又收到正常帧。`resetForNewClaim` 适用于 claim 切换、安装切换或新的执行任务，此时必须清空上一次 claim 的控制失败标记与旧游标，防止历史故障继续掩盖新 claim。

```mermaid
flowchart TD
    begin["beginDeliveryExecution(source, cursor)"]
    reset["重置 nextLiveAt、liveFailures、liveFailureKind"]
    newCursor["用新 cursor 初始化 LiveDeliveryState"]
    send["sendLive 构造并发送请求"]
    ok["accepted"]
    fail["failed / authorizationLost"]
    backoff["累加 liveFailures<br/>计算 nextLiveAt"]
    acceptOk["清空 controlFailure<br/>记录 lastAcceptedAt"]
    keepFailing["维持 consecutiveUnaccepted 与 since"]

    begin --> reset
    reset --> newCursor
    newCursor --> send
    send --> ok
    send --> fail
    ok --> acceptOk
    fail --> backoff
    acceptOk --> end(["结束"])
    backoff --> keepFailing
    keepFailing --> end
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:336-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L336-L545)

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:38-62](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L38-L62)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:90-120](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L90-L120)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:336-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L336-L545)

### HTTP 错误映射与证据采集

#### `httpControlFailure` 的 HTTP 状态到控制失败的映射

`httpControlFailure` 只在已解析出数字型 HTTP 状态时调用，返回可用于上层控制的稳定错误码：

| HTTP 状态 | 映射结果 | 影响面 |
|---|---|---|
| `401` | `authorization_expired` | 令牌可能过期 |
| `403` | `permission_denied` | 当前安装对目标资源无权限 |
| `409` | `context_conflict` | 上下文变更，如 matchId、会话或执行不匹配 |
| 其他任意状态 | `http_{status}` | 通用网络或服务端错误 |

该方法不是普通错误构造函数，因此不应向外抛出；它作为诊断和控制面的解释器，与 `RivalHubDeliveryState.controlFailure` 协同，让 UI 或上层逻辑不必硬编码具体数字。

```mermaid
flowchart TD
    status["HTTP 状态值"]
    check401{"401 ?"}
    authExpired["authorization_expired"]
    check403{"403 ?"}
    permissionDenied["permission_denied"]
    check409{"409 ?"}
    contextConflict["context_conflict"]
    httpCode["http_{status}"]

    status --> check401
    check401 -->|"是"| authExpired
    check401 -->|"否"| check403
    check403 -->|"是"| permissionDenied
    check403 -->|"否"| check409
    check409 -->|"是"| contextConflict
    check409 -->|"否"| httpCode
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:68-73](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L68-L73)

#### 错误证据、超时识别与根网络码

| 函数 | 输入 | 输出 | 作用 |
|---|---|---|---|
| `liveErrorEvidence` | 任意错误对象 | `{ name, code?, cause? }` | 从原生 `Error` 中提取短名称与安全整数 `code`，最多递归两层 |
| `liveTimeout` | 错误证据 | `boolean` | 识别浏览器 `TimeoutError`、Node 超时代码及 `UND_ERR_*` 系列 |
| `rootNetworkCode` | 错误证据 | `string \| undefined` | 向下查找最深层 `diagnosticNetworkCode` 可用的网络码 |
| `requestFailureCode` | 原始错误 | `string \| undefined` | 先取 `rootCauseCode`，再回退到 `liveErrorEvidence` 的根码 |
| `requestFailureReason` | 原始错误 | `string` | 返回 `timeout`、`network_failed`、`invalid_response` 等稳定原因 |
| `readReliableBody` | `Response` | `Promise<unknown>` | 最多读取 4096 字节，并以 1000 毫秒信号兜底 |

`liveErrorEvidence` 故意不保留 `message` 或 `stack`，因为网络错误可能包含 URL、token 或响应片段。`depth < 2` 的守卫保证诊断对象不会被无限展开。

`readReliableBody` 与 `sendLive` 内部的响应读取形成互补：可靠接口只解析少量结构化消息，LIVE 接口则要求响应体小于等于 4096 字节并显式校验 `accepted` 字段。二者共同避免下游把远端响应内容写入诊断。

**小节来源**
- [apps/companion/src/match-context/rivalhub-http-errors.ts:1-155](file://apps/companion/src/match-context/rivalhub-http-errors.ts#L1-L155)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:525-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L525-L545)

### 可靠事件 V2 发送流程

`sendReliableV2` 用于把可靠事件发送给 RivalHub。它不是真正的 Socket 发送，而是通过 host 抽象完成的 HTTP 可靠投递。

#### 步骤拆解

1. **事件证据收集。** 以 `business_reliable` 记录 idempotencyKey、eventKind、observedAt 和 authorityRevision。
2. **安装检查。** 如果 `host.installation()` 为空，直接返回 `retry`，不发起请求。
3. **中止检查。** 若传入信号已被中止，返回 `retry` 且 `aborted`。
4. **发起请求。** 调用 `host.authorization.request('reliable-v2', ...)`，携带 JSON body、`content-type` 和 `x-rivalhub-authority` 头。
5. **决定是否需要读正文。** `response.ok`、非 `408`、非 `429`、以及小于 500 的状态都需要读取响应体；其他情况跳过读取并释放响应流。
6. **解析结果：**
   - `outcome === 'needs_attention'` 仍视为已接收，但返回值附加 `outcome`。
   - `warning` 可透传给调用方。
   - 非 `ok` 时优先取 `body.reason`，其次 `body.error`。
7. **返回结果：**
   - `2xx` 返回 `accepted`。
   - `408`、`429` 或服务器错误返回 `retry`。
   - 其他状态返回 `rejected`。
8. **网络异常路径：** 使用 `requestFailureReason` 与 `requestFailureCode` 生成稳定的 retry 原因和根网络码。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Transport as "RivalHubEventTransport"
    participant Auth as "host.authorization.request"
    participant Server as "RivalHub 可靠服务"
    participant Parser as "readReliableBody"

    Caller->>Transport: "sendReliableV2(event)"
    Transport->>Transport: "收集 business_reliable 证据"
    alt "缺少安装信息"
        Transport-->>Caller: "retry + installation_missing"
    else "正常路径"
        Transport->>Auth: "POST reliable-v2"
        Auth->>Server: "附带 authorityRevision"
        Server-->>Auth: "HTTP 响应"
        Auth-->>Transport: "Response 对象"
        alt "需要读取正文"
            Transport->>Parser: "readReliableBody(response)"
            Parser-->>Transport: "结构化 body"
        end
        Transport->>Transport: "判定 accepted、needs_attention 或 rejected"
        Transport-->>Caller: "accepted / rejected / retry"
    end
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:201-283](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L201-L283)
- [apps/companion/src/match-context/rivalhub-http-errors.ts:120-155](file://apps/companion/src/match-context/rivalhub-http-errors.ts#L120-L155)

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:201-283](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L201-L283)

### LIVE 事件投递流程

LIVE 投递比可靠事件更强调实时性与丢弃语义：单个 `LiveSnapshotV1` 是一次独立的推送机会，不保证重投，也不保留响应正文。

#### 抑制顺序

`sendLive` 在进入网络阶段前，按固定优先级判断抑制原因：

| 顺序 | 条件 | `suppression` 取值 |
|---|---|---|
| 1 | `host.stoppedMatchId() === snapshot.matchId` | `match_stopped` |
| 2 | `host.isLiveSuppressed(snapshot)` | `another_producer_active` |
| 3 | `source.paused` | `source_paused` |
| 4 | `source.liveAuthorityRejected` 或 `source.leaseLost` | `authority_unconfirmed` |
| 5 | `source.draining` | `source_draining` |
| 6 | 无匹配条件 | `null`，进入真实投递 |

任何抑制都会调用 `observeLive(snapshot, 'suppressed', {...})` 并立即返回，不发起 HTTP 请求。这使 UI 能快速显示“另一台设备占用”或“上游已暂停”，同时避免浪费带宽。

#### 来源与执行一致性检查

若无有效 source，或 source 的 `matchId`、`producerInstanceId`、`liveSessionId` 与快照不一致，则记录 `source_unavailable` 及其细分原因，然后抛出 `rivalhub_live_unavailable`。这是为了确保网站看到的 LIVE 数据来自正确的生产者会话。

#### 推发节奏

`LIVE_SEND_INTERVAL_MS = 250` 定义了两次尝试之间的最小间隔。实现方式并非固定定时器，而是在每次真正发送前设置 `nextLiveRequestAt`：

```text
this.nextLiveRequestAt = this.host.monotonicNow() + 250;
```

随后检查：

1. 若 `monotonicNow() < state.nextLiveAt`，说明仍处于上一次的失败回退期内，记录 `suppressed` 且 `reason = 'network_backoff'`。
2. 若 `liveSendDelayMs() > 0`，说明仍处于上一次请求的 250 毫秒保护窗口内，直接返回。
3. 只有两个条件都不成立时才真正发送。

这种“提交即推进下一个窗口”的设计让高频生产者不会产生大量并发请求，同时允许正常响应后立刻发送下一帧。

#### 请求构造与状态机阶段

LIVE 请求会记录 `stage` 的演进：

| stage | 含义 |
|---|---|
| `fetch` | 调用 `host.fetchImpl` 之前 |
| `read` | 开始读取响应体 |
| `cancel` | 关闭响应体时失败 |
| `parse` | 解析 JSON |
| `validate` | 校验结构 |
| `acceptance` | 判定 acceptance |

注意 `observeLive` 的 `accepted` 分支发生在最终汇总处，而 `stage` 在 try/catch 内部逐步推进。这样错误信息仍能指出实际失败的阶段。

#### 响应读取与验收判定

当 `response.ok` 或 `429` 时，代码进入 bounded response 读取：

- 以流式 reader 逐块读取。
- 总字节数超过 4096 时抛出带 `name = 'LiveResponseLimitError'`、`code = 'LIVE_RESPONSE_TOO_LARGE'` 的错误。
- 捕获后仍尝试取消 reader，取消失败会被记录为独立 `cancel` 失败，前提是前面尚未失败。
- `reader.releaseLock()` 在 `finally` 之外执行，确保 lock 在异常路径也能释放。
- 使用 `JSON.parse(text)` 解析。
- 结构校验要求是对象、非数组、非 null，且在 `ok` 时必须包含布尔型 `accepted` 字段。

最终判定规则如下：

| 条件 | `accepted` | `dropped` | 原因 |
|---|---|---|---|
| `response.ok && parsed.accepted === true` | `true` | `false` | 接收器接受 |
| `ok && accepted === false` 且原因是 `frame_expired`、`contended`、`delivery_dropped` | `false` | `true` | 明确丢弃 |
| `429 && reason === 'capacity'` | `false` | `true` | 容量不足 |
| 其他拒绝 | `false` | `false` | `broadcast_unavailable`、`unknown_rejection`、`http_429` |

#### `observeLive` 计数与 recovered 检测

`observeLive` 在成功统计后立即计算 `recovered`，判定条件是：

1. 当前结果为 `accepted`。
2. `snapshot.matchId` 与 `lastLiveMatch` 相同。
3. `lastLiveOutcome` 存在。
4. 上一次结果不是 `accepted`。
5. 上一次结果不是 `dropped`。

也就是说，“同一 matchId 下、从前一次非接受或非丢弃态恢复到接受”才计为 `recovered`。例如 `failing → accepted` 或 `authorizationLost → accepted` 会产生 recovered；而 `accepted → accepted` 不会。

计数完成后，代码更新 `lastLiveMatch` 与 `lastLiveOutcome`，并把 `liveOutcome`、`liveCounters` 以及可选的 `recovered` 一并加入 `business_live` 调用。整个调用放在 `try/catch` 中，任何业务日志异常都不会中断 LIVE 投递。

```mermaid
flowchart TD
    snapshot["收到 LiveSnapshotV1"]
    stop{"matched stopped?"}
    suppressed{"other producer or paused?"}
    unavailable{"source or session mismatch?"}
    execute["beginDeliveryExecution 更新执行标识"]
    pacing{"仍在 backoff 或 250ms 窗口?"}
    request["发起 fetch 请求"]
    read["读取响应"]
    parse["解析 JSON"]
    validate["校验 accepted 字段"]
    observe["observeLive 累计计数"]
    update["更新 delivery 状态与 backoff"]

    snapshot --> stop
    stop -->|"是"| suppressed
    stop -->|"否"| suppressed
    suppressed -->|"是"| suppressNote["记录 suppressed 并返回"]
    suppressed -->|"否"| unavailable
    unavailable -->|"是"| unavailableNote["记录 reason 并抛出 unavailable"]
    unavailable -->|"否"| execute
    execute --> pacing
    pacing -->|"是"| suppressNote
    pacing -->|"否"| request
    request --> read
    read --> parse
    parse --> validate
    validate --> observe
    observe --> update
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:368-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L368-L545)

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:336-586](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L336-L586)
- [apps/companion/test/rivalhub-event-transport.test.ts:14-123](file://apps/companion/test/rivalhub-event-transport.test.ts#L14-L123)

### 诊断视图与近期接受判定

#### `liveDeliveryView(now)`

该函数暴露给 Web 的诊断视图，不返回内部状态对象，而是复制必要字段：

| 字段 | 计算方式 |
|---|---|
| `status` | 当前 `LiveDeliveryState.status` |
| `cursor` | 当前游标 |
| `reason` | 当前原因 |
| `failure` | 失败证据，`undefined` 归一化为 `null` |
| `consecutiveUnaccepted` | 连续未被接受计数 |
| `durationMs` | 若 `since` 为 `null` 则为 0，否则为 `max(0, now - since)` |

UI 可以使用 `durationMs` 显示失败持续时间，而不直接访问内部时间戳实现。

#### `liveStatusForCursor(cursorKey, now)`

它返回 `matchesCursor`、`recentlyAccepted` 和 `reason`：

```text
matchesCursor =
  state.liveDelivery.cursor != null
  && executionKey(state.liveDelivery.cursor) === cursorKey

recentlyAccepted =
  matchesCursor
  && state.liveDelivery.status === 'accepted'
  && now - state.lastAcceptedAt < 15_000
```

这个 15 秒窗口的作用是：即使 `consecutiveUnaccepted` 已经增长，只要最近 15 秒内有新的被接受帧，就说明 LIVE 链路已经恢复，UI 不应把它当作长期失败展示。

#### 持续未接收诊断阈值

当一次非丢弃的失败连续达到以下条件之一时才真正通知用户：

- `consecutiveUnaccepted >= 5`
- 失败持续时间 `>= 10_000` 毫秒
- `notified` 仍为假

触发时将 `notified` 置为真，并把当前诊断绑定到 `failureExecutionKey`，避免多个 matchId 的失败相互干扰。

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:152-186](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L152-L186)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:495-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L495-L545)

### 吞吐、节流与背压控制

#### 连续未被接受的降级

`consecutiveUnaccepted` 在每次非 `accepted` 分支递增，并在 `accepted` 分支重置为 0。它与 `since` 一起构成持续失败窗口：

- 非 `accepted` 时，若 `since` 为 `null`，则设为当前时间。
- `accepted` 时，`since` 归为 `null`，表示当前成功窗口没有持续时间。

#### 短期网络错误与长期接收器拒绝的区别

| 类别 | 判定依据 | `liveFailureKind` | 基础延迟 | 最大回退 |
|---|---|---|---|---|
| 传输错误 | 没有 `httpStatus`，原因来自超时或特定 socket 网络码 | `transport` | 2000 毫秒 | 不超过 500 × 2^min(failures, 4) |
| 接收器拒绝 | 其它非丢弃失败 | `receiver` | 8000 毫秒 | 同上 |

`transientNetwork` 包含的 socket 错误包括 `ECONNRESET`、`ECONNREFUSED`、`ENETUNREACH`、`EHOSTUNREACH`、`EAI_AGAIN`、`ETIMEDOUT`、`UND_ERR_SOCKET`、`UND_ERR_CONNECT_TIMEOUT`。一旦遇到这些错误，系统认为可能是上游链路问题，使用更快的恢复预算；而服务端明确拒绝时使用更保守的预算，避免在 receiver 忙时加剧拥塞。

如果 `liveFailureKind` 发生变化，`liveFailures` 从 1 重新开始，而不是沿用上一类错误的累计值。

#### 业务日志写异常被静默忽略

`observeLive` 内部的 `host.business(...)` 在 `try/catch` 中执行。若业务日志系统抛错，LIVE 投递继续：

- 计数仍然增加。
- `lastLiveMatch` 与 `lastLiveOutcome` 仍更新。
- 不向调用者传播异常。

这是有意为之：LIVE 是高频实时流，日志写入异常不应该放大成投递丢失。

```mermaid
flowchart TD
    failure["非 accepted 结果"]
    transient{"是瞬态网络错误?"}
    kind["设置 liveFailureKind"]
    accumulate["同类失败累加"]
    budget["计算下次可用时间"]
    control["设置 controlFailureKey 与 controlFailure"]
    delivery["更新 consecutiveUnaccepted 与 since"]
    threshold{"连续 5 次且超过 10 秒?"}
    notify["产出持续未接收诊断"]
    throw["根据 lostAuthority 或 newlyNotified 抛出 unavailable"]

    failure --> transient
    transient -->|"是"| kind
    transient -->|"否"| kind
    kind --> accumulate
    accumulate --> budget
    budget --> control
    control --> delivery
    delivery --> threshold
    threshold -->|"是"| notify
    threshold -->|"否"| done["结束"]
    notify --> throw
    throw --> done
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:507-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L507-L545)

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:90-120](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L90-L120)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:495-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L495-L545)

### 真实调用示例

#### 调用链：`sendReliableV2` → transport → host → authorization → fetch

调用方通常通过 `RivalHubConnection` 间接发送可靠事件。连接对象构造 transport 时，把自身 `authorization.request` 包装为 `host.authorization.request`。完整链路如下：

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant Connection as "RivalHubConnection"
    participant Transport as "RivalHubEventTransport"
    participant Authorization as "host.authorization.request"
    participant Fetcher as "host.fetchImpl"
    participant RivalHub as "RivalHub 服务"

    Client->>Connection: "发送可靠事件"
    Connection->>Transport: "sendReliableV2(event)"
    Transport->>Transport: "记录 business_reliable 证据"
    alt "无安装信息"
        Transport-->>Connection: "retry"
    else "有安装信息"
        Transport->>Authorization: "POST reliable-v2"
        Authorization->>Fetcher: "fetch 授权后的端点"
        Fetcher->>RivalHub: "HTTP 请求"
        RivalHub-->>Fetcher: "HTTP 响应"
        Fetcher-->>Authorization: "Response"
        Authorization-->>Transport: "Response"
        Transport->>Transport: "解析结构化响应"
        Transport-->>Connection: "accepted / rejected / retry"
    end
```

**图示来源**
- [apps/companion/src/match-context/rivalhub-connection.ts:100-122](file://apps/companion/src/match-context/rivalhub-connection.ts#L100-L122)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:201-283](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L201-L283)

#### 上行行为受 `source.paused`、`leaseLost` 和 `draining` 的影响

在 `sendLive` 的抑制分支中：

- `source.paused` 会记录 `source_paused`，但不直接抛出 `unavailable`。
- `source.liveAuthorityRejected` 或 `source.leaseLost` 会记录 `authority_unconfirmed`，同样不发起请求。
- `source.draining` 记录 `source_draining`。
- 真正导致抛出 `rivalhub_live_unavailable` 的情况，还包括：源不可用、会话不一致，以及 `lostAuthority || newlyNotified`。

此外，当响应为 `401` 或 `403` 时，`sendLive` 会把 `source.liveAuthorityRejected` 置为真，使后续快照进入 `authority_unconfirmed` 抑制路径，直到下一次成功的 `accepted` 分支重新清空 `controlFailure`。

#### 测试中的收敛行为

单元测试验证了以下行为：

1. `isLiveSuppressed` 返回真时不发请求，仅记录 `suppressed`。
2. 解除抑制后首次发送，成功后 `accepted` 与 `recovered` 同时出现。
3. 每秒多次供给快照时，最多产生约五次分发；其中包含 250 毫秒间隔与最长一个 in-flight 请求的约束。
4. 调用 `discardPending` 后，等待中的定时派发被丢弃，避免因陈旧快照污染当前执行。

**小节来源**
- [apps/companion/test/rivalhub-event-transport.test.ts:14-156](file://apps/companion/test/rivalhub-event-transport.test.ts#L14-L156)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:368-450](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L368-L450)

### 常见问题排查

#### 握手失败

若握手阶段的授权请求本身失败，错误通常出现在 `host.authorization.request` 中，并被 `requestFailureReason` 归类为 `timeout`、`network_failed`、`invalid_response` 或 `unknown`。排查要点：

- 查看诊断中的 `causeCode`，它由 `requestFailureCode` 提供。
- 如果 `liveErrorEvidence.name` 为 `TypeError` 且存在 `rootCauseCode`，通常是 DNS、TLS、代理或端口级问题。
- 如果 `code` 为 `RIVALHUB_TIMEOUT`，检查上游响应时间与网络波动。

#### 令牌过期：HTTP 401

401 的处理分两条线：

1. `sendReliableV2` 的非 `ok` 分支返回 `retry`，并将原因记作 `http_401`。
2. `sendLive` 把 `lostAuthority` 置为真，记录 `authorizationLost`，并把 `source.liveAuthorityRejected` 置为真，后续 LIVE 请求被抑制为 `authority_unconfirmed`。

`RivalHubDeliveryState.controlFailure` 会从 `httpControlFailure(401)` 得到 `authorization_expired`。要恢复正常，需重新完成授权并获得一个新的 claim 或有效 token；之后 `resetForNewClaim()` 才会清除历史失败标记。

#### 权限拒绝：HTTP 403

403 表示当前安装缺乏权限，映射为 `permission_denied`。它既影响可靠事件重试，也会在上层控制面产生 `control_failure`。常见原因：

- 设备锁定的 deviceName 与实际安装不匹配。
- scope 变更后安装不再具备该比赛的访问权。
- 上游角色或比赛归属发生变更。

#### 上下文冲突：HTTP 409

409 对应 `context_conflict`，通常意味着 `matchId`、`liveSessionId`、`producerInstanceId` 或权威版本不满足服务端期望。修复方向是重新 claim，并由 `resetForNewClaim()` 清除 `controlFailureKey` 和旧 cursor，避免上一个执行的状态泄漏到新 claim。

#### receiver 侧拒绝导致的 backoff 累积

服务端拒绝帧时不会直接抛错，而是走 `accepted/dropped/failure` 三路分支。如果连续出现服务端拒绝且不属于 `frame_expired`、`contended`、`delivery_dropped`、`capacity`，`liveFailureKind` 会被归为 `receiver`，`nextLiveAt` 会按 8000 毫秒为基础进行指数延迟。

排查建议：

- 检查 `failureStage` 是否停留在 `acceptance` 或更早阶段。
- 检查 `causeCode` 是否与 `requestFailureCode` 一致。
- 确认 `consecutiveUnaccepted` 是否在持续增加。
- 确认上游并未误把临时拥塞当成永久拒绝。

#### 上游 lease 丢失后的幂等恢复

`source.leaseLost` 会让后续 `sendLive` 直接进入 `authority_unconfirmed` 抑制，不发起请求，也不会增加网络背压。一旦 lease 重新获得并完成新的 claim：

1. `resetForNewClaim()` 清除 `controlFailure`、`controlFailureKey`、`nextLiveAt`、`liveFailures` 和旧 `LiveDeliveryState`。
2. 新的 `beginDeliveryExecution` 以新 cursor 建立执行标识。
3. 下一条被接受的快照清空 `controlFailure` 与 `consecutiveUnaccepted`，并重新设定 `lastAcceptedAt`。

这保证了一次 lease 丢失不会把后续 claim 的 LIVE 始终标记为 `failing`。

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:38-73](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L38-L73)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:201-283](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L201-L283)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:336-545](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L336-L545)
- [apps/companion/src/match-context/rivalhub-http-errors.ts:60-115](file://apps/companion/src/match-context/rivalhub-http-errors.ts#L60-L115)

### 性能与健壮性小结

`RivalHubEventTransport` 的性能策略可以归纳为以下几点：

| 维度 | 实现方式 | 收益 |
|---|---|---|
| 吞吐限制 | `LIVE_SEND_INTERVAL_MS = 250` 与 `nextLiveRequestAt` | 避免每秒几十次的重复推送 |
| 并发限制 | 每个 `sendLive` 只做一次请求，无自动重试 | 减少重复帧与服务端压力 |
| 背压 | `liveFailureKind` 与 `liveFailures` 区分网络与服务端 | 快速恢复网络错误，保守回退接收器拒绝 |
| 资源安全 | `readReliableBody` 限 4096 字节，LIVE 读取也限 4096 字节 | 防止畸形长响应占满内存 |
| 超时保护 | reliable 请求使用 `RELIABLE_SEND_TIMEOUT_MS`，LIVE 使用 4000 毫秒 AbortSignal | 冻结或长时间挂起的请求能被回收 |
| 诊断安全 | `liveErrorEvidence` 不保留 message/stack，且只取长度≤64 的合法名称 | 防止 token、URL、栈信息进入日志 |
| 日志隔离 | `observeLive` 的 `business_live` 调用始终在 `try/catch` 中 | 日志失败不中断实时投递 |
| 视图安全 | `liveDeliveryView` 返回浅拷贝字段 | 外部无法直接改写内部时间戳或光标 |

**小节来源**
- [apps/companion/src/match-context/rivalhub-event-transport.ts:38-120](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L38-L120)
- [apps/companion/src/match-context/rivalhub-event-transport.ts:368-586](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L368-L586)
- [apps/companion/src/match-context/rivalhub-http-errors.ts:1-115](file://apps/companion/src/match-context/rivalhub-http-errors.ts#L1-L115)