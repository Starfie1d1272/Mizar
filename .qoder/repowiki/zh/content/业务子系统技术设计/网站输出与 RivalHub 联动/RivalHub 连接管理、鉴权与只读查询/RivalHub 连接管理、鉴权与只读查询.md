# RivalHub 连接管理、鉴权与只读查询

<cite>
**本文引用的文件 **
- [rivalhub-connection.ts](file://apps/companion/src/match-context/rivalhub-connection.ts)
- [rivalhub-authorization.ts](file://apps/companion/src/match-context/rivalhub-authorization.ts)
- [rivalhub-read-client.ts](file://apps/companion/src/match-context/rivalhub-read-client.ts)
- [rivalhub-library.ts](file://apps/companion/src/match-context/rivalhub-library.ts)
- [rivalhub-routes.ts](file://apps/companion/src/match-context/rivalhub-routes.ts)
- [index.ts](file://packages/rivalhub/src/index.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件详解](#关键组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与可靠性特征](#性能与可靠性特征)
8. [真实调用流程示例](#真实调用流程示例)
9. [常见问题排查](#常见问题排查)
10. [安全注意事项](#安全注意事项)
11. [结论](#结论)

## 简介

本文件聚焦 Mizar Companion 中 RivalHub 连接的生命周期：安装信息发现、凭据持久化、配对授权、数据源声明与维护、可靠事件投递、只读赛事库，以及 Companion 通过 HTTP 接口暴露给浏览器的能力边界。该功能由 `apps/companion/src/match-context` 中的多个协作模块组成，而 `packages/rivalhub` 提供对网站 Manifest、赛程文档和 BP demo 的通用类型校验工具。

设计目标可概括为四点：

- 将安装元信息和敏感凭证限制在本地进程内，仅对外暴露最小投影，如已配对的比赛标识、设备名称、当前活跃数据源及健康状态。
- 把连接建立、授权会话、断言续期、租约回收、错误诊断与业务日志分离，避免单点异常污染传输通道。
- 通过只读客户端加载赛事名单、赛程和 Manifest，但“阅读”不等于“生产”，不授予赛事控制权限。
- 为前端 Companion UI 提供稳定的 `/local` 或 `/operator` HTTP 契约，使网页只能在受 Origin 策略、绑定上下文和生产开关共同约束的前提下发起操作。

## 项目结构

RivalHub 相关逻辑集中在 Companion 的 `match-context` 层，并向输出服务、站点生命周期、调度窗口控制器、历史统计等模块暴露接口。

```mermaid
graph TB
    Routes["Companion HTTP 路由<br/>rivalhub-routes.ts"] --> Connection["RivalHub 连接<br/>rivalhub-connection.ts"]
    Connection --> Authorization["安装与授权<br/>rivalhub-authorization.ts"]
    Connection --> ReadClient["只读查询客户端<br/>rivalhub-read-client.ts"]
    ReadClient --> Library["赛事浏览库<br/>rivalhub-library.ts"]
    Library --> SharedSchema["通用赛程与 Manifest 校验<br/>packages/rivalhub"]
    Connection --> EventTransport["网站事件传输<br/>rivalhub-event-transport.ts"]
    Authorization --> Network["远端网站 API"]
    ReadClient --> Network
    EventTransport --> Network
```

**图表来源 **
- [rivalhub-routes.ts:1-40](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L40)
- [rivalhub-connection.ts:1-25](file://apps/companion/src/match-context/rivalhub-connection.ts#L1-L25)
- [rivalhub-authorization.ts:1-20](file://apps/companion/src/match-context/rivalhub-authorization.ts#L1-L20)
- [rivalhub-read-client.ts:1-30](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L30)
- [rivalhub-library.ts:1-20](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L20)
- [index.ts:1-4](file://packages/rivalhub/src/index.ts#L1-L4)

`rivalhub-connection.ts` 是连接中心，持有：

| 职责 | 说明 |
|---|---|
| 安装视图 | 对外返回 `paired`、比赛标识、显示名、用户身份、调度警告和设备信息。 |
| 授权委托 | 将网络请求、错误诊断和业务证据转交给 `RivalHubAuthorization`。 |
| 只读读取委托 | 通过 `RivalHubReadClient` 访问赛程、Manifest 和统计快照。 |
| 事件传输集成 | 将 `RivalHubEventTransport` 的请求函数、安装回调、source 视图、超时和诊断注入其中。 |
| 数据源声明维护 | 负责 claim、renew、release、租约丢失处理、主动释放与关闭清理。 |
| 同步健康监控 | 根据 Live 快照、传输状态和设备归属判断预期同步是否健康。 |

**章节来源 **
- [rivalhub-connection.ts:25-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L25-L200)
- [rivalhub-routes.ts:1-40](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L40)

## 核心组件

### RivalHubConnection：封装安装元信息与连接状态

`RivalHubConnection` 不直接保存用户凭证；它通过 `authorization.installation` 间接获得 baseUrl、competitionId、displayName 等元信息。对外公开 `view()` 方法时，返回值包含以下字段：

| 字段 | 含义 | 何时可能为空 |
|---|---|---|
| `paired` | 当前是否存在已完成验证的安装记录 | 尚未完成连接、未成功 load、凭证文件不存在或损坏时为 `false` |
| `competitionId` | 当前安装所属赛事 | 未就绪时为 `null` |
| `displayName` | 站点展示名称 | 未就绪时为 `null` |
| `authorizedUser` | 授权用户标识 | 网站未返回用户信息或校验失败时为 `null` |
| `scheduleWarning` | 赛事调度读取告警 | 尚未读取或读取失败时可能为 `null` |
| `activeSourceMatchId` | 尚未被放弃、也未租约丢失的数据源比赛 ID | 租约丢失、draining、无 source 时为 `null` |
| `activeDeviceName` | 当前设备显示名 | 当前设备不属于该匹配时为 `null` |
| `pairing` | 浏览器配对状态 | 非 `idle` 且存在待处理配对会话时为其他值 |
| `stoppedMatchId` | 被显式停止的比赛 | 未停止时为 `null` |
| `sourceCommandPending` | 是否有正在排队的 claim/release 命令 | 空闲时为 `false` |
| `liveDelivery` | 实时投递视图 | 无 source 时返回默认空闲视图 |

连接内部还维护以下关键行为：

1. `setDiagnosticHandler` 和 `setBusinessEvidenceHandler` 允许上层观察原始错误或业务证据。诊断处理器不会把内部捕获的异常变成上层未捕获错误。
2. `business()` 把 matchId、竞争标识、上下文修订、权威修订、Live session、Producer 实例、地图阶段、程序源生成号与具体原因编码组合成结构化证据。
3. `claim()`、`resumeSync()`、`claimAutomatically()` 都经过串行命令队列，保证 claim/renew/release 顺序执行。
4. `syncHealth()` 不是“是否连接”的判断，而是“是否应该同步并且是否已接受近期直播”的判定；它区分 inactive、waiting、healthy、attention 等状态，并记录 incidentId。
5. `shutdownSource(signal)` 进入关闭阶段后不再重新申请自动 claim，并对所有 pending claim、lease 计时器和 release 流程传入信号，让网络释放尽早中断。
6. `view().liveDelivery` 来自事件传输层的 DeliveryView，而非瞬时一次网络查询，因此可以稳定反映回退间隔、未接受计数和持续时长。

**章节来源 **
- [rivalhub-connection.ts:25-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L25-L200)
- [rivalhub-connection.ts:420-520](file://apps/companion/src/match-context/rivalhub-connection.ts#L420-L520)
- [rivalhub-connection.ts:520-620](file://apps/companion/src/match-context/rivalhub-connection.ts#L520-L620)
- [rivalhub-connection.ts:620-700](file://apps/companion/src/match-context/rivalhub-connection.ts#L620-L700)

### RivalHubAuthorization：凭据加载、BaseUrl 校验与 Bearer 认证

`RivalHubAuthorization` 负责：

- 从固定 JSON 路径读取安装配置。
- 校验 `credential`、`installationId`、`competitionId` 必填字段。
- 使用 `normalizeBaseUrl()` 限制协议、主机名、端口、查询串、片段和用户信息，不允许明文 token 出现在 URL 中。
- 把远程站点的 `authorizedUser.userId` 和 `displayName` 归一化并限制长度。
- 使用 `replaceDurableJson()` 覆盖写入配置文件，并通过 `serialize` 保护并发写操作。
- 构造 `Authorization: Bearer <credential>` 请求头，追加 `redirect: manual` 以及针对不同 operation 的超时信号。
- 对响应解析失败抛出专用响应错误，并在原始错误证据中保留脱敏后的异常信息。

对外公开的关键语义如下：

| API | 主要责任 | 重要约定 |
|---|---|---|
| `load(onLoaded)` | 异步读取、解析、校验、归一化安装配置 | 找不到文件视为尚未初始化，不会立即报错；非法格式会触发诊断。 |
| `rememberViewer(installation, viewer)` | 保存网站回传的已查看用户信息 | 只在仍为当前安装对象时才落盘。 |
| `startPairing()` / `pollPairing()` | 启动浏览器授权会话并轮询其状态 | 受序列化器保护，避免重复启动冲突。 |
| `request(operation, init)` | 向远端 `/api/mizar/<operation>` 发请求 | 缺少安装时会抛出“请先连接 RivalHub。”；网络错误会被包装为安全的 `networkError`。 |
| `readJson(response)` | 统一解析 JSON | 解析失败转为 `RivalHubResponseError`。 |
| `forgetAll(...)` | 移除本地配置文件并清空当前/授权/待配对状态 | 成功删除后重置所有状态，并通知上层。 |
| `redactionValues()` | 返回应脱敏的值列表 | 包括 credential、pollToken，防止令牌泄露到普通日志。 |

需要特别说明的是：**凭据只以临时变量和受控文件形式存在于本机进程**。连接创建时若配置文件缺失，则处于“未连接”；只有成功完成 pairing 或已有有效持久化条目后才能建立生产数据源。

**章节来源 **
- [rivalhub-authorization.ts:1-40](file://apps/companion/src/match-context/rivalhub-authorization.ts#L1-L40)
- [rivalhub-authorization.ts:80-150](file://apps/companion/src/match-context/rivalhub-authorization.ts#L80-L150)
- [rivalhub-authorization.ts:150-210](file://apps/companion/src/match-context/rivalhub-authorization.ts#L150-L210)

### RivalHubReadClient：无双向传输的只读查询

`RivalHubReadClient` 面向“只读”场景，它不需要双向事件投递即可访问赛事资料。其主要能力包括：

- 根据当前 `MatchContext.matchId`、`competition.competitionId`、双方 `entryId` 计算 statsTarget。
- 缓存最近一次的广播统计，遇到 `304 Not Modified` 复用本地值。
- 遇到 `401` 或 `403` 时将该安装标记为“授权被阻断”，后续同类目标直接返回空，而不是立即重试造成无限风暴。
- 对 408、429、5xx 等可恢复错误按 `Retry-After` 或至少 30 秒延迟重放。
- 使用 ETag 减少重复下载。
- 管理 schedule 与 Manifest 缓存，并在安装切换时清除过期数据。

对外暴露的主要方法语义：

| API | 返回值约定 | 边界条件 |
|---|---|---|
| `stats(target, refresh?)` | 返回 `BroadcastStats` 或 `null` | target 无效、授权被阻断、超时或远端不可用返回 `null`。 |
| `getSchedule()` | 最近 60 秒内命中则返回缓存 `ScheduleWindowV1`，否则返回 `null` | 不阻塞网络。 |
| `schedule(from, to)` | 通过网络获取赛程 | 由 `view()` 和刷新入口驱动。 |
| `library(fresh?)` | 返回日程 + 已发现的比赛详细清单 | 初次发现会先等待后台刷新完成。 |
| `libraryDetail(matchId, fresh?)` | 返回单场比赛 Manifest 文档 | 不在赛程中或远端数据不符时抛出错误。 |
| `matchSource(matchId, fresh?)` | 为上层选择赛事准备只读数据源 | 用于 `controller.loadOnlineMatch` 之前校验数据可用性。 |
| `statsFetchedAt(target)` | 最近抓取时间 | 从未取得有效快照时为 `null`。 |
| `getStatsSnapshot(target)` | 当前稳定快照 | 便于刷新前后对比。 |
| `clearStats()` | 清空统计缓存与阻塞标记 | 通常在断开或安装切换时调用。 |

**章节来源 **
- [rivalhub-read-client.ts:1-50](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L50)
- [rivalhub-read-client.ts:50-120](file://apps/companion/src/match-context/rivalhub-read-client.ts#L50-L120)
- [rivalhub-read-client.ts:120-220](file://apps/companion/src/match-context/rivalhub-read-client.ts#L120-L220)

### RivalHubLibrary：更高语义的赛事浏览缓存

`RivalHubLibrary` 的定位是“浏览缓存”，明确不承担生产权威。它把远端赛程和单个比赛的 Manifest 合并成本地可读列表，并提供相对友好的失败体验：

- 首次 `view()` 会先尝试读取磁盘中的 `Saved` 结构。
- 即使网站暂时不可达，仍返回上次可用赛程的缩小窗口，过滤未来 14 天和过去 14 天的比赛。
- 如果连续刷新失败，会设置 `retryNotBefore`，并把 `library.error` 告诉上层，但不虚假推进 `syncedAt`。
- `detail(matchId)` 会单独拉取 Manifest，进行强校验后再转换为 `MatchDocumentV1`。
- 持久化失败不会影响已验证在线日程的可见性，只是保留上次 `syncedAt` 并提示磁盘问题。

当前仅有 adapter 而无真实消费者能力的范围可从该类的设计看出：它的核心用途是通过 `view()` 和 `detail()` 生成一个供界面浏览的枚举对象。真正执行业务落盘的“选择比赛”流程，由 `rivalhub-routes.ts` 中的 `/operator/rivalhub/select` 端点和上层 MatchContext controller 承担，而这里仅负责安全地把远端 Manifest 转换成受支持的文档模型。

**章节来源 **
- [rivalhub-library.ts:1-40](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L40)
- [rivalhub-library.ts:40-140](file://apps/companion/src/match-context/rivalhub-library.ts#L40-L140)
- [rivalhub-library.ts:140-243](file://apps/companion/src/match-context/rivalhub-library.ts#L140-L243)

### rivalhub-routes：Companion 暴露给浏览器的 HTTP 接口

`registerRivalHubConnectionRoutes` 为 Fastify 应用注册与 RivalHub 相关的站点同步接口。这些端点遵循三条基本安全边界：

1. 所有 `/operator/rivalhub/*` 端点都要求 `originPolicy.mode === 'loopback'`，并通过 `checkLocalWebOrigin()` 检查请求来源。
2. 涉及“选择、刷新、加载比赛、断链、授权”等具有潜在副作用的操作必须同时满足 Origin 校验、绑定上下文校验和生产模式开关。
3. 只读或状态查询接口虽然对 Origin 要求较弱，仍会检查是否已 paired、是否存在在线 binding，以及当前 Live 快照是否满足同步前置条件。

| 方法与路径 | 鉴权与前提 | 主要输入 | 主要输出 |
|---|---|---|---|
| `POST /operator/rivalhub/stats/refresh` | Loopback Origin + 已绑定赛事 | 无业务参数，bodyLimit 64 | 成功返回 `{ ok: true }`；无法获取新快照返回 502。 |
| `GET /local/v1/rivalhub-connection` | 本地连接状态 | 无 | 返回 `paired`、`view()` 结果、同步健康、阻塞原因、最后刷新时间等。 |
| `GET /local/v1/rivalhub-schedule` | 已 paired | 无 | 返回赛事日程浏览结构。 |
| `POST /operator/rivalhub/schedule/refresh` | Loopback Origin + 已 paired | 无，bodyLimit 64 | 返回强制刷新后的 `library` 结构。 |
| `GET /local/v1/rivalhub-library/:matchId` | 已 paired | path `matchId`、query `fresh` | 返回比赛完整 Manifest。 |
| `POST /operator/rivalhub/pairing/start` | Loopback Origin | 无，bodyLimit 64 | 返回 `authorizeUrl` 与 `expiresAt`。 |
| `POST /operator/rivalhub/pairing/poll` | Loopback Origin | 无，bodyLimit 64 | 返回 `status` 与 `connection`。 |
| `POST /operator/rivalhub/disconnect` | Loopback Origin | 无 | 成功后返回最新 `connection`，失败返回 409。 |
| `POST /operator/rivalhub/select` | Loopback Origin | `matchId`、`activate` | 选择或激活在线比赛，并返回选择/加载结果。 |
| `POST /operator/rivalhub/output/retry` | Loopback Origin | 可选重试指令 | 尝试恢复输出持久化。 |
| `POST /operator/rivalhub/refresh` | Loopback Origin | 无，bodyLimit 64 | 刷新并同步当前线上比赛资料。 |

路由中还维护了一套 `snapshotBlock` 判定流程，把遥测陈旧、比赛 context 过时、身份未确认、十人名单不完整、Live session 缺失等情况映射成带 `code`、`message` 和 `action` 的结构化阻塞原因。这对前端呈现“为什么不能开始同步”非常关键。

**章节来源 **
- [rivalhub-routes.ts:1-40](file://apps/companion/src/match-context/rivalhub-routes.ts#L1-L40)
- [rivalhub-routes.ts:200-320](file://apps/companion/src/match-context/rivalhub-routes.ts#L200-L320)
- [rivalhub-routes.ts:520-640](file://apps/companion/src/match-context/rivalhub-routes.ts#L520-L640)
- [rivalhub-routes.ts:640-803](file://apps/companion/src/match-context/rivalhub-routes.ts#L640-L803)

## 架构总览

下面给出连接生命周期中的关键参与者和交互关系。

```mermaid
sequenceDiagram
    participant Browser as "本地网页"
    participant Routes as "Companion 路由"
    participant Connection as "RivalHubConnection"
    participant Auth as "RivalHubAuthorization"
    participant Read as "RivalHubReadClient"
    participant Website as "RivalHub 网站 API"

    Browser->>Routes: "/operator/rivalhub/pairing/start"
    Routes->>Connection: startPairing()
    Connection->>Auth: startPairing()
    Auth->>Website: POST /api/mizar/pairing/start
    Website-->>Auth: authorizeUrl 与 expiresAt
    Auth-->>Browser: 授权链接
    Browser->>Routes: "/operator/rivalhub/pairing/poll"
    Routes->>Connection: pollPairing()
    Connection->>Auth: pollPairing()
    Auth->>Website: 轮询授权状态
    Website-->>Auth: authorized
    Auth-->>Connection: 写入 installation
    Connection->>Read: invalidate()
    Note over Connection,Website: paired 为真后，方可启用站点同步入口
```

**图表来源 **
- [rivalhub-routes.ts:660-740](file://apps/companion/src/match-context/rivalhub-routes.ts#L660-L740)
- [rivalhub-connection.ts:480-510](file://apps/companion/src/match-context/rivalhub-connection.ts#L480-L510)
- [rivalhub-authorization.ts:200-280](file://apps/companion/src/match-context/rivalhub-authorization.ts#L200-L280)

Claim 与租约维护是实时同步的核心。

```mermaid
flowchart TD
    Start(["收到 Live 快照"]) --> Validate["校验比赛、座位、LiveSessionID"]
    Validate --> Valid{"条件齐全？"}
    Valid -->|否| Fail["抛出当前比赛尚未准备好连接"]
    Valid -->|是| ReleaseCheck["若已有不同 data source 则先释放"]
    ReleaseCheck --> Claim["POST /api/mizar/claim"]
    Claim --> Ok{"远端接受？"}
    Ok -->|否| Backoff["进入重试退避"]
    Ok -->|是| Source["设置 source 并开始租约续期"]
    Source --> Renew["每 15 秒调用 renew"]
    Renew --> LeaseLost{"返回 401 或 403？"}
    LeaseLost -->|是| Lost["标记租约丢失并停止续期"]
    LeaseLost -->|否| Keep["继续维持 delivery"]
```

**图表来源 **
- [rivalhub-connection.ts:520-620](file://apps/companion/src/match-context/rivalhub-connection.ts#L520-L620)
- [rivalhub-connection.ts:620-700](file://apps/companion/src/match-context/rivalhub-connection.ts#L620-L700)

## 关键组件详解

### view() 的投影约定

`view()` 并不建立任何新网络连接。它汇总三类信息：

1. 安装信息：`paired`、`competitionId`、`displayName`、`authorizedUser`。
2. 资源信息：调度警告、停用的 matchId、source 命令挂起标志。
3. 数据源与实时通道视图：当前活跃的 device name、matchId、live delivery 状态。

因此，调用方应把 `paired` 作为是否允许进入 RivalHub 站点的入口，而不是把 `activeSourceMatchId` 当作已同步成功的保证。真正判断是否已进入 Live 通道，应结合 `liveDelivery.status`、`cursor`、`reason` 和上游 `LiveSnapshot` 的 `map.phase`。

**章节来源 **
- [rivalhub-connection.ts:450-500](file://apps/companion/src/match-context/rivalhub-connection.ts#L450-L500)

### sendReliableV2 与 sendLive

从代码可见，`rivalhub-connection.ts` 并未导出名为 `sendReliableV2` 或 `sendLive` 的方法。这两个名称属于外部调用者希望使用的抽象：可靠版本二事件由 `RivalHubEventTransport` 承载，而 Live 投递也由其内部 delivery pipeline 管理。

在当前实现中，可靠的可靠事件和 Live 事件统一由 `RivalHubEventTransport` 通过连接构造函数中注入的 `authorization.request`、`fetchImpl`、`installation`、`source`、`isCurrentInstallation`、`business` 等行为驱动：

| 抽象能力 | 实际归属 | 使用约束 |
|---|---|---|
| 可靠事件 V2 | 事件传输层内部消费 `ReliableEventV2` | 必须由已经 claim 成功或处于预期 delivery 的设备发送。 |
| Live 事件 | 事件传输层内部消费 `LiveSnapshotV1` | 需要 live session、地图 phase 为 live、观众名单完整等前置条件。 |
| `reliableExactSource(terminal)` | 连接层 | 只有在当前安装、租约未丢失且不 draining 时返回 exact source；终端接收模式下可忽略 lease 丢失，但仍需 isCurrentInstallation。 |
| `liveSendDelayMs()` | 事件传输层 | 由远端状态决定退避延迟，不应由调用方猜测。 |
| `shutdownSource(signal)` | 连接层 | 立即进入 shuttingDown 并释放当前 source。 |

由于公开 API 未直接提供 `sendReliableV2` 与 `sendLive`，上层应通过 `RivalHubEventTransport` 或更上层的 output/delivery 服务提交可靠事件，而不是自行拼装 HTTP 请求。这样可以确保权威修订、sessionID、executionKey、lease、backoff 和 business 证据一起被正确记录。

**章节来源 **
- [rivalhub-connection.ts:25-60](file://apps/companion/src/match-context/rivalhub-connection.ts#L25-L60)
- [rivalhub-connection.ts:60-110](file://apps/companion/src/match-context/rivalhub-connection.ts#L60-L110)
- [rivalhub-connection.ts:700-745](file://apps/companion/src/match-context/rivalhub-connection.ts#L700-L745)

### reliableExactSource(terminal) 返回值

该方法用于安全表达“当前进程是否可以作为这个网站的准确生产者”。返回 `undefined` 时的典型情况包括：

- 没有已连接的安装。
- 当前 source 已置为 draining。
- 在非 terminal 模式下发生租约丢失。
- 当前 source 的 baseUrl、competitionId 或 installationId 不再等于 `authorization.installation`。

返回的 `ExactSource` 只包含 baseUrl、competitionId、installationId、matchId、producerInstanceId、liveSessionId 与 authorityRevision，不包含 credential。这样可以在日志或诊断链路中使用，而不必担心凭据泄漏。

**章节来源 **
- [rivalhub-connection.ts:310-370](file://apps/companion/src/match-context/rivalhub-connection.ts#L310-L370)
- [rivalhub-connection.ts:530-560](file://apps/companion/src/match-context/rivalhub-connection.ts#L530-L560)

### shutdownSource(signal) 的行为

当上层需要退出 website lifecycle、释放绑定或重启站点时，应调用 `shutdownSource(signal)`。其行为为：

1. 置位 `shuttingDown`，阻止新的自动 claim。
2. 调用 `release(undefined, signal)`，对所有 source 执行 drain 与 release。
3. release 会进入 `SerialCommitQueue`，先置位 `draining`，再依次发送 `release` 请求。
4. 如果请求仍在网络中，`signal` 可通过 `AbortSignal.any` 提前终止释放请求。
5. 断链成功后，再调用 `authorization.forget`，清空安装、设备名、已暂停 matchId 并让 read client 失效。

**章节来源 **
- [rivalhub-connection.ts:440-470](file://apps/companion/src/match-context/rivalhub-connection.ts#L440-L470)
- [rivalhub-connection.ts:570-620](file://apps/companion/src/match-context/rivalhub-connection.ts#L570-L620)

### 只读查询如何在不建立双向传输的前提下读取数据

`rivalhub-routes.ts` 的 `/local/v1/rivalhub-schedule`、`/local/v1/rivalhub-library/:matchId`、`/local/v1/rivalhub-connection` 等 GET 接口仅依赖 `RivalHubReadClient` 与 `RivalHubLibrary`。它们不调用 claim、不分配 production lease、也不订阅 Live 通道。这是“只读”语义在运行时上的体现。

`RivalHubReadClient.stats()` 虽然有较重的远端访问路径，但它同样不授予发布权限。它只做：

- 校验目标三要素。
- 决定是否复用缓存、是否因授权失败阻断、是否按照 `Retry-After` 推迟下次重试。
- 解析 `broadcast-stats-schema`，并校验 matchId、competitionId、entrant 数量与 id 集合。
- 把成功结果存入 `statsScope`，供 `getStatsSnapshot`、`statsFetchedAt`、`getStats` 返回。

因此，“只读查询”并不意味着永远不发网络请求，而是指“不产生生产数据源、不抢占远端控制权”。

**章节来源 **
- [rivalhub-read-client.ts:120-220](file://apps/companion/src/match-context/rivalhub-read-client.ts#L120-L220)
- [rivalhub-routes.ts:700-760](file://apps/companion/src/match-context/rivalhub-routes.ts#L700-L760)

## 依赖关系分析

```mermaid
classDiagram
    class RivalHubConnection {
        +startPairing()
        +pollPairing()
        +load()
        +view()
        +syncHealth(snapshot, expected, matchId)
        +reliableExactSource(terminal)
        +claim(snapshot, contextRevision, takeover, isCurrent)
        +claimAutomatically(...)
        +resumeSync(...)
        +maintain(task)
        +release(matchId, signal)
        +disconnect()
        +shutdownSource(signal)
        +stats(target, refresh)
        +library(fresh)
        +libraryDetail(matchId, fresh)
    }

    class RivalHubAuthorization {
        +load(onLoaded)
        +rememberViewer(installation, viewer)
        +startPairing()
        +pollPairing()
        +request(operation, init)
        +readJson(response)
        +forget(onForgotten)
    }

    class RivalHubReadClient {
        +stats(target, refresh)
        +getSchedule()
        +schedule(from, to)
        +library(fresh)
        +libraryDetail(matchId, fresh)
        +matchSource(matchId, fresh)
        +statsFetchedAt(target)
        +getStatsSnapshot(target)
        +clearStats()
    }

    class RivalHubLibrary {
        +view(fresh)
        +detail(matchId, fresh)
    }

    RivalHubConnection --> RivalHubAuthorization : "委托认证、安装、会话"
    RivalHubConnection --> RivalHubReadClient : "委托只读赛事数据"
    RivalHubReadClient --> RivalHubLibrary : "按需构建赛事浏览缓存"
```

**图表来源 **
- [rivalhub-connection.ts:25-90](file://apps/companion/src/match-context/rivalhub-connection.ts#L25-L90)
- [rivalhub-authorization.ts:60-120](file://apps/companion/src/match-context/rivalhub-authorization.ts#L60-L120)
- [rivalhub-read-client.ts:40-110](file://apps/companion/src/match-context/rivalhub-read-client.ts#L40-L110)
- [rivalhub-library.ts:20-45](file://apps/companion/src/match-context/rivalhub-library.ts#L20-L45)

依赖方向自底向上为：

| 层级 | 模块 | 耦合特点 |
|---|---|---|
| 基础设施 | `rivalhub-authorization.ts` | 只依赖文件系统、JSON 解析、基础网络与专用错误。 |
| 数据读取 | `rivalhub-read-client.ts` | 依赖 schema 校验与 `RivalHubLibrary`，不感知 Live claim。 |
| 浏览层 | `rivalhub-library.ts` | 依赖 `packages/rivalhub` 的类型与校验，不修改比赛数据。 |
| 连接层 | `rivalhub-connection.ts` | 聚合授权、读取、事件传输和生产命令排队。 |
| HTTP 层 | `rivalhub-routes.ts` | 聚合 connection、controller、snapshot status、本地 Origin 策略。 |

## 性能与可靠性特征

- **串行命令队列**：`SerialCommitQueue` 保证 claim、renew、release、disconnect 不会交错执行，避免同一设备上出现两份活动数据源。
- **租续约保**：租约每 15 秒续期一次；收到远端拒绝后不再继续续期，而是标记 `leaseLost`，防止僵尸 source。
- **退避与节流**：event transport 与 stats 读取各自维护退避时间与 `Retry-After`；stats 默认至少 30 秒，除非显式 refresh。
- **ETag 与 304**：统计读取支持 `If-None-Match`，减少重复 payload。
- **短期内存保护**：`scheduleCache` 仅缓存 60 秒内的日程结果，`statsScope` 绑定到安装与 target key。
- **幂等重试边界**：`library.view()` 会在手动刷新和后台发现之间分别等待，避免竞态导致的重复错误显示。
- **诊断缓冲**：`RepeatedDiagnostic` 与 `flushDiagnostics()` 降低短暂抖动造成的日志爆炸。

**章节来源 **
- [rivalhub-connection.ts:60-110](file://apps/companion/src/match-context/rivalhub-connection.ts#L60-L110)
- [rivalhub-read-client.ts:20-40](file://apps/companion/src/match-context/rivalhub-read-client.ts#L20-L40)
- [rivalhub-read-client.ts:130-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L130-L200)
- [rivalhub-library.ts:100-160](file://apps/companion/src/match-context/rivalhub-library.ts#L100-L160)

## 真实调用流程示例

### Companion 启动到启用站点同步的流程

建议按以下步骤实现启动阶段：

1. 创建 `RivalHubConnection(path, fetchImpl, baseUrl?)`，并通过 `load()` 读取本地安装。
2. 暴露 `/local/v1/rivalhub-connection`、`/local/v1/rivalhub-schedule`、`/local/v1/rivalhub-library/:matchId`、配对与断开等路由。
3. 浏览器先调用 `/operator/rivalhub/pairing/start` 拿到授权地址。
4. 用户在浏览器完成授权后调用 `/operator/rivalhub/pairing/poll` 轮询 `status`。
5. 当 `pollPairing()` 返回已授权，上层应刷新连接视图，确认 `view().paired === true`。
6. 之后才能显示“启用 site 同步”按钮。
7. 页面加载比赛时走 `/local/v1/rivalhub-library/:matchId` 预校验，再通过 `/operator/rivalhub/select` 完成 stage 或 load。
8. 在进入现场且所有 snapshot 前置条件通过后，由 `/operator/rivalhub/refresh` 或自动 claim 流程开始数据源同步。
9. 站点生命周期结束时，调用 `shutdownSource(abortSignal)` 释放租约，避免占用远端 producer。

```mermaid
sequenceDiagram
    participant Companion as "Companion 启动"
    participant Connection as "RivalHubConnection"
    participant Routes as "HTTP 路由"
    participant Browser as "Companion 网页"
    participant Website as "RivalHub 网站"

    Companion->>Connection: load()
    Connection->>Connection: 解析本地安装配置
    Companion->>Routes: 注册 /local 与 /operator 接口
    Browser->>Routes: 调用 pairing/start
    Routes->>Connection: startPairing()
    Connection->>Website: POST /api/mizar/pairing/start
    Website-->>Connection: authorizeUrl、expiresAt
    Browser->>Routes: pairing/poll
    Routes->>Connection: pollPairing()
    Connection-->>Browser: status 变为 authorized
    Browser->>Browser: 检查 view().paired === true
    Browser->>Routes: /local/v1/rivalhub-library/:matchId
    Browser->>Routes: /operator/rivalhub/select
    Routes->>Connection: matchSource 与控制器加载
    Note over Companion,Browser: 配合 useRivalHubLive(matchId) 才开启 Live 通道
```

**图表来源 **
- [rivalhub-routes.ts:520-760](file://apps/companion/src/match-context/rivalhub-routes.ts#L520-L760)
- [rivalhub-connection.ts:480-510](file://apps/companion/src/match-context/rivalhub-connection.ts#L480-L510)

### useRivalHubLive(matchId) 应基于 view().paired 判断是否进入 Live 通道

推荐实现原则如下：

1. 如果 `view().paired !== true`，不应启用任何 rivalhub Live 分支；此时前端应显示“尚未连接网站”。
2. 如果 `view().activeSourceMatchId !== matchId`，说明当前没有活跃数据源，不应直接进入 Live 渲染。
3. 如果 `view().liveDelivery.status` 为 `idle`，应等待 event transport 的交付视图变为可用，而不是假设已经可播。
4. 如果 `consecutiveUnaccepted` 上升且 `reason` 长期不为 null，应切换到降级模式，而不是反复发起 claim。
5. `matchId` 变化时，应先 `stopSync` 或 `release` 上一场比赛，避免旧设备名继续占用。

```mermaid
stateDiagram-v2
    [*] --> 未连接
    未连接 --> 等待授权 : "paired 为 false"
    等待授权 --> 已连接 : "paired 为 true"
    已连接 --> 等待数据源 : "activeSourceMatchId 为空"
    等待数据源 --> 期望同步 : "matchId 匹配且 canClaim 通过"
    期望同步 --> 同步中 : "view().liveDelivery.cursor 非空"
    同步中 --> 同步中 : "renew 保持租约"
    同步中 --> 等待回退 : "unaccepted 累积"
    等待回退 --> 同步中 : "最近接收且 cursor 有效"
    同步中 --> 未连接 : "shutdownSource 或 disconnect"
```

**图表来源 **
- [rivalhub-connection.ts:450-500](file://apps/companion/src/match-context/rivalhub-connection.ts#L450-L500)
- [rivalhub-routes.ts:320-420](file://apps/companion/src/match-context/rivalhub-routes.ts#L320-L420)

## 常见问题排查

| 现象 | 最可能的原因 | 排查位置与建议 |
|---|---|---|
| `view().paired` 始终为 `false` | 本地安装文件不存在、内容不完整、baseUrl 被拒绝或 parse 失败 | 查看 `rivalhub-authorization.ts` 中 `load()` 的诊断阶段，确认配置文件是否存在、JSON 能否解析、`credential` 与 `installationId` 是否为字符串。 |
| “请输入 RivalHub 的 HTTPS 网站地址” | baseUrl 携带密码、用户名、hash、search，或非 HTTPS（除 localhost） | `normalizeBaseUrl()` 会拒绝不符合要求的 URL；应改为纯 origin 地址。 |
| 安装信息缺失导致无法定位 baseUrl | 本地安装文件被删除或格式损坏 | 重新执行 pairing/start 与 pairing/poll；必要时删除损坏配置文件后重来。 |
| 网络不可达或 5xx | 远端站点开不了、代理中断、DNS 失败 | `request()` 会把错误交给 `originalError`，再由路由记录 diagnostic；可观察 `syncHealth.reason` 中的 `output_unavailable` 或连接级错误。 |
| repeated 401/403 | credential 过期、被撤销、或远端 revoke 后未重新配对 | `rivalhub-authorization.ts` 中 `request()` 会把非 2xx 的情况视为失败；应触发 disconnect 或 pairing 流程重新获取凭据。 |
| 远端站点未返回预期 payload | Manifest、榜单、stats 或 lineup 不满足校验规则 | `rivalhub-library.ts` 与 `rivalhub-read-client.ts` 会在 `validateBroadcastManifest`、`broadcastStatsSchema`、十人名单校验处拒绝数据；`/operator/rivalhub/select` 会返回 field path 前缀以便定位字段。 |
| Live 长期无法接收 | 未进入正式地图、ten-player lineup 不完整、identity 未匹配或已租约丢失 | 使用 `syncHealth()` 返回的原因字段；`lineup_incomplete`、`identity_mismatch`、`outside_formal_map`、`lease_lost` 各有不同恢复动作。 |
| 刷新过于频繁被限流 | 浏览器循环刷新 schedule、manifest 或 library | `RivalHubLibrary` 会在短时间内设置 `retryNotBefore` 并返回错误提示；应改用用户触发的手动刷新。 |

**章节来源 **
- [rivalhub-authorization.ts:80-150](file://apps/companion/src/match-context/rivalhub-authorization.ts#L80-L150)
- [rivalhub-read-client.ts:120-220](file://apps/companion/src/match-context/rivalhub-read-client.ts#L120-L220)
- [rivalhub-library.ts:100-160](file://apps/companion/src/match-context/rivalhub-library.ts#L100-L160)
- [rivalhub-routes.ts:200-260](file://apps/companion/src/match-context/rivalhub-routes.ts#L200-L260)

## 安全注意事项

### credentials 不落盘明文的指导原则

当前实现确实把安装配置写入文件，并且其中的 `credential` 是服务端访问 Token。这是一个值得保留的安全审查点：

- 文件中应只存储必要的 baseUrl、installationId、competitionId、credential、displayName 和用户显示名。
- `redactionValues()` 明确列出 credential 与 polling token，说明团队已有脱敏意识。
- `normalizedBaseUrl()` 禁止在 URL 里嵌入用户信息，降低误把 credential 放到 base URL 的风险。
- `authorizedUser` 做了长度校验，防止超长字符串破坏日志或持久化结构。

改进方向可以是把文件权限收窄到仅本用户可读，并考虑由操作系统密钥环或加密容器接管存储。只要做到这一点，就能降低机器被物理访问或提权后直接窃取长生命周期的 Web 访问 Token 的风险。

**章节来源 **
- [rivalhub-authorization.ts:40-70](file://apps/companion/src/match-context/rivalhub-authorization.ts#L40-L70)
- [rivalhub-authorization.ts:100-150](file://apps/companion/src/match-context/rivalhub-authorization.ts#L100-L150)
- [rivalhub-authorization.ts:210-280](file://apps/companion/src/match-context/rivalhub-authorization.ts#L210-L280)

### CORS 与跨域边界

RivalHub HTTP 路由没有实现通用 CORS 宽放行。它采用更明确的同源策略：

- `allowed(origin)` 要求 `originPolicy.mode === 'loopback'`。
- 随后使用 `checkLocalWebOrigin()` 精确判断请求来源。
- 所有 `/operator/rivalhub/*` 端点若无合法 origin，返回 403 而不是静默失败。

这比简单 `Access-Control-Allow-Origin: *` 更安全。浏览器侧应将 RivalHub 网站视为后端服务，而不是随意开放任意网页调用。

**章节来源 **
- [rivalhub-routes.ts:25-35](file://apps/companion/src/match-context/rivalhub-routes.ts#L25-L35)
- [rivalhub-routes.ts:720-760](file://apps/companion/src/match-context/rivalhub-routes.ts#L720-L760)

### 权限最小化

API 的权限分层如下：

| 权限级别 | 适用范围 |
|---|---|
| 最低 | `/local/v1/rivalhub-connection`、`/local/v1/rivalhub-schedule`、`/local/v1/rivalhub-library/:matchId`，只返回已 paired 后可读的信息。 |
| 中等 | `/operator/rivalhub/select`、`/operator/rivalhub/schedule/refresh`、`/operator/rivalhub/stats/refresh`，需要绑定正确的赛事。 |
| 高 | `/operator/rivalhub/disconnect`、`/operator/rivalhub/pairing/*`、`/operator/rivalhub/output/retry`，会改变状态或安全隔离结果。 |
| 最高 | claim/release/renew，由 companion 内部通过 `RivalHubConnection` 发出，不直接暴露给浏览器。 |

注意：浏览器可以请求 select、refresh、schedule 等操作，但**真正的 producer 租约仍由 companion 在匹配 Live 快照后发放**。浏览器拿到 `ExactSource` 的副本只是为了传递安装元数据，不包含 `credential`。

**章节来源 **
- [rivalhub-routes.ts:35-45](file://apps/companion/src/match-context/rivalhub-routes.ts#L35-L45)
- [rivalhub-routes.ts:520-760](file://apps/companion/src/match-context/rivalhub-routes.ts#L520-L760)
- [rivalhub-connection.ts:300-370](file://apps/companion/src/match-context/rivalhub-connection.ts#L300-L370)

### 仅读取敏感数据的访问控制

`ExactSource` 被刻意设计为不包含 `credential`，这符合“只传播必要识别信息”的原则。但如果 future API 新增 `reliableExactSource` 之外的源码投影，仍需遵守同样的契约：

- 不传播 password、token、key、cookie。
- 不向日志中插入完整 base URL+credential 的组合。
- 对外部观察者只暴露 matchId、installationId、productionInstanceId 等识别字段。
- 远端返回的 `authorizedUser` 应限制长度，并由 `authorizedUser()` 归一化后再持久化。
- 诊断输出应通过 `diagnosticValue` 或 `redactionValues()` 做二次脱敏。

**章节来源 **
- [rivalhub-connection.ts:300-360](file://apps/companion/src/match-context/rivalhub-connection.ts#L300-L360)
- [rivalhub-authorization.ts:35-70](file://apps/companion/src/match-context/rivalhub-authorization.ts#L35-L70)
- [rivalhub-authorization.ts:100-150](file://apps/companion/src/match-context/rivalhub-authorization.ts#L100-L150)

## 结论

`rivalhub-connection.ts`、`rivalhub-authorization.ts`、`rivalhub-read-client.ts`、`rivalhub-library.ts` 与 `rivalhub-routes.ts` 构成了 Mizar Companion 中 RivalHub 能力的最小闭环：

- 授权模块负责安装发现、URL 规范化、凭据加载和 Bearer 认证。
- 连接模块负责 paired 视图、数据源声明、租约续期、诊断与健康评估。
- 只读客户端负责赛事统计、Manifest 与日程的缓存与安全读取，但不取得比赛控制权。
- 浏览库为界面提供容错更好的赛程枚举，把远端校验失败和磁盘持久化失败转化为可观察的错误。
- HTTP 路由在 Origin、绑定、快照前置条件三重检查下暴露有限端点，使本地网页能安全地完成配对、预览赛事、选择比赛与断开连接。

对于实现者而言，最重要的实践是：始终通过 `view().paired` 作为站点同步入口，不要绕过路由直接用前端拼接 `/api/mizar/claim`；不要在日志中记录 credential；在站点生命周期结束或比赛切换时显式释放数据源；并在遇到 401/403 时重新配对或断开，而不是无差别重试。