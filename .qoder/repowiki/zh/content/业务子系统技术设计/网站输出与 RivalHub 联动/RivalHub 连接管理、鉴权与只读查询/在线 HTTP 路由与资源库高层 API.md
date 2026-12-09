# 在线 HTTP 路由与资源库高层 API

<cite>
**本文档引用的文件**   
- [apps/companion/src/match-context/online-routes.ts](file://apps/companion/src/match-context/online-routes.ts)
- [apps/companion/src/local-web/origin-policy.ts](file://apps/companion/src/local-web/origin-policy.ts)
- [apps/companion/src/match-context/rivalhub-library.ts](file://apps/companion/src/match-context/rivalhub-library.ts)
- [apps/companion/src/match-context/rivalhub-read-client.ts](file://apps/companion/src/match-context/rivalhub-read-client.ts)
- [apps/companion/src/match-context/http-source.ts](file://apps/companion/src/match-context/http-source.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

本文档说明 Companion 向本地网页操作员暴露的在线接口，以及与 RivalHub Library 相关的高层语义。重点包括：

- `registerOnlineManifestRoutes(app, options)` 注册的两个端点。
- 请求来源鉴权、参数边界和状态码契约。
- 后台定时刷新绑定候选的流程。
- `RivalHubLibrary.view(fresh?)`、`detail(matchId, fresh?)`、`persist()` 的数据语义与磁盘保护策略。
- 该 library 的定位是浏览缓存，真正的生产级消费应通过 `@mizar/rivalhub` 与 `rivalhub-read-client` 完成。
- 常见问题与安全可观测性建议。

## 项目结构

在线刷新能力集中在 `apps/companion/src/match-context` 下的两个层次：

| 层次 | 职责 | 相关文件 |
|---|---|---|
| HTTP 适配层 | 将 Fastify 请求转换为操作对象并处理来源白名单 | `online-routes.ts`、`local-tournament-routes.ts` |
| 本地浏览缓存 | 读取并维护本机的赛事窗口与清单快照 | `rivalhub-library.ts` |
| 生产客户端 | 安装域内调度与统计缓存、授权保护 | `rivalhub-read-client.ts` |
| 来源配置与验证 | 创建 RivalHub 清单来源 | `http-source.ts` |
| 本地网页来源策略 | 判定回环与局域网 Origin 是否允许 | `origin-policy.ts` |

```mermaid
graph TB
    A["本地网页操作员"] --> B["Fastify 应用"]
    B --> C["在线路线<br/>match-context/online-routes.ts"]
    C --> D["控制器与候选队列"]
    C --> E["本地网页来源策略<br/>local-web/origin-policy.ts"]
    C --> F["在线清单来源<br/>http-source.ts"]
    G["浏览页面或调试工具"] --> H["RivalHub Library<br/>rivalhub-library.ts"]
    H --> I["磁盘持久化"]
    H --> J["@mizar/rivalhub 验证函数"]
    K["生产侧消费方"] --> L["rivalhub-read-client<br/>rivalhub-read-client.ts"]
    L --> M["@mizar/rivalhub 转换与校验"]
```

**图表来源**

- [apps/companion/src/match-context/online-routes.ts:1-87](file://apps/companion/src/match-context/online-routes.ts#L1-L87)
- [apps/companion/src/local-web/origin-policy.ts:1-133](file://apps/companion/src/local-web/origin-policy.ts#L1-L133)
- [apps/companion/src/match-context/rivalhub-library.ts:1-243](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L243)
- [apps/companion/src/match-context/rivalhub-read-client.ts:1-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L200)

**章节来源**

- [apps/companion/src/match-context/online-routes.ts:1-87](file://apps/companion/src/match-context/online-routes.ts#L1-L87)
- [apps/companion/src/local-web/origin-policy.ts:1-133](file://apps/companion/src/local-web/origin-policy.ts#L1-L133)

## 核心组件

### 在线 Manifest 路由

`registerOnlineManifestRoutes(app, options)` 在满足以下前提时附加后台轮询逻辑：

- `options.controller` 存在；
- `options.config` 存在。

当两者同时传入后，会创建一个每 60 秒执行一次的定时器：

1. 查询当前活动绑定 `controller.getActiveBinding()`。
2. 若没有活动绑定，或来源既不是 `online`，也不是由 `online` 缓存而来，则跳过本轮。
3. 使用匹配标识与在线配置构造新的在线清单来源。
4. 尝试把线上比赛加入活动阶段。失败仅记录警告，不影响进程退出。
5. 定时器调用 `unref()`，避免阻止 Node.js 退出。
6. 监听 `onClose` 钩子，在关闭应用时清除定时器。

**章节来源**

- [apps/companion/src/match-context/online-routes.ts:1-31](file://apps/companion/src/match-context/online-routes.ts#L1-L31)

#### GET /local/v1/match-context-source

响应体结构如下：

| 字段 | 类型 | 含义 |
|---|---|---|
| `configured` | `boolean` | 显式传入 `config`，或连接检测器返回真时视为已配置 |
| `activeMatchId` | `string \| null` | 当前活动绑定的匹配标识；不存在时为 `null` |
| `pending` | `object \| null` | 等待确认的线上候选；不存在时为 `null` |

`pending` 的结构：

| 字段 | 来源语义 |
|---|---|
| `revision` | 候选版本信息 |
| `competition.name` | 当前赛事名称 |
| `entryA` | 主场队伍名称 |
| `entryB` | 客场队伍名称 |

该端点在响应头中写入 `cache-control: no-store`，明确声明不缓存。

**章节来源**

- [apps/companion/src/match-context/online-routes.ts:32-62](file://apps/companion/src/match-context/online-routes.ts#L32-L62)

#### POST /operator/match-context/refresh

| 属性 | 值 |
|---|---|
| 方法 | `POST` |
| URL | `/operator/match-context/refresh` |
| 请求体大小上限 | 2048 字节 |
| 成功响应 | `{ ok: true, message: "已取得 RivalHub 比赛候选，请核对双方后确认绑定。" }` |

请求体需包含：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `matchId` | `string` | 是 | RivalHub 比赛标识 |

状态码与错误语义：

| 条件 | 状态码 | 响应 |
|---|---|---|
| 来源策略不是 `loopback`，或 Origin 未通过白名单 | 403 | `{ error: "operator_origin_forbidden" }` |
| 缺少 controller 或 config | 503 | `{ error: "online_source_unavailable", message: "RivalHub 在线比赛来源尚未配置。" }` |
| `matchId` 不是字符串 | 400 | `{ error: "invalid_match_id", message: "请输入有效的比赛标识。" }` |
| `createOnlineManifestSource` 抛错 | 400 | `{ error: "invalid_match_id", message: "比赛标识或来源配置有误。" }` |
| `stageOnlineMatch` 返回 `ok: false` | 502 | `{ error: "online_source_failed", message: "暂时无法取得该比赛，当前比赛保持不变。" }` |

鉴权流程如下：

```mermaid
flowchart TD
    Start["收到刷新请求"] --> CheckMode{"模式是否为 loopback？"}
    CheckMode -->|"否"| Forbidden["返回 403<br/>operator_origin_forbidden"]
    CheckMode -->|"是"| CheckOrigin{"Origin 是否在本地白名单？"}
    CheckOrigin -->|"否"| Forbidden
    CheckOrigin -->|"是"| CheckConfig{"是否提供 controller 和 config？"}
    CheckConfig -->|"否"| Unavailable["返回 503<br/>online_source_unavailable"]
    CheckConfig -->|"是"| ValidateMatchId{"matchId 是否为字符串？"}
    ValidateMatchId -->|"否"| Invalid["返回 400<br/>invalid_match_id"]
    ValidateMatchId -->|"是"| CreateSource["创建在线清单来源"]
    CreateSource --> SourceOk{"创建成功？"}
    SourceOk -->|"否"| LogWarning["记录 control_failure 警告"]
    LogWarning --> Return400["返回 400<br/>invalid_match_id"]
    SourceOk -->|"是"| Stage["提交到控制器激活候选"]
    Stage --> StageOk{"候选可用？"}
    StageOk -->|"是"| Success["返回 ok 与提示信息"]
    StageOk -->|"否"| Failed["返回 502<br/>online_source_failed"]
```

**图表来源**

- [apps/companion/src/match-context/online-routes.ts:32-86](file://apps/companion/src/match-context/online-routes.ts#L32-L86)

## 架构总览

在线刷新分为“外部控制路径”和“后台轮询路径”。

```mermaid
sequenceDiagram
    participant Operator as "本地网页操作员"
    participant Routes as "在线路线"
    participant Policy as "本地网页来源策略"
    participant Controller as "MatchContextController"
    participant Source as "在线清单来源"

    Operator->>Routes: "POST refresh"
    Routes->>Policy: "检查 mode 与 origin"
    Policy-->>Routes: "允许或拒绝"
    Routes->>Controller: "查询控制器与配置"
    Controller-->>Routes: "返回活动绑定与候选状态"
    Routes->>Source: "根据 matchId 创建在线清单来源"
    Source-->>Routes: "清单或配置错误"
    Routes->>Controller: "提交新候选进行阶段化"
    Controller-->>Operator: "成功、重试或错误"

    Note over Routes: "后台每 60 秒轮询活动绑定来源"
```

**图表来源**

- [apps/companion/src/match-context/online-routes.ts:1-87](file://apps/companion/src/match-context/online-routes.ts#L1-L87)
- [apps/companion/src/local-web/origin-policy.ts:96-133](file://apps/companion/src/local-web/origin-policy.ts#L96-L133)

## 详细组件分析

### RivalHub Library 高层语义

`RivalHubLibrary` 是一个面向网页浏览者和本地调试工具的只读资源库。其重要契约为：

- 它只保存和恢复已验证的赛程与清单。
- 它从不激活一场比赛。
- 它不提供制作 authority。
- 真正的生产级赛程与名单消费应当通过 `@mizar/rivalhub` 提供的 `toScheduleWindowV1`、`validateBroadcastScheduleWindow`、`validateBroadcastManifest` 及 `toMatchDocumentV1`，并在 `rivalhub-read-client` 与广播配置中引用。

```mermaid
classDiagram
    class RivalHubLibrary {
        - saved : Saved | null
        - running : Promise | null
        - loading : Promise | null
        - discovered : Promise | null
        - markDiscovered : Function | null
        - attemptedAt : number
        - retryNotBefore : number
        - error : string | null
        - manifests : Record
        + view(fresh) Promise
        + detail(matchId, fresh) Promise
        - load() Promise
        - refresh() Promise
        - persist() Promise
    }
```

**图表来源**

- [apps/companion/src/match-context/rivalhub-library.ts:1-243](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L243)

#### 加载与清理

`view()` 首次访问时会惰性加载本地持久化的 `Saved`：

- 使用 `readFile` 读取磁盘；
- 用 `validateBroadcastScheduleWindow` 验证并恢复赛事窗口；
- 只在赛事竞争标识与本库实例相同时恢复内容；
- 删除 `assignedToViewer` 等运营者身份字段；
- 删除 `viewer` 字段；
- 仅恢复已验证的 `manifests` 条目；
- 对 `checkedAt`、`updatedAt`、`syncedAt` 做时间有效性检查，无效则丢弃。

#### view() 的行为

`view(fresh = false)` 返回以下数据结构：

| 字段 | 含义 |
|---|---|
| `...schedule` | 被过滤后的赛事窗口 |
| `matches` | 已调度的条目，以及距离现在 ±14 天内的条目 |
| `library.entries` | 与 `matches` 同级的清单条目映射 |
| `library.syncedAt` | 上一版成功同步时间，不可信时可能是 `null` |
| `library.refreshing` | 当前是否正在执行刷新 |
| `library.error` | 刷新失败时的用户提示文本 |

刷新节流逻辑：

- 手动刷新或距上次尝试不足 60 秒时，仍会复用当前异步刷新过程。
- 若 `retryAfterMs` 来自上游错误并且为正数，则设置 `retryNotBefore`。
- 处于节流期内时返回错误消息 `网站请求过于频繁，请稍后再试；当前保留上次缓存。`。
- 普通网络失败时返回 `网站暂时无法连接，保留上次缓存。`。
- 如果最后仍然没有可用赛程，抛出 `赛事赛程暂时无法获取。`。

```mermaid
flowchart TD
    Entry["进入 view(fresh)"] --> Load["等待已完成载入"]
    Load --> Now["读取当前时间"]
    Now --> Cooldown{"fresh 或间隔超过 60 秒？"}
    Cooldown -->|"否"| Reuse["直接复用上次结果"]
    Cooldown -->|"是"| Retry{"未到节流时间？"}
    Retry -->|"否"| Throttle["设置错误<br/>网站请求过于频繁"]
    Retry -->|"是"| Attempt["发起刷新"]
    Attempt --> Result{"刷新成功？"}
    Result -->|"否"| ErrorPath["设置错误或节流时间"]
    Result -->|"是"| ClearError["清除错误"]
    Reuse --> Filter["筛选 ±14 天窗口"]
    ErrorPath --> Filter
    ClearError --> Filter
    Filter --> Exists{"是否存在已保存赛程？"}
    Exists -->|"否"| ThrowNotFound["抛出赛事赛程暂时无法获取"]
    Exists -->|"是"| ReturnResult["返回 schedule、matches 与 library"]
```

**图表来源**

- [apps/companion/src/match-context/rivalhub-library.ts:78-167](file://apps/companion/src/match-context/rivalhub-library.ts#L78-L167)

#### detail(matchId, fresh?) 的验证语义

`detail()` 的语义比纯缓存更严格：

1. 先调用 `view()`，保证至少有基础日程数据。
2. 若比赛不在当前赛事赛程中，抛出错误。
3. 使用 `readManifest(matchId, fresh)` 重新拉取原始清单。
4. 用 `validateBroadcastManifest` 重新验证清单。
5. 比较 `match.matchId` 与 `match.competition.competitionId`，任一不一致都抛出错误。
6. 更新内存中的清单与 `saved.entries`。
7. 通过 `persist()` 写回磁盘。

#### persist() 的磁盘保护

`persist()` 采用临时文件再重命名的原子写入策略：

- 先创建带随机后缀的临时文件；
- 以 `0o600` 权限写入内容；
- 再将临时文件重命名为最终路径；
- 写入失败时保留上一版本的 `syncedAt`，不假报同步成功。

因此，即使本次持久化失败，浏览器仍能继续显示上一次成功加载过的有效赛程和清单，并在错误消息中提示磁盘空间或权限问题。

**章节来源**

- [apps/companion/src/match-context/rivalhub-library.ts:1-243](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L243)

### 本地网页来源策略

`checkLocalWebOrigin(policy, request.headers.origin)` 支持两类模式：

| `mode` | 白名单策略 |
|---|---|
| `loopback` | 只允许 `127.0.0.1`、`localhost` 与 `[::1]` |
| `lan` | 必须显式指定完整且唯一的 HTTP 或 HTTPS Origin 列表 |

Origin 会被规范化为协议加主机名形式，禁止用户名、密码、路径、查询参数、片段和 `null`。

```mermaid
flowchart TD
    OriginHeader["请求头部 Origin"] --> IsEmpty{"为空？"}
    IsEmpty -->|"是"| RejectMissing["返回不允许<br/>reason: missing"]
    IsEmpty -->|"否"| Parse["解析为 HTTP 或 HTTPS"]
    Parse --> ValidProtocol{"协议有效？"}
    ValidProtocol -->|"否"| RejectInvalid["返回不允许<br/>reason: invalid"]
    ValidProtocol -->|"是"| Mode{"策略模式"}
    Mode -->|"lan"| AllowList{"在允许列表中？"}
    AllowList -->|"否"| RejectNotAllowed["返回不允许<br/>reason: not-allowed"]
    AllowList -->|"是"| Accept["返回允许"]
    Mode -->|"loopback"| LoopbackHost{"是否回环主机？"}
    LoopbackHost -->|"否"| RejectNotAllowed
    LoopbackHost -->|"是"| Accept
```

**图表来源**

- [apps/companion/src/local-web/origin-policy.ts:104-133](file://apps/companion/src/local-web/origin-policy.ts#L104-L133)

**章节来源**

- [apps/companion/src/local-web/origin-policy.ts:1-133](file://apps/companion/src/local-web/origin-policy.ts#L1-L133)

### 与生产消费方的分工

`RivalHubLibrary` 是浏览缓存层，不应被视为真实消费者。它不能替换以下生产级能力：

| 场景 | 推荐实现位置 |
|---|---|
| 获取调度窗口 | `@mizar/rivalhub` 的 `toScheduleWindowV1` |
| 校验调度窗口 | `validateBroadcastScheduleWindow` |
| 校验清单 | `validateBroadcastManifest` |
| 转换为匹配文档 | `toMatchDocumentV1` |
| 安装范围内的读取与刷新控制 | `rivalhub-read-client.ts` |
| 广播配置中的真实消费契约 | `broadcast-config` 模块及其测试用例 |

`rivalhub-read-client.ts` 还实现了安装作用域下的调度缓存、统计目标约束、重复诊断与超时控制，与仅用于本机的 `RivalHubLibrary` 形成清晰边界。

**章节来源**

- [apps/companion/src/match-context/rivalhub-read-client.ts:1-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L200)

## 依赖关系分析

```mermaid
graph LR
    OnlineRoutes["在线路线<br/>online-routes.ts"] --> Policy["本地网页来源策略<br/>origin-policy.ts"]
    OnlineRoutes --> HttpSource["在线清单来源<br/>http-source.ts"]
    OnlineRoutes --> Controller["控制器接口"]
    Library["RivalHub Library<br/>rivalhub-library.ts"] --> ReadClient["rivalhub-read-client.ts"]
    Library --> Hub["@mizar/rivalhub"]
    ReadClient --> Hub
```

**图表来源**

- [apps/companion/src/match-context/online-routes.ts:1-87](file://apps/companion/src/match-context/online-routes.ts#L1-L87)
- [apps/companion/src/match-context/rivalhub-library.ts:1-243](file://apps/companion/src/match-context/rivalhub-library.ts#L1-L243)
- [apps/companion/src/match-context/rivalhub-read-client.ts:1-200](file://apps/companion/src/match-context/rivalhub-read-client.ts#L1-L200)

关键依赖关系说明：

1. 在线路线依赖来源策略，不直接打开任意 Origin。
2. 后台定时刷新依赖控制器活动绑定与在线清单来源。
3. 资源库依赖 `@mizar/rivalhub` 对调度窗口和清单做权威校验。
4. 资源库是浏览缓存层，与 `rivalhub-read-client` 的生产消费职责分离。
5. 任何失败都应尽量回到已验证缓存，而不是向前台传播虚假成功状态。

## 性能考量

- 在线刷新请求最多允许 2048 字节请求体，可有效防止大请求占用处理器。
- 后台轮询间隔为 60 秒，并使用 `unref()` 避免阻塞进程退出。
- `RivalHubLibrary.view()` 默认具有 60 秒冷却期，并合并多次手动刷新进入同一个异步刷新过程。
- 刷新失败时会依据 `retryAfterMs` 设置节流时间，降低远程压力。
- `persist()` 使用临时文件再加命名，减少并发写入造成的半持久化文件损坏。
- `view()` 按 ±14 天窗口裁剪出场次数组，避免无界历史条目拖慢展示。

## 故障排查指南

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| `error: "operator_origin_forbidden"` | 服务器不是 `loopback` 模式，或 Origin 不在白名单内 | 检查 `LOCAL_WEB_ALLOWED_ORIGINS`、绑定主机和网络代理 |
| `error: "online_source_unavailable"` | 控制器或在线配置未注入 | 检查 Companion 装配流程与在线比赛来源配置 |
| `error: "invalid_match_id"` | `matchId` 不是字符串、格式异常或远端返回无效来源 | 确认调用方传入完整且可用的 RivalHub 匹配标识 |
| `error: "online_source_failed"` | `stageOnlineMatch` 返回 `ok: false` | 等待远端稳定后再刷新，避免立即重试 |
| `网站请求过于频繁` | 刷新频率高于远端或上游重试窗口 | 遵循错误中的节流策略，稍后重试 |
| `网站暂时无法连接，保留上次缓存。` | 网络或远端服务暂时不可用 | 保持现有缓存，待恢复后再次刷新 |
| `赛事不匹配。` | 拉取的调度窗口竞争标识与库实例不同 | 检查多赛事环境是否混用了同一资源库实例 |
| `比赛资料不匹配。` | 清单中的 `matchId` 或 `competitionId` 不一致 | 确保调用正确的 `readManifest` 并校验 fresh 选项 |
| `赛事赛程暂时无法获取。` | 初始化与刷新均无法生成可用日程 | 检查网络连接、赛事 ID、站点可用性 |
| 离线时返回列表为空 | 没有可用缓存，且无法联系远端 | 在网络恢复后重新执行 `view(true)` 刷新 |
| 写缓存失败但仍显示上次内容 | 磁盘权限不足或存储空间不足 | 清理磁盘空间并修复写入权限 |

### 安全建议

1. **刷新接口只接受 loopback Origin。**  
   不要放宽 Origin 白名单来兼容非本地业务页面。应改用 `@mizar/rivalhub` 的真实消费通道。

2. **不要把用户可见字段当作认证依据。**  
   `matchId`、`competitionId`、`entrants` 属于数据层字段，不应替代来源 IP、Origin 或服务内部身份验证。

3. **失败日志应包含诊断值但不泄露敏感数据。**  
   建议统一使用：
   - `app.log.warn({ stage: "control_failure", error: diagnosticValue(error) })`
   - 对 operator refresh 失败同样记录 `control_failure`，但避免输出凭证、完整请求头和私有令牌。

4. **刷新失败不得提升 `syncedAt`。**  
   持久化失败时必须回滚到上一版 `syncedAt`，以免前端误认为本机缓存已是最新。

5. **对外部错误保持降级。**  
   `RivalHubLibrary` 应在远端不可用时尽量返回上一次的已验证数据，而不是让上层误以为已经拿到生产级权威数据。

**章节来源**

- [apps/companion/src/match-context/online-routes.ts:32-86](file://apps/companion/src/match-context/online-routes.ts#L32-L86)
- [apps/companion/src/match-context/rivalhub-library.ts:78-243](file://apps/companion/src/match-context/rivalhub-library.ts#L78-L243)
- [apps/companion/src/local-web/origin-policy.ts:96-133](file://apps/companion/src/local-web/origin-policy.ts#L96-L133)

## 结论

`registerOnlineManifestRoutes` 提供的是本地操作员触发的 RivalHub 候选绑定入口，而不是完整的生产发布管道。它的输入受到来源模式和 Origin 白名单约束，其响应状态码覆盖了缺省配置、参数错误、来源不可用和生产阶段失败等边界。

`RivalHubLibrary` 是浏览级缓存层，负责加载本地持久化的赛事窗口与清单、清理运营身份字段、仅恢复已验证数据，并通过 14 天窗口和时间节流控制网络负载。它不激活比赛，也不提供制作权限；真实生产消费应通过 `@mizar/rivalhub` 中的转换与校验函数，结合 `rivalhub-read-client` 在广播配置中使用。

运维部署时应优先保障 loopback 来源限制、可观测的 `control_failure` 日志和安全的磁盘持久化策略，使线上错误不会伪装成本机缓存的成功状态。