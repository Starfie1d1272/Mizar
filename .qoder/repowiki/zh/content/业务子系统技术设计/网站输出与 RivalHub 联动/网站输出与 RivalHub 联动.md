# 网站输出与 RivalHub 联动

<cite>
**本文引用的文件**   
- [website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts)
- [service.ts](file://apps/companion/src/output/service.ts)
- [http-sink.ts](file://apps/companion/src/output/http-sink.ts)
- [reliable-outbox.ts](file://apps/com companion/src/output/reliable-outbox.ts)
- [outbox-codec.ts](file://apps/companion/src/output/outbox-codec.ts)
- [outbox-repository.ts](file://apps/companion/src/output/outbox-repository.ts)
- [reliable-delivery.ts](file://apps/companion/src/output/reliable-delivery.ts)
- [protocol.md](file://docs/reference/protocol.md)
- [output.ts](file://packages/protocol/src/output.ts)
- [rivalhub-connection.ts](file://apps/companion/src/match-context/rivalhub-connection.ts)
- [rivalhub-event-transport.ts](file://apps/companion/src/match-context/rivalhub-event-transport.ts)
- [rivalhub-read-client.ts](file://apps/companion/src/match-context/rivalhub-read-client.ts)
- [rivalhub-library.ts](file://apps/companion/src/match-context/rivalhub-library.ts)
- [rivalhub-authorization.ts](file://apps/companion/src/match-context/rivalhub-authorization.ts)
- [rivalhub-routes.ts](file://apps/companion/src/match-context/rivalhub-routes.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与职责划分](#项目结构与职责划分)
3. [核心组件](#核心组件)
4. [整体架构](#整体架构)
5. [关键流程详解](#关键流程详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与可见性影响](#性能与可见性影响)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

Mizar 的网站输出链路负责把制播运行时状态推送给网页，并与 RivalHub 在线联库、在线直播和可靠事件投递对接。该链路不是简单的实时通知：它需要幂等保障、落盘重传、窗口失活、令牌过期、站点跨域以及消息乱序等边界条件。核心目标是让网页既能看到当前节目快照，又能在断网或远端拒绝后正确恢复，同时不把错误传播到本地制播主流程。

数据源头是 `ProgramRuntime` 的投影结果。`OutputService` 基于投影变化派生两类输出：

- **LIVE 公开快照**：面向网站展示的压缩节目视图，由 `http-sink.ts` 封装为 HTTP POST。
- **可靠事实事件**：开打、开局、终局等带幂等键的关键业务事件，先缓存到 SQLite，再由定时任务重投。

RivalHub 侧通过四类组件共同完成握手、授权、连接维持、读写分离、API 语义封装及 Companion 接口暴露。

## 项目结构与职责划分

网站输出与 RivalHub 联动代码分布在 Companion 应用的输出模块、比赛上下文模块和网络协议包中。

| 层次 | 路径 | 主要职责 |
| --- | --- | --- |
| 生命周期装配 | [website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts) | 创建输出服务、绑定运行期依赖、注册路由、关闭时清理远端数据源收尾 |
| 输出调度 | [service.ts](file://apps/companion/src/output/service.ts) | 消费投影变更、生成 LIVE 快照与可靠事件、管理出队定时器 |
| 可靠队列 | [reliable-outbox.ts](file://apps/companion/src/output/reliable-outbox.ts) | 入队、退避重试、到期丢弃、写入业务日志 |
| 持久化 | [outbox-repository.ts](file://apps/companion/src/output/outbox-repository.ts) | SQLite WAL 表结构、幂等键索引、历史迁移、旧记录清理 |
| 类型与保留期 | [outbox-codec.ts](file://apps/companion/src/output/outbox-codec.ts) | 出队记录类型、统一保留期常量 |
| HTTP 投递 | [http-sink.ts](file://apps/companion/src/output/http-sink.ts) | 校验 URL 与令牌、发送 LIVE 与可靠请求、按状态分类结果 |
| 投递契约 | [reliable-delivery.ts](file://apps/companion/src/output/reliable-delivery.ts) | 超时、结果三元组和 sink 抽象 |
| RivalHub 连接 | [rivalhub-connection.ts](file://apps/companion/src/match-context/rivalhub-connection.ts) | 长连接、设备申领、会话失效、同步健康观察、统计与可靠转发 |
| 事件上下行 | [rivalhub-event-transport.ts](file://apps/companion/src/match-context/rivalhub-event-transport.ts) | LIVE 最小间隔、丢帧、连续未接收、控制失败键 |
| 只读查询 | [rivalhub-read-client.ts](file://apps/companion/src/match-context/rivalhub-read-client.ts) | 授权保护、ETag、刷新节流、统计目标与缓存失效 |
| 资料库浏览缓存 | [rivalhub-library.ts](file://apps/companion/src/match-context/rivalhub-library.ts) | 赛程与已浏览资料，绝不激活制作 |
| 授权凭据 | [rivalhub-authorization.ts](file://apps/companion/src/matchhub-authorization.ts) | 凭据文件、配对会话、鉴权请求与敏感信息脱敏 |
| Companion HTTP 接口 | [rivalhub-routes.ts](file://apps/companion/src/match-context/rivalhub-routes.ts) | 刷新赛程、查看连接、截图可见性与维护入口 |
| 公开协议契约 | [output.ts](file://packages/protocol/src/output.ts) | LIVE 与可靠事件 schema、版本、字段约束 |

```mermaid
graph TB
    Program["ProgramRuntime<br/>投影状态"] --> OutputService["OutputService<br/>输出调度"]
    OutputService --> Projector["projectLiveSnapshotV1<br/>LIVE 快照"]
    OutputService --> BuildReliable["buildReliableEventV2<br/>可靠事件"]
    BuildReliable --> Outbox["ReliableOutbox<br/>SQLite 出队"]
    Outbox --> HttpSink["createHttpReliableSink"]
    OutputService --> HttpLive["createHttpLiveSink"]
    HttpSink --> Connection["RivalHubConnection<br/>长连接"]
    HttpLive --> Connection
    Connection --> Transport["RivalHubEventTransport<br/>LIVE 与可靠事件"]
    Connection --> ReadClient["RivalHubReadClient<br/>只读查询"]
    ReadClient --> Library["RivalHubLibrary<br/>赛程浏览缓存"]
    Connection --> Authorization["RivalHubAuthorization<br/>凭据与配对"]
    WebsiteLifecycle["website-lifecycle.ts"] --> OutputService
    WebsiteLifecycle --> Routes["rivalhub-routes.ts<br/>Companion HTTP 接口"]
```

**图表来源**   
- [website-lifecycle.ts:70-192](file://apps/companion/src/output/website-lifecycle.ts#L70-L192)
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [http-sink.ts:1-123](file://apps/companion/src/output/http-sink.ts#L1-L123)
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [rivalhub-connection.ts:1-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L200)
- [rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)
- [rivalhub-read-client.ts:1-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L200)
- [rivalhub-library.ts:1-200](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L200)
- [rivalhub-authorization.ts:1-200](file://apps/companion/src/match-context/rivalhub-authorization.ts#L1-L200)
- [rivalhub-routes.ts:1-200](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L200)

**章节来源**   
- [website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [http-sink.ts:1-123](file://apps/companion/src/output/http-sink.ts#L1-L123)
- [protocol.md:1-125](file://docs/reference/protocol.md#L1-L125)

## 核心组件

### 输出服务

`OutputService` 是运行时投影与网络输出之间的中间层。它订阅投影变更，执行以下逻辑：

1. 更新当前投影、绑定与地图名单缓存。
2. 若配置了可靠出队器，则启动两秒轮询并立即尝试一次 flush。
3. 在运行时减少、提交或场景变化后调用 `afterRuntimeMutation`。
4. 判断是否具备进入生产中的在线绑定资格。
5. 生成开打与开局事件，并通过 `ReliableOutbox.enqueue` 落盘。
6. 对每一张直播中的计划地图再次检查并排队。
7. 当试验模式被隔离时丢弃待处理生产者。

它不会直接持有远端地址，而是通过 `sink`、`liveSink`、`exactSource` 和 `isActiveOnlineBinding` 注入能力，因此同一个服务可用于本地直出或 RivalHub 在线通道。

```mermaid
flowchart TD
    Mutation["运行时投影或制作提交"] --> Update["更新投影、绑定与名单缓存"]
    Update --> Eligible{"是否在线绑定且非测试隔离"}
    Eligible -->|否| End["结束"]
    Eligible -->|是| Capture["采集权威来源信息"]
    Capture --> BuildStart["构建 match_started 或 map_started"]
    BuildStart --> Enqueue["ReliableOutbox.enqueue"]
    Enqueue --> Schedule["等待下一次 or 触发 flush"]
    Schedule --> Flush["按超期、重试时间与保留期输出"]
```

**图表来源**   
- [service.ts:120-200](file://apps/companion/src/output/service.ts#L120-L200)

**章节来源**   
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)

### 可靠出队器

`ReliableOutbox` 承担“入队即幂等”的职责。它的核心特性包括：

- 入队前用 `parseReliableEventV2` 校验事件，无效事件不入库。
- 使用幂等键作为 SQLite 主键，重复入队不会产生重复条目。
- 失败重试采用指数退避，上限为六十秒。
- `map_ended` 保留七天，其余事件保留一天。
- 退出时中止正在进行的 flush，关闭数据库句柄。
- 成功、拒收和重试分别产生诊断和业务日志。

`OutboxRepository` 使用 SQLite WAL 模式、按状态和时间的复合索引，并清除三十天前的已完成条目。它还处理从旧版 `map_ended` 记录到新版幂等键结构的迁移，但不会因为损坏的历史数据阻止服务启动。

```mermaid
flowchart TD
    Start(["enqueue"]) --> Validate["解析并校验可靠事件"]
    Validate --> Valid{"校验通过？"}
    Valid -->|否| Reject["返回 false"]
    Valid -->|是| Insert["INSERT OR IGNORE 幂等键"]
    Insert --> Inserted{"插入成功？"}
    Inserted -->|否| Duplicate["视为已有请求"]
    Inserted -->|是| Journal["写入 pending 业务日志"]
    Journal --> Ready(["准备等待 flush"])
```

**图表来源**   
- [reliable-outbox.ts:49-79](file://apps/companion/src/output/reliable-outbox.ts#L49-L79)
- [outbox-repository.ts:136-170](file://apps/companion/src/output/outbox-repository.ts#L136-L170)

**章节来源**   
- [reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)
- [outbox-codec.ts:1-14](file://apps/companion/src/output/outbox-codec.ts#L1-L14)
- [outbox-repository.ts:1-272](file://apps/companion/src/output/outbox-repository.ts#L1-L272)

### HTTP 投递

`createHttpReliableSink` 将可靠事件序列化为 JSON，携带 Bearer 令牌、内容类型和服务端权威修订；`createHttpLiveSink` 将最新直播快照 POST 给指定 URL。两者都启用手动重定向、超时取消和响应体清理，避免资源泄露。

HTTP 状态分类规则遵循公开协议约定：

- 2xx 表示接受；非空对象正文中的 `outcome: needs_attention` 可上传为警告。
- 408、429、5xx、网络异常转为重试。
- 其他 4xx 转为一次性拒绝，避免无限回环。

LIVE 投递没有独立幂等重试语义，失败快照直接丢弃，因为上层保证 `OutputService` 始终提供最新值。

**章节来源**   
- [http-sink.ts:1-123](file://apps/companion/src/output/http-sink.ts#L1-L123)
- [reliable-delivery.ts:1-16](file://apps/companion/src/output/reliable-delivery.ts#L1-L16)
- [protocol.md:126-250](file://docs/reference/protocol.md#L126-L250)

### RivalHub 连接层

`RivalHubConnection` 是唯一对外暴露在线联动的运行时入口。它持有：

- 一个 `RivalHubEventTransport`，负责 LIVE 与可靠事件的上下行状态。
- 设备申领与租约续期，防止多个设备同时抢占同一比赛。
- 当前安装身份、停止匹配 ID、事件流控制和监控心跳。
- 对 `matchId`、生产实例、会话、地图 epoch 和权威修订的组合判定，用于识别有效会话。

当 `WebsiteLifecycle` 调用 `sendReliableV2` 或 `sendLive` 时，实际流量经传输层到达 RivalHub API；握手失败、认证失败、许可冲突、会话切换、窗口失活都由该层转化为诊断与业务证据。

**章节来源**   
- [rivalhub-connection.ts:1-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L200)

### 事件传输层

`RivalHubEventTransport` 管理三种输出状态：

| 状态 | 含义 |
| --- | --- |
| `idle` | 无最近交付或已重置 |
| `accepted` | 服务端近期接受 |
| `dropped` | 正常丢帧，例如窗口失活或新画面覆盖 |
| `failing` | 出现持续传输、接收或服务端确认问题 |

它限制 LIVE 最小发送间隔为 250 毫秒；同一时间只发出一个请求，后续快照替换旧负载。连续未接收会累积计数并在超过一定阈值时标记 `failing`，直到收到新的 `accepted`。它还提供控制失败键，使 `RivalHubConnection` 能区分同一执行业务内的真实接收故障与服务端授权失效。

**章节来源**   
- [rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)

### 只读查询与资料库

`RivalHubReadClient` 负责赛事资料、已浏览库摘要与广播统计的读取：

- 赛程缓存不超过六十秒。
- ETag 与 304 用于减少重复详情读取。
- 401、403 进入授权保护分支，不再频繁重试。
- 408、429、5xx 带延迟重试。
- 统计请求携带比赛、赛事与两支队伍标识，并做长度、格式和参与者一致性校验。
- 安装身份或队伍变化时清空作用域，避免跨比赛复用数据。

`RivalHubLibrary` 仅用于浏览操作：加载已存赛程、按需读取比赛 manifest、过滤近十四天的比赛条目，并把权限相关字段重新从本次赛程响应中恢复。它明确不激活比赛，也不提供制播权威。

**章节来源**   
- [rivalhub-read-client.ts:1-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L200)
- [rivalhub-library.ts:1-200](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L200)

### 授权与凭据

`RivalHubAuthorization` 保存基础地址、安装凭据、安装 ID、赛事 ID、显示名称和可选观众身份。它：

- 仅允许 HTTPS，或本地回环 HTTP。
- 校验 URL 中不得嵌入用户名、密码、哈希或查询参数。
- 将凭据文件读取、解析、校验过程拆分进独立阶段。
- 在语法错误或堆栈中遮盖凭据片段。
- 所有请求附加 `Bearer` 令牌，并根据操作设置短连接或控制超时。
- 区分 `pairing/idle/pending` 与授权后的安装状态。

**章节来源**   
- [rivalhub-authorization.ts:1-200](file://apps/companion/src/match-context/rivalhub-authorization.ts#L1-L200)

### Companion HTTP 接口

`registerRivalHubConnectionRoutes` 暴露的操作包括：

| 接口方向 | 用途 |
| --- | --- |
| POST `/operator/rivalhub/stats/refresh` | 强制刷新统计，跳过六十年冷却 |
| GET / operator 路由族 | 关联、配对、手动刷新、连接状态、连接可用性与维护状态 |
| 维护钩子 | 周期内自动检查来源、拉取统计并懒刷新比赛资料 |

路由以本机回环 Origin 策略为基础，对网站数据刷新还要求当前绑定属于相同赛事，并对 BP 差异给出“需确认”的提示信息。

**章节来源**   
- [rivalhub-routes.ts:1-200](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L200)

## 整体架构

```mermaid
sequenceDiagram
    participant Runtime as "ProgramRuntime"
    participant Service as "OutputService"
    participant Outbox as "ReliableOutbox"
    participant Conn as "RivalHubConnection"
    participant Transport as "RivalHubEventTransport"
    participant Server as "RivalHub 服务端"

    Runtime->>Service: 投影减少或制作提交
    Service->>Outbox: enqueue(event)
    Outbox-->>Service: 幂等入队结果
    Note over Service,Outbox: LIVE 快照由消费者直接投递
    Service->>Conn: sendReliableV2(event)
    Conn->>Transport: 上报 delivery 状态
    Transport->>Server: HTTP POST 可靠事件
    Server-->>Transport: accepted / retry / rejected
    Transport-->>Conn: 业务证据与控制失败键
    Conn-->>Service: 交付结果
    Service->>Service: 等待下一周期 flush
```

**图表来源**   
- [website-lifecycle.ts:105-153](file://apps/companion/src/output/website-lifecycle.ts#L105-L153)
- [service.ts:120-200](file://apps/companion/src/output/service.ts#L120-L200)
- [reliable-outbox.ts:79-145](file://apps/companion/src/output/reliable-outbox.ts#L79-L145)
- [rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)

## 关键流程详解

### 从 `outbox.enqueue` 到前端 rehydrate 的完整调用链

1. 运行时发生节目状态变化。
2. `OutputService.afterRuntimeMutation` 构造开打或开局事件。
3. `ReliableOutbox.enqueue` 校验事件并用幂等键写入 SQLite。
4. 业务日志记录待交付状态。
5. `OutputService.start` 建立每两秒一次的定时 flush。
6. flush 从最近超时记录取出候选事件。
7. `http-sink` 以 JSON、令牌和权威修订发起 POST。
8. 返回 `accepted` 时标记已接受，可能附带 `needs_attention`。
9. `retry` 时按指数退避更新下次尝试时间。
10. `rejected` 时永久记录原因，不再自动重投。
11. 前端拿到 LIVE 快照或可靠事件后，按幂等键去重并重新 hydrate 网站视图。

```mermaid
sequenceDiagram
    participant Producer as "节目转换"
    participant Outbox as "ReliableOutbox"
    participant Repo as "OutboxRepository"
    participant Sink as "createHttpReliableSink"
    participant Hub as "RivalHub"
    participant Frontend as "浏览器"

    Producer->>Outbox: enqueue(event)
    Outbox->>Repo: INSERT OR IGNORE
    Repo-->>Outbox: 已插入或重复
    Note over Outbox: 定时任务启动
    Outbox->>Sink: send(event, signal)
    Sink->>Hub: HTTP POST with token
    Hub-->>Sink: accepted / retry / rejected
    Sink-->>Outbox: ReliableDeliveryResult
    Outbox->>Repo: 标记 accepted / retry / rejected
    Hub-->>Frontend: LIVE 或可靠事件
    Frontend-->>Frontend: 幂等去重并 rehydrate
```

**图表来源**   
- [service.ts:140-200](file://apps/companion/src/output/service.ts#L140-L200)
- [reliable-outbox.ts:64-145](file://apps/companion/src/output/reliable-outbox.ts#L64-L145)
- [http-sink.ts:30-110](file://apps/companion/src/output/http-sink.ts#L30-L110)

### 窗口失活与帧失压

当 RivalHub 上游发现新的直播画面或设备接管时，传输层可返回 `frame_expired` 或 `contended`。此时：

- 旧帧不阻塞后续快照；
- 计数器归类为 `dropped`；
- 若连续未收到 `accepted`，`consecutiveUnaccepted` 逐步上升；
- 超过容忍阈值后标记 `failing`；
- 一旦新帧被接受，计数归零并可报告恢复。

LIVE 发送存在 250 毫秒最小间隔，因此高帧率画面不会造成逐帧上行风暴。网站只应消费当前最新帧，不需要自行补全历史。

**章节来源**   
- [rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)
- [http-sink.ts:78-110](file://apps/companion/src/output/http-sink.ts#L78-L110)
- [protocol.md:200-352](file://docs/reference/protocol.md#L200-L352)

### 丢包与重传策略

- 网络错误或 408、429、5xx 一律重试。
- 重试次数受指数退避限制，最大六十秒。
- 请求内部另有 5 秒超时；HTTP 客户端还有默认超时配置。
- 最终重试失败会进入 `rejected`，需要人工干预或上游恢复后再刷新。
- `context_stale` 只在范围仍匹配时合并刷新；`reconcile` 不抬升游标，也不重放。
- 网站拒绝不会静默丢帧：可靠队列保留原载荷、原因码与时间戳，直到确认或过期。

**章节来源**   
- [reliable-outbox.ts:83-145](file://apps/companion/src/output/reliable-outbox.ts#L83-L145)
- [http-sink.ts:36-110](file://apps/companion/src/output/http-sink.ts#L36-L110)
- [protocol.md:260-352](file://docs/reference/protocol.md#L260-L352)

### 站点可见性控制

`website-lifecycle.ts` 通过 `useRivalHubLive` 与 `isActiveOnlineBinding` 双重判定是否走 RivalHub：

| 判定项 | 含义 |
| --- | --- |
| 连接处于 paired 状态 | 已与站点完成身份绑定 |
| 绑定来源为 online | 当前节目来自在线资料 |
| 比赛 ID 一致 | 防止误推其他场次 |
| 尚未开启线上候选加载 | 避免跨场次污染 |
| 非试验待定 | 实验输入不得上线 |
| 生产模式为 live | 预览或调试不应公开 |

当任一条件失败时，输出会回落到可选的本地 sink，或按选项直接完成而不发送。这种分层设计让本地开发者仍可测试输出，而正式线上画面必须满足全部可见性条件。

**章节来源**   
- [website-lifecycle.ts:86-153](file://apps/companion/src/output/website-lifecycle.ts#L86-L153)

## 依赖关系分析

```mermaid
graph LR
    Protocol["@mizar/protocol/output"] --> ReliableOutbox["ReliableOutbox"]
    Protocol --> HttpSink["createHttpReliableSink"]
    Protocol --> OutputService["OutputService"]
    Repository["OutboxRepository"] --> ReliableOutbox
    ReliableDelivery["ReliableDelivery"] --> ReliableOutbox
    ReliableDelivery --> HttpSink
    Authorized["RivalHubAuthorization"] --> Transport["RivalHubEventTransport"]
    Library["RivalHubLibrary"] --> ReadClient["RivalHubReadClient"]
    Connection["RivalHubConnection"] --> Transport
    Connection --> ReadClient
    Connection --> Authorized
    WebsiteLifecycle["website-lifecycle.ts"] --> OutputService
    WebsiteLifecycle --> Connection
    WebRoutes["rivalhub-routes.ts"] --> Connection
```

**图表来源**   
- [website-lifecycle.ts:1-69](file://apps/companion/src/output/website-lifecycle.ts#L1-L69)
- [service.ts:1-30](file://apps/companion/src/output/service.ts#L1-L30)
- [reliable-outbox.ts:1-10](file://apps/companion/src/output/reliable-outbox.ts#L1-L10)
- [http-sink.ts:1-8](file://apps/companion/src/output/http-sink.ts#L1-L8)
- [rivalhub-event-transport.ts:1-25](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L25)
- [rivalhub-connection.ts:1-35](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L35)
- [rivalhub-read-client.ts:1-30](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L30)
- [rivalhub-library.ts:1-16](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L16)

从耦合角度看：

- `OutputService` 仅依赖抽象 sink，不感知 RivalHub 具体实现，符合单一职责。
- `ReliableOutbox` 依赖协议解析与 SQLite 存储，但不关心远端地址。
- `RivalHubConnection` 组合事件传输、只读查询与授权，是对外唯一在线集成点。
- `rivalhub-routes.ts` 通过 `setDiagnosticHandler` 将底层错误转成 Companion 日志，而不是中断页面访问。
- 外部依赖集中在 `@mizar/protocol/output`、SQLite、`fetch` 和文件系统，便于单独测试。

潜在循环风险较低，但 `RivalHubConnection` 同时消费 `program` 快照、比赛绑定与统计查询，需要注意三个数据源的生命周期保持一致，否则容易出现“数据已到、连接仍未生效”的短暂不一致。

**章节来源**   
- [website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)
- [service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [rivalhub-connection.ts:1-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L200)
- [rivalhub-routes.ts:1-200](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L200)

## 性能与可见性影响

### 资源占用

| 环节 | 主要成本 | 保护措施 |
| --- | --- | --- |
| 投影到事件 | JSON 序列化与数据库写入 | WAL、主键幂等、批量只读索引 |
| 可靠事件发送 | 网络 I/O | 指数退避、单次并发、五秒内部超时 |
| LIVE 快照发送 | 高频 POST | 最小间隔 250 毫秒、最新帧覆盖 |
| 站点资料刷新 | 磁盘写与网络 | 六十一秒冷却、请求合并、ETag |
| 统计查询 | 远程 REST | 授权保护与延迟重试 |

### 对网站可见性的影响

- 仅当 RivalHub 处于 `paired` 且节目为在线直播时才推送。
- 可观测的连接失败会向操作员返回阻塞原因，而不是把内部错误抛给普通网页。
- 出站快照失败不会阻塞本地 HUD 与雷达更新。
- `map_ended` 保留更久，有助于赛后重建比分和最终名单。
- 诊断代码与业务日志应保留时间戳、`matchId`、会话和生产实例，便于定位回放。

### 优化建议

1. 监控 `consecutiveUnaccepted` 和 `liveFailureKind`，尽早发现站点侧接收端问题。
2. 关注 outbox 中 `nextAttemptAt` 聚集情况，评估是否需要提高服务器可用性而非盲目缩短重试间隔。
3. 对于高频比赛，限制同时打开的 `detail(matchId)` 数量，避免遍历整个赛程。
4. 对 `stats` 请求利用 `if-none-match`，减少对远端的压力。
5. 对生产环境使用固定域名与 HTTPS，不要通过浏览器代理转发隐藏端口。
6. 定期导出 outbox 与诊断数据，避免长期堆积导致日志与 SQL 查询变慢。

[本节为通用优化指导，不直接分析具体代码实现]

## 故障排查指南

### 握手失败

握手失败的常见原因是基础地址不符合安全规范、缺少证书、DNS 不可解析或跨域策略拦截。

排查步骤：

1. 检查基础地址是否为 HTTPS，且不包含用户名、密码、哈希或多余路径。
2. 查看 `RivalHubAuthorization.load` 阶段的诊断输出，区分读取失败、JSON 解析失败和验证失败。
3. 确认站点 API 基础路径与 `/api/mizar/...` 拼接正确。
4. 若使用开发环境，仅允许本地回环 HTTP，不要把任意主机名当作回环。
5. 若提示无法找到凭据文件，说明尚未配对或凭据已被删除。

**章节来源**   
- [rivalhub-authorization.ts:67-150](file://apps/companion/src/match-context/rivalhub-authorization.ts#L67-L150)

### 令牌过期

令牌过期通常返回 401。事件传输层会将其映射为授权过期，`RivalHubConnection` 可根据会话键决定是否重新建立连接或暂停推送。

排查步骤：

1. 查看 `rivalhub-routes.ts` 中 `live` 相关的持续性失败日志。
2. 检查诊断 handler 中的 `authorization_expired` 或 `permission_denied`。
3. 重新执行配对或刷新安装凭据。
4. 确认站点没有撤销安装身份。
5. 如果新令牌获取成功，注意不能因为晚到的旧回执覆盖新会话。

**章节来源**   
- [rivalhub-event-transport.ts:70-120](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L70-L120)
- [rivalhub-routes.ts:40-95](file://apps/companion/src/match-context/rivalhub-routes.ts#L40-L95)
- [rivalhub-authorization.ts:150-200](file://apps/companion/src/match-context/rivalhub-authorization.ts#L150-L200)

### 站点跨域

浏览器只能访问同源 WebSocket 或受控页面。Companion 默认监听本地回环；LAN 模式只开放公共查看，不授予私有读取或写入。

排查步骤：

1. 若网页与 Companion 同进程，无需额外配置 Origin。
2. 若非回环浏览器访问，启用 LAN 模式并设置精确 `LOCAL_WEB_ALLOWED_ORIGINS`。
3. 不要使用白名单授予 `/operator/runtime/*` 或私有凭据接口。
4. 核对页面是否使用 `ws:` 或 `wss:` 协议，不要混用。
5. 若看到 403 且消息为“本机页面来源无效”，应先修正 Origin，而不是放宽权限。

**章节来源**   
- [protocol.md:30-90](file://docs/reference/protocol.md#L30-L90)
- [rivalhub-routes.ts:96-120](file://apps/companion/src/match-context/rivalhub-routes.ts#L96-L120)

### 消息乱序与回放顺序

可靠事件使用幂等键和权威修订识别事务。Web 端必须做到：

- 收到事件后立即检查本地是否已处理相同幂等键。
- 先应用 `match_started`，再应用 `map_started`，最后应用 `map_ended`。
- 遇到 `context_stale` 合并刷新当前上下文，不重放历史。
- 遇到 `reconcile` 不提升本地游标。
- 终图结果只有在比对官方比分和人工接管后，才更新最终赛果。

若前端显示回合错乱：

1. 核对 `cursor.producerInstanceId`、`liveSessionId`、`mapEpoch`。
2. 确认事件没有因浏览器重连而丢失基线。
3. 检查是否有重复幂等键带来的静默跳过。
4. 检查是否把后台扫描的陈旧文档误认为当前制作。

**章节来源**   
- [protocol.md:90-125](file://docs/reference/protocol.md#L90-L125)
- [protocol.md:200-352](file://docs/reference/protocol.md#L200-L352)
- [output.ts:1-200](file://packages/protocol/src/output.ts#L1-L200)

### outbox 堆积或永不成功

| 症状 | 可能原因 | 建议动作 |
| --- | --- | --- |
| 一直 `pending` | 远端 408/429/5xx 或网络超时 | 检查站点健康、令牌、防火墙、反向代理 |
| 一直 `retry` | 指数退避仍在生效 | 观察下次尝试时间和错误码，不要立即重发 |
| 变为 `rejected` | 非临时 4xx 或其他一次性失败 | 保留原始事件与原因码，手工修复后重新接入 |
| 变为 `expired` | `match_started/map_started` 超过一天 | 检查上游是否从未接受，必要时清理并重新触发作赛事件 |
| `map_ended` 七天后才过期 | 设计如此 | 用于赛后补投，不视为缺陷 |
| 启动就加载失败 | SQLite 权限或损坏 | 检查 `.sqlite` 文件可读、磁盘空间与数据库结构 |

**章节来源**   
- [reliable-outbox.ts:83-145](file://apps/companion/src/output/reliable-outbox.ts#L83-L145)
- [outbox-repository.ts:168-230](file://apps/companion/src/output/outbox-repository.ts#L168-L230)
- [website-lifecycle.ts:141-153](file://apps/companion/src/output/website-lifecycle.ts#L141-L153)

### LIVE 连续失败

| 指标 | 排查重点 |
| --- | --- |
| `dropped` | 站点窗口变化或新设备抢占，通常是正常现象 |
| `failing` | 传输、接收或确认出现持续问题 |
| `consecutiveUnaccepted` 升高 | 检查站点接收方是否正常、TLS、负载均衡与健康探针 |
| `reason` 为空 | 先确认是否只是空闲等待下一帧 |
| `controlFailure` 为 `authorization_expired` | 重新建立连接，不要原地重放旧帧 |

**章节来源**   
- [rivalhub-event-transport.ts:1-200](file://apps/companion/src/match-context/rivalhub-event-transport.ts#L1-L200)
- [rivalhub-routes.ts:60-95](file://apps/companion/src/match-context/rivalhub-routes.ts#L60-L95)

## 结论

网站输出与 RivalHub 联动是一个多阶段管道：`ProgramRuntime` 产生投影变化，`OutputService` 生成公开快照和可靠事件，`ReliableOutbox` 用幂等键与 SQLite 保障弱网下的重试，`http-sink` 按 HTTP 语义分类结果，`RivalHubConnection` 与 `RivalHubEventTransport` 维护握手、令牌、设备和窗口生命，`RivalHubReadClient` 与 `RivalHubLibrary` 提供只读查询与浏览缓存，`RivalHubAuthorization` 管安全凭据，`rivalhub-routes.ts` 暴露给 Companion 的稳定接口。

这套设计的核心优势在于可恢复性和边界清晰：本地投影不会被网络失败阻塞；网站不会收到超出当前会话、地图或比赛的事件；失败有幂等、有日志、有保留期；握手、认证、站点跨域和乱序都有明确的观测点。若要继续扩展，应保持 sink 与传输层解耦，新增任何外部站点都应通过独立凭证与作用域接入，而不是改写现有出队与交付语义。

[本节为总结性内容，不直接分析具体代码实现]