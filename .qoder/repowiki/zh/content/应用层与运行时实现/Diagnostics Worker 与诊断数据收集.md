# Diagnostics Worker 与诊断数据收集

<cite>
**本文引用的文件**   
- [apps/diagnostics-worker/src/index.ts](file://apps/diagnostics-worker/src/index.ts)
- [apps/diagnostics-worker/wrangler.jsonc](file://apps/diagnostics-worker/wrangler.jsonc)
- [scripts/diagnostics/ingress.caddy](file://scripts/diagnostics/ingress.caddy)
- [tests/diagnostics/feedback.test.ts](file://tests/diagnostics/feedback.test.ts)
- [packages/rivalhub/src/diagnostics.ts](file://packages/rivalhub/src/diagnostics.ts)
- [packages/core/src/telemetry/index.ts](file://packages/core/src/telemetry/index.ts)
- [packages/core/src/telemetry/observation.ts](file://packages/core/src/telemetry/observation.ts)
- [packages/core/src/telemetry/round.ts](file://packages/core/src/telemetry/round.ts)
- [packages/core/src/telemetry/player.ts](file://packages/core/src/telemetry/player.ts)
- [docs/reference/diagnostics-delivery.md](file://docs/reference/diagnostics-delivery.md)
- [docs/development/diagnostics-cloud-deployment.md](file://docs/development/diagnostics-cloud-deployment.md)
- [apps/companion/src/support/session-journal.ts](file://apps/companion/src/support/session-journal.ts)
- [apps/companion/src/support/support-bundle.ts](file://apps/companion/src/support/support-bundle.ts)
</cite>

## 目录

1. [概述](#概述)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件分析](#关键组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能特征与容量规划](#性能特征与容量规划)
8. [部署审查清单](#部署审查清单)
9. [开发者测试方法](#开发者测试方法)
10. [权限、隐私与合规](#权限隐私与合规)
11. [排错指南](#排错指南)
12. [结论](#结论)

## 概述

本项目包含一个面向故障排查的私有诊断反馈链路：客户端先构造并脱敏诊断载荷，再将其以 `multipart/form-data` 形式提交给 Cloudflare Worker。Worker 校验表单、生成报告编号、将元信息写入 R2，并在可选时上传 ZIP 附件。同时记录 Telegram 摘要通知。另有 Caddy 作为国内反向代理，把 `/v1/diagnostics/*` 和 `/health` 请求安全转发到源站。

诊断体系按用途可分为三类数据：

| 数据类别 | 主要来源 | 典型字段 | 保留策略 | 访问边界 |
|---|---|---|---:|---|
| 业务日志 | Companion、Desktop、OBS、HUD 恢复等 | `schema`、`kind`/`stage`、时间戳、会话标识、上下文标识、脱敏证据 | 本地按需轮转；导出文件纳入压缩预算 | 用户持有；上报时经脱敏 |
| Session Journal | `SessionJournal` | `sessionId`、`hostStartupSessionId`、`producerKind`、`sequence`、`evidence`、`journalRetention` | 单进程最多 10 个分段、每段约 5 MiB、待写缓冲约 2 MiB；超出部分丢弃 | 受 `0o600` 权限保护 |
| Telemetry | GSI / CSTV 观察通道 | 地图、回合、玩家、炸弹、手雷、阶段倒计时、采集覆盖情况与接收上下文 | 由 telemetry 消费者决定；诊断包仅摘录覆盖状态及近期失败诊断 | 不等同于反馈内容 |

反馈接口只接受业务描述、联系方式、平台信息和可选的脱敏诊断附件；Telemetry 观察结果本身不是 `/v1/diagnostics/feedback` 的直接必填字段。

## 项目结构

```mermaid
graph TB
    Client["Companion 与桌面端"] --> Bundle["支持打包<br/>support-bundle"]
    Bundle --> Journal["Session Journal<br/>session-journal"]
    Bundle --> Zip["ZIP 压缩包<br/>最大 10 MiB"]
    Client --> Ingress["Caddy 反向代理"]
    Ingress --> Worker["Cloudflare Worker"]
    Worker --> R2["R2 桶 mizar-telemetry"]
    Worker --> Telegram["Telegram 告警入口"]
```

**图示来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)
- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)

### 代码组织

| 文件 | 职责 |
|---|---|
| [apps/diagnostics-worker/src/index.ts](file://apps/diagnostics-worker/src/index.ts) | Worker 入口，处理健康检查、私有关联反馈、限流、校验、R2 写入与 Telegram 通知 |
| [apps/diagnostics-worker/wrangler.jsonc](file://apps/diagnostics-worker/wrangler.jsonc) | Cloudflare 应用名、R2 绑定、限流命名空间、默认 `ACCEPTING` |
| [scripts/diagnostics/ingress.caddy](file://scripts/diagnostics/ingress.caddy) | 域名证书、请求体上限、反向代理路径、真实客户端 IP 透传 |
| [apps/companion/src/support/session-journal.ts](file://apps/companion/src/support/session-journal.ts) | 本机 Session Journal 生命周期、分段、丢弃、权限与清理 |
| [apps/companion/src/support/support-bundle.ts](file://apps/companion/src/support/support-bundle.ts) | 最近三天日志、OBS 快照、观察者报告、存储摘要与导出 |
| [tests/diagnostics/feedback.test.ts](file://tests/diagnostics/feedback.test.ts) | 公开响应码、限流键选择、Payload 大小与报告编号格式的契约测试 |
| [docs/reference/diagnostics-delivery.md](file://docs/reference/diagnostics-delivery.md) | 反馈约束、R2 前缀与 14 天保留策略说明 |
| [docs/development/diagnostics-cloud-deployment.md](file://docs/development/diagnostics-cloud-deployment.md) | Wrangler Secret、域名、限流与健康检查部署要求 |

**章节来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [apps/diagnostics-worker/wrangler.jsonc:1-31](file://apps/diagnostics-worker/wrangler.jsonc#L1-L31)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)

## 核心组件

### 诊断 Worker 入口

Worker 使用自定义环境变量类型限定能力范围：

| 变量或对象 | 作用 |
|---|---|
| `DIAGNOSTICS_BUCKET` | 私有 R2 桶绑定，用于存放 `feedback/YYYY-MM-DD/<reportId>/` 元信息与附件 |
| `FEEDBACK_LIMITER` | 可选的 Cloudflare 原生限流 |
| `ACCEPTING` | 字符串标志；不等于 `'0'` 时允许反馈 |
| `TELEGRAM_BOT_TOKEN` | 可选 Bot Token |
| `TELEGRAM_CHAT_ID` | 可选聊天 ID |
| `FEEDBACK_VIEW_BASE_URL` | 可选受保护记录查看入口 |

运行时固定限制为：

- 整个 multipart 请求不超过 11 MiB。
- ZIP 附件不超过 10 MiB。
- 描述最多 2,000 字符，联系方式最多 200 字符。
- `appVersion` 和 `os` 各自不超过 64 字符。
- 报告编号长度固定。
- 请求被截断时直接中止流读取，避免堆内堆积。

限流键遵循可信代理信任表：

```mermaid
flowchart TD
    Request["客户端请求"] -> GetIp["读取连接 IP 与 X-Mizar-Client-IP"]
    GetIp -> Trusted{"cf-connecting-ip 是否在可信代理集合？"}
    Trusted -->|是且存在 X-Mizar-Client-IP| UseForward["使用 X-Mizar-Client-IP 作为限流键"]
    Trusted -->|否| UseConnect["使用 cf-connecting-ip"]
    UseConnect -> Unknown{"连接 IP 为空？"}
    Unknown -->|是| Fallback["使用 unknown 作为限流键"]
    Unknown -->|否| ConnectKey["使用实际连接 IP"]
    UseForward -> Limit["进入 FEEDBACK_LIMITER"]
    ConnectKey -> Limit
    Fallback -> Limit
```

**图示来源**

- [apps/diagnostics-worker/src/index.ts:1-100](file://apps/diagnostics-worker/src/index.ts#L1-L100)

### 表单解析与校验

服务端不会把 JSON body 当作诊断报文；只有 `POST /v1/diagnostics/feedback` 的 multipart 表单才会被处理。

```mermaid
flowchart TD
    Start(["收到 HTTP 请求"]) -> Health{"GET /health？"}
    Health -->|是| HealthResp["返回是否接受诊断"]
    Health -->|否| Method{"POST /v1/diagnostics/feedback？"}
    Method -->|否| NotFound["返回 not_found"]
    Method -->|是| Paused{"ACCEPTING 等于 0？"}
    Paused -->|是| Pause["返回 feedback_paused"]
    Paused -->|否| Limiter["查询 FEEDBACK_LIMITER"]
    Limiter --> RateOk{"是否通过限流？"}
    RateOk -->|否| Throttle["返回 rate_limited"]
    RateOk -->|是| Length{"content-length 是否超限？"}
    Length -->|是| TooLarge["返回 payload_too_large"]
    Length -->|否| ReadBody["流式读取并限制 11 MiB"]
    ReadBody --> ParseForm["解析 multipart"]
    ParseForm --> MetaValid{"metadata 合法？"}
    MetaValid -->|否| InvalidForm["返回 invalid_form 或 invalid_feedback"]
    MetaValid --> Validate["校验描述、联系方式、版本、平台、hasBundle"]
    Validate --> Valid{"是否全部有效？"}
    Valid -->|否| InvalidFeedback["返回 invalid_feedback"]
    Valid --> SizeCheck{"ZIP 是否超过 10 MiB？"}
    SizeCheck -->|是| TooLarge
    SizeCheck -->|否| Reserve["尝试保留 report.json"]
    Reserve --> Success{"是否成功保留？"}
    Success -->|否| Unavailable["返回 feedback_unavailable"]
    Success --> UploadBundle{"是否存在附件？"}
    UploadBundle -->|是| PutBundle["上传 diagnostics.zip"]
    UploadBundle -->|否| Notify["异步通知"]
    PutBundle --> Notify
    Notify --> Reply["返回 201 与 reportId"]
```

**图示来源**

- [apps/diagnostics-worker/src/index.ts:100-207](file://apps/diagnostics-worker/src/index.ts#L100-L207)

### 重试与幂等边界

保存报告元信息的操作使用 `onlyIf.etagDoesNotMatch` 做条件写入。Worker 最多重试 5 次生成新的 `MZ-` 报告编号；如果所有尝试都因 ETag 冲突失败，则返回 503，不再继续上传附件。这意味着：

- 单次 Worker 调用不会重复持久化同一份 `report.json`。
- 5 次失败后调用方无法得知该次提交是否最终落盘，必须视为未成功。
- 附件上传抛异常会删除已创建的 `report.json`，因此“附件写入失败”不应被视为“报告永久可用”。
- 当前实现没有基于客户端 token 的去重幂等策略；跨重试的请求可能分别产生不同 `reportId`。

### Caddy 反向代理职责

Caddy 配置只暴露两类路径：

1. `/v1/diagnostics/*`：转发到 `https://diagnostics-origin.starfie1d.top`，设置 `Host`，并携带 `X-Mizar-Client-IP`。
2. `/health`：同样转发到源站。

其他路径一律返回 404。上游超时设置为：

| 参数 | 值 | 影响 |
|---|---:|---|
| `request_body.max_size` | 11 MB | 拒绝超过限制的 multipart 请求 |
| `header_up Host` | `diagnostics-origin.starfie1d.top` | 防止 Worker 误用域名头 |
| `dial_timeout` | 5s | 控制新建上游连接耗时 |
| `response_header_timeout` | 25s | 避免 Worker 长期阻塞响应头 |

**章节来源**

- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)

## 架构总览

```mermaid
sequenceDiagram
    participant Client as "Companion 或桌面端"
    participant Bundle as "support-bundle"
    participant Ingress as "Caddy 入口"
    participant Worker as "Diagnostics Worker"
    participant R2 as "mizar-telemetry R2 桶"
    participant Telegram as "Telegram API"

    Client->>Bundle: 收集最近日志与运行状态
    Bundle->>Client: 产出 ZIP 附件与元数据
    Client->>Ingress: POST multipart/form-data
    Ingress->>Worker: GET cf-connecting-ip / X-Mizar-Client-IP
    Worker->>Worker: 校验路径、Accepting、限流、Content-Length
    Worker->>Worker: 解析 metadata、ZIP bundle
    Worker->>R2: put feedback 元信息
    Worker->>R2: 可选上传 diagnostics.zip
    Worker->>Telegram: 发送摘要通知
    Worker-->>Ingress: 201 + reportId
    Ingress-->>Client: 201 + reportId
```

**图示来源**

- [apps/diagnostics-worker/src/index.ts:100-207](file://apps/diagnostics-worker/src/index.ts#L100-L207)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)
- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)

## 关键组件分析

### 诊断 Worker 的数据边界

| 边界 | 规则 |
|---|---|
| 请求大小 | 流式读取，超过 11 MiB 立即取消读取并返回 413 |
| 附件大小 | ZIP 单独限制 10 MiB |
| 描述长度 | 最多 2,000 字符，空字符串且无附件即拒绝 |
| 联系方式 | 最多 200 字符 |
| 平台和版本 | 各最多 64 字符 |
| `hasBundle` 一致性 | 与是否存在 `bundle` 字段保持一致 |
| 健康接口 | 非 `/health` GET 统一返回 404 |
| 停止模式 | `ACCEPTING=0` 返回 503 |
| 限流 | 返回 429 时不要假定已落盘 |

#### Worker 环境变量

| 名称 | 类型 | 默认值 | 必需 | 说明 |
|---|---|---:|---:|---|
| `DIAGNOSTICS_BUCKET` | R2 bucket 绑定 | — | 是 | 指向私有 `mizar-telemetry` 桶 |
| `FEEDBACK_LIMITER` | RateLimit | — | 推荐 | 通过 wrangler.jsonc 的 `ratelimits` 启用 |
| `ACCEPTING` | 字符串变量 | `1` | 推荐 | 设为 `0` 可暂停接收反馈 |
| `TELEGRAM_BOT_TOKEN` | Secret | — | 可选 | 仅用于发送不带描述的摘要 |
| `TELEGRAM_CHAT_ID` | Secret | — | 可选 | 仅用于发送不带描述的摘要 |
| `FEEDBACK_VIEW_BASE_URL` | 字符串 | — | 可选 | 附加查看按钮前需去掉结尾斜杠 |

#### 响应码

| 场景 | 状态码 | 错误字段 |
|---|---:|---|
| 路径或方法不对 | 404 | `not_found` |
| 反馈服务已暂停 | 503 | `feedback_paused` |
| 限流命中 | 429 | `rate_limited` |
| `content-length` 超限 | 413 | `payload_too_large` |
| 读取超过 11 MiB | 413 | `payload_too_large` |
| multipart 无法解析 | 400 | `invalid_form` |
| metadata 缺失、非法或字段越界 | 400 | `invalid_feedback` |
| ZIP 超过 10 MiB | 413 | `payload_too_large` |
| 报告保留重试耗尽 | 503 | `feedback_unavailable` |
| 成功 | 201 | `{ ok: true, reportId }` |

**章节来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [tests/diagnostics/feedback.test.ts:1-189](file://tests/diagnostics/feedback.test.ts#L1-L189)

### Wrangler 部署配置

`wrangler.jsonc` 声明：

- Worker 名为 `mizar-diagnostics`。
- 主要入口为 `src/index.ts`。
- 兼容日期为 2026-07-30。
- 关闭 `workers_dev` 和 `preview_urls`。
- 观察性默认为关闭。
- 将 `DIAGNOSTICS_BUCKET` 绑定至私有 `mizar-telemetry` 桶。
- 定义 `FEEDBACK_LIMITER`，命名空间为 `1001`，周期 60 秒内最多 10 次。
- 初始 `ACCEPTING` 为 `1`。

开发验证时应避免使用 `workers_dev` 直接测试限流与可信代理逻辑；真实行为需要 Caddy 传入可信 `cf-connecting-ip` 以及对应 `X-Mizar-Client-IP`。

| 配置项 | 当前值 | 运维建议 |
|---|---|---|
| `account_id` | 生产账号 | 与 CI 使用的 `DIAGNOSTICS_CLOUDFLARE_API_TOKEN` 保持隔离或最小权限 |
| `ratelimits.namespace_id` | `1001` | 变更命名空间需同步限流统计视图与告警 |
| `limit` | `10` | 高并发反馈活动时可临时放宽，但应先评估伪造 IP 成本 |
| `period` | `60 秒` | 更适合人工上报节奏 |
| `vars.ACCEPTING` | `1` | 发布前应确认实际 Worker 变量仍为 `1` |
| `r2_buckets.bucket_name` | `mizar-telemetry` | 只能写入 `feedback` 前缀对象 |

**章节来源**

- [apps/diagnostics-worker/wrangler.jsonc:1-31](file://apps/diagnostics-worker/wrangler.jsonc#L1-L31)

### Companion 日志与 Session Journal

`SessionJournal` 是本机诊断链路的轻量落盘层：

| 属性或方法 | 含义 |
|---|---|
| `sessionId` | 每次构造 Journal 生成 UUID |
| `hostStartupSessionId` | 来自 Host 启动会话的上级标识 |
| `record(stage, evidence)` | 异步入队，失败不中断调用者 |
| `recordCommitted(stage, evidence)` | 返回承诺，供上层判断提交结果 |
| `recordDocumentCommitted(value)` | 写入文档级诊断事件并返回 `eventId` |
| `initialize()` | 创建目录、清理保留占位文件、执行旧分段清理 |
| `prune(keep)` | 按修改时间排序，仅保留最新的 N 个分段 |

运行时容量策略：

| 条目 | 限制 |
|---|---:|
| 单个分段 | 5 MiB |
| 分段数量 | 10 |
| 待写缓冲 | 2 MiB |
| 文件权限 | `0o600` |
| 超大行 | 超过分段或待写配额直接计入 `dropped` |

Journal 输出采用 NDJSON，每个条目至少包含 schema、会话号、序列号、阶段、时间戳、生产者信息与脱敏后的 `evidence`。写入失败次数会被序列化进 `journalRetention.writeFailures`；`dropped` 表示内存配额拒绝；`rotatedSegments` 反映历史分段数。

#### 轮转与磁盘压力

```mermaid
flowchart TD
    Record["record 或 recordDocumentCommitted"] -> Enqueue["计算序列号与时间戳"]
    Enqueue -> Budget{"大小是否超过 pending 或 segment？"}
    Budget -->|是| Drop["dropped 加一"]
    Budget -->|否| Writer["加入写入队列"]
    Writer -> Segment{"新段是否需要旋转？"}
    Segment -->|是| Rotate["旋转旧分段"]
    Segment -->|否| Append["追加现有分段"]
    Rotate -> Write["以 0o600 写入"]
    Append -> Write
    Write -> Update["更新 size、committedSequence、listener"]
    Update -> Prune["定期 prune 旧文件"]
```

**图示来源**

- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)

#### 清理边界

`initialize` 会递归创建日志目录，并主动删除以下类型的内容：

| 目标 | 处理方式 |
|---|---|
| `retention-*.json` | 删除 |
| `session-retention.json` | 删除 |
| `incident-pins.json` | 删除 |
| `host-pins` | 删除 |
| `diagnostic-outbox` | 递归删除 |
| `performance-pending` | 递归删除 |
| `session-*.ndjson` | 仅保留最近 `SESSION_LIMITS.segments` 个 |

任何单项删除失败都会记录到 `writeError`，而不会阻止剩余清理。

**章节来源**

- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)

### 支持打包与下载流程

`createSupportBundle` 串行执行打包任务，避免重复构建。支持选项包括日志目录、快照回调、刷新回调、本地模式、最大 ZIP 字节、应用版本与 Journal 健康函数。

打包过程负责：

1. 扫描符合条件的日志文件。
2. 过滤最近三天的候选日志。
3. 从尾部读取日志，保留最新完整行。
4. 对日志文本进行脱敏和覆盖时间范围抽取。
5. 收集 OBS 原生日志、观察者报告和 HUD/Journal 健康信息。
6. 按 10 MiB 预算裁剪内容。
7. 写入 `support-export` 下的唯一导出版本。
8. 返回 `exportId` 与本地文件路径。

日志脱敏时对每条 JSON 行抽取稳定字段，丢弃远早于截止时间的记录，并对未知非 JSON 行转为字符串。无法解析的时间戳不会使整体覆盖范围失效，而是跳过该行时间统计。

```mermaid
flowchart TD
    Start(["开始打包"]) -> Scan["扫描日志目录"]
    Scan -> Filter["筛选最近三天日志"]
    Filter -> Snapshot["从文件尾部读取并裁剪换行边界"]
    Snapshot -> Redact["脱敏并抽取 coverage 与 journalRetention"]
    Redact -> Budget{"是否仍超过最大 ZIP 预算？"}
    Budget -->|是| Truncate["标记 truncated 并跳过后续文件"]
    Budget -->|否| CollectOBS["采集 OBS 原始诊断"]
    CollectOBS -> CollectObserver["采集观察者报告"]
    CollectObserver -> Stats["计算 files、bytes、readFailures、skipped"]
    Stats -> Compress["zip level 3 压缩"]
    Compress --> Ok{"是否小于 maxZipBytes？"}
    Ok -->|是| Export["保存 support-export 下唯一文件"]
    Ok -->|否| Partial["返回 truncated 与 partial 状态"]
```

**图示来源**

- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)

**章节来源**

- [docs/reference/diagnostics-delivery.md:1-11](file://docs/reference/diagnostics-delivery.md#L1-L11)
- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)

### 三类数据的字段约定

#### 业务日志与诊断事件

业务日志通常包含：

| 字段 | 含义 |
|---|---|
| `schema` | 诊断事件格式版本号 |
| `sessionId` | 本次 Journal 会话 |
| `hostStartupSessionId` | Host 启动会话标识 |
| `producerKind` | 如 `companion` |
| `producerRunId` | 运行期进程身份 |
| `sequence` | 本进程单调递增编号 |
| `kind` / `stage` | 事件名称与执行阶段 |
| `time` | 产生时间 |
| `observedAt` | 观察到时间 |
| `recordedAt` | 记录时间 |
| `evidence` | 脱敏后的现场数据 |
| `document.evidence` | 文档型诊断事件的证据 |
| `journalRetention` | 轮转、写入失败与丢弃计数 |

其中 `kind`、`path`、`message`、`severity` 等字段在合约诊断模型中也有明确分类，便于区分结构性问题与语义性问题。

#### Session Journal

Session Journal 是一个带内存配额、分段旋转与本地落盘的诊断队列。其关键保障包括：

- 写入错误累计到 `failures`。
- 超出待写配额时丢弃并累加 `dropped`。
- 每段开头附加首次记录的 `journalRetention`。
- 清理时以 `mtime` 比较，最多保留 10 段。
- 文件权限强制为 `0o600`。

#### Telemetry

Telemetry 描述的是 CS2 观赛观察面，而不是用户上报表单。核心类型包括：

| 类型 | 说明 |
|---|---|
| `ObservedTelemetry` | 地图、回合、倒计时、玩家、炸弹、手雷的观察子集 |
| `TelemetryCoverage` | 各数据源的 `present`、`absent`、`degraded` |
| `TelemetryObservation` | 接收上下文、来源与覆盖率 |
| `ObservedRound` | 冻结期、比赛、结束阶段及炸弹状态 |
| `ObservedPlayerState` | 血量、护甲、弹药、击杀等逐帧状态 |
| `ObservedWeapon` | 武器 ID、名称、外观与弹药 |

这些字段应由 telemetry 通道消费；诊断反馈表单只需要 `appVersion`、`os`、`description`、`contact` 与可选附件。

**章节来源**

- [packages/rivalhub/src/diagnostics.ts:1-76](file://packages/rivalhub/src/diagnostics.ts#L1-L76)
- [packages/core/src/telemetry/index.ts:1-27](file://packages/core/src/telemetry/index.ts#L1-L27)
- [packages/core/src/telemetry/observation.ts:1-40](file://packages/core/src/telemetry/observation.ts#L1-L40)
- [packages/core/src/telemetry/round.ts:1-13](file://packages/core/src/telemetry/round.ts#L1-L13)
- [packages/core/src/telemetry/player.ts:1-57](file://packages/core/src/telemetry/player.ts#L1-L57)

## 依赖关系分析

```mermaid
graph LR
    Index["Worker index.ts"] -> Env["wrangler.jsonc"]
    Index -> Bucket["DIAGNOSTICS_BUCKET R2"]
    Index -> Limiter["FEEDBACK_LIMITER"]
    Index -> Telegram["Telegram API"]
    Ingress["Caddy ingress.caddy"] -> Index
    Bundle["support-bundle.ts"] -> Journal["session-journal.ts"]
    Journal -> Disk["本机日志目录 0o600"]
    Bundle -> Export["support-export"]
```

**图示来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [apps/diagnostics-worker/wrangler.jsonc:1-31](file://apps/diagnostics-worker/wrangler.jsonc#L1-L31)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)
- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)

### 耦合点

1. **Caddy 与 Worker 的信任边界**  
   仅当 `cf-connecting-ip` 属于白名单时，才接受 `x-mizar-client-ip`。若 Caddy 不在白名单或头部被清洗，限流键退化为上游代理地址或 `unknown`。

2. **请求大小三层防线**  
   Caddy 在 HTTP 层拒绝 11 MB 以上请求体；Worker 内部再次流式截断；ZIP 附件单独限制 10 MB。

3. **R2 与生命周期策略**  
   Worker 只负责写入；`feedback/` 前缀的 14 天清理必须在 R2 桶的生命周期配置中完成。

4. **通知降级**  
   缺少 Telegram Secret 或网络不可用时，通知失败不应阻断 201 响应；测试中也验证了离线捕获通知 Promise。

5. **日志体积预算**  
   本机日志与观测数据由 `support-bundle` 控制最大 ZIP；Worker 上传上限与之配合，但客户端仍需保证 ZIP 不超过 10 MiB。

**章节来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)
- [docs/development/diagnostics-cloud-deployment.md:1-20](file://docs/development/diagnostics-cloud-deployment.md#L1-L20)

## 性能特征与容量规划

### Worker 侧

- 大 Body 使用 reader 流式读取，达到 11 MiB 后取消读取。
- FormData 通过 `Response` 中转构造，避免额外拷贝完整 body。
- 报告编号生成使用随机 6 字节基数和 Base36 风格字符集。
- R2 写入使用条件保留以避免覆盖。
- 附件上传失败时回滚 `report.json`。
- Telegram 通知放入 `ctx.waitUntil`，不阻塞主响应。

| 操作 | 复杂度或风险 | 建议 |
|---|---|---|
| multipart 解析 | 随请求体线性增长 | 保持 11 MiB 上限 |
| ZIP 元信息保留 | 最多 5 次原子预留 | 冲突频繁时应扩大报告编号空间 |
| Telegram 通知 | I/O 独立于请求结果 | 禁止在关键路径上 await |
| 文件大小 | 常量阈值判断 | 监控 413 与 429 比率 |

### 本机侧

| 指标 | 数值 |
|---|---:|
| 单分段 | 5 MiB |
| 分段上限 | 10 |
| 待写缓冲区 | 2 MiB |
| 备份日志窗口 | 最近 3 天 |
| 默认 ZIP 上限 | 10 MiB |
| 文件权限 | `0o600` |
| 压缩级别 | zip level 3 |

**章节来源**

- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)
- [apps/companion/src/support/support-bundle.ts:1-200](file://apps/companion/src/support/support-bundle.ts#L1-L200)

## 部署审查清单

### Secrets

- `DIAGNOSTICS_CLOUDFLARE_API_TOKEN`：CI 构建与部署权限。
- `TELEGRAM_BOT_TOKEN`：通过 Wrangler Secret 注入，不落仓库。
- `TELEGRAM_CHAT_ID`：通过 Wrangler Secret 注入。
- `ACCEPTING`：确认部署后仍为 `1`。
- `FEEDBACK_VIEW_BASE_URL`：指向受保护的记录查看页面，且不包含尾部斜杠。

### 域名与 DNS

| 项目 | 要求 |
|---|---|
| `diagnostics.starfie1d.top` | A 记录指向国内 Caddy 入口 |
| `diagnostics-origin.starfie1d.top` | Caddy 上配置的 `header_up Host`，应能解析并由自有证书托管 |
| Caddy `max_size` | 11 MB |
| 反向代理路径 | `/v1/diagnostics/*` |
| 健康检查路径 | `/health` |

### 网络与 TLS

- 上游必须以 HTTPS 访问源站。
- Caddy 负责公网证书管理，不能禁用上游 TLS。
- 国内代理必须向 Worker 传递 `X-Mizar-Client-IP`，否则限流键为上游连接地址或 `unknown`。

### 访问控制

- 限流命名空间 `1001` 周期为 60 秒，最多 10 次。
- 仅可信 `47.103.131.158` 可重写限流客户端 IP。
- 直连 Worker 伪造 `x-mizar-client-ip` 不会影响限流键。
- 健康检查应接入更严格的来源检查；当前实现仅返回是否接受诊断。

### 存储与生命周期

| 项目 | 位置 |
|---|---|
| R2 桶 | `mizar-telemetry` |
| 前缀 | `feedback/` |
| 保留策略 | 桶级生命周期规则 14 天 |
| Worker 是否执行定时清理 | 否 |
| 旧 `v1/` 前缀 | 应退役并删除 |
| 旧 D1 数据库 | 应退役并删除 |

**章节来源**

- [docs/development/diagnostics-cloud-deployment.md:1-20](file://docs/development/diagnostics-cloud-deployment.md#L1-L20)
- [apps/diagnostics-worker/wrangler.jsonc:1-31](file://apps/diagnostics-worker/wrangler.jsonc#L1-L31)

## 开发者测试方法

### 模拟诊断上报

可使用官方测试提供的思路构造测试环境：

1. 提供最小 R2 mock，返回成功保留对象。
2. 提供 mock 限流器，返回 `key` 与实际请求中的 `x-mizar-client-ip`。
3. 替换 `globalThis.fetch` 以便在不发外网请求时捕获 Telegram 通知内容。
4. 构造包含 `metadata` 和 `bundle` 的 FormData。
5. 设置 `cf-connecting-ip` 为可信代理地址，并附带 `x-mizar-client-ip`。
6. 检查响应状态 201 与 `reportId` 前缀格式。

### 验证响应码与消息体

| 输入 | 期望响应 |
|---|---:|
| 正常 multipart | 201，含 `ok` 与 `reportId` |
| `ACCEPTING=0` | 503，`feedback_paused` |
| 无效 metadata | 400，`invalid_form` |
| 字段缺失或超长 | 400，`invalid_feedback` |
| ZIP 大于 10 MiB | 413，`payload_too_large` |
| 总包大于 11 MiB | 413，`payload_too_large` |
| 报告保留失败 | 503，`feedback_unavailable` |
| 非 POST 或非 `/v1/diagnostics/feedback` | 404，`not_found` |

### 验证幂等性

应区分“调用幂等”和“资源幂等”。当前 Worker 只在单次调用内对 `report.json` 做原子预留；同一客户端多次提交的相同描述会产生不同 `reportId`。如需严格去重，应在客户端生成稳定令牌，并在 Worker 中增加幂等 key 与 TTL。

### 验证磁盘写入权限

`SessionJournal` 初始化时会创建日志目录，并以 `0o600` 打开文件。验证步骤：

1. 确认宿主用户可以写入日志目录。
2. 创建临时日志目录后启动 Companion。
3. 触发若干 `record` 或 `recordDocumentCommitted`。
4. 检查 `.ndjson` 文件权限。
5. 模拟不可写目录，验证 `writeError` 与 `dropped` 是否上升。
6. 退出后验证只保留最近的 10 个分段。

**章节来源**

- [tests/diagnostics/feedback.test.ts:1-189](file://tests/diagnostics/feedback.test.ts#L1-L189)
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)

## 权限、隐私与合规

### 数据最小化

`feedback/` 报告只保存以下内容：

| 字段 | 说明 |
|---|---|
| `reportId` | 报告编号 |
| `receivedAt` | 接收 ISO 时间 |
| `appVersion` | 最多 64 字符 |
| `os` | 最多 64 字符 |
| `description` | 最多 2,000 字符 |
| `contact` | 最多 200 字符 |
| `bundleBytes` | 附件字节数 |
| `bundleKey` | 附件相对位置 |

`description` 与 `contact` 仅出现在私有反馈记录中。Telegram 通知只包含日期、路径、平台、附件大小和查看入口，不包含描述原文与联系方式。

### 传输安全

- 客户端通过 Caddy 使用 HTTPS 发起上传。
- Caddy 以 `diagnostics-origin.starfie1d.top` 作为上游 Host。
- Worker 本身不做签名校验；认证由外部访问控制和限流承担。

### 存储寿命

R2 生命周期规则应将 `feedback/` 前缀对象在 14 天后自动清理。Worker 不负责定时删除，因此必须确认：

1. 规则作用域为整个桶而非全局覆盖其他前缀。
2. 旧 `v1/` 前缀已清理。
3. 诊断预览系统的删除行为与 R2 生命周期一致。
4. 用户手动下载的导出文件不受 R2 清理影响。

### 本地日志最小化

本地日志仅保留：

- 最近三天的 Companion、Desktop 与性能日志。
- 轮转日志的建段、写入失败与丢弃计数。
- 当前支持的 Observers 报告和运行占用摘要。
- `support-export` 下最新的导出文件。

**章节来源**

- [docs/reference/diagnostics-delivery.md:1-11](file://docs/reference/diagnostics-delivery.md#L1-L11)
- [apps/diagnostics-worker/src/index.ts:1-207](file://apps/diagnostics-worker/src/index.ts#L1-L207)

## 排错指南

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| 始终返回 404 | 使用了错误路径或方法 | 使用 `POST /v1/diagnostics/feedback` |
| 返回 503 且消息为 `feedback_paused` | `ACCEPTING=0` | 重新部署或显式设为 `1` |
| 一直返回 429 | 同名限流 key 超限 | 检查 Caddy 的 `X-Mizar-Client-IP` 与 `cf-connecting-ip` |
| 返回 413 | 请求体或 ZIP 超出上限 | 降低日志量或 ZIP 体积 |
| 返回 400 `invalid_form` | `content-type` 无法解析为 FormData | 检查客户端 multipart 编码器 |
| 返回 400 `invalid_feedback` | metadata 字段非法或缺失 | 确保 `description`、`contact`、`appVersion`、`os`、`hasBundle` 齐全 |
| 503 `feedback_unavailable` | R2 条件保留连续失败 5 次 | 检查 Bucket 权限与报告编号碰撞 |
| 附件上传失败 | R2 写入失败 | 已删除 `report.json`，客户端应按失败处理 |
| 诊断包过大 | ZIP 超过 10 MiB | 减少日志范围或删除多余观测报告 |
| 本地日志无法写入 | 权限不足 | 确认日志目录可写且落盘文件为 `0o600` |
| 通知未发送 | Telegram Secret 缺失或网络异常 | 忽略并继续返回 201，仅在后台记录错误 |

### 快速命令建议

- 确认健康接口返回 `accepting=true`。
- 使用 curl 或浏览器网络面板检查 multipart 编码。
- 检查 `CF-RAY` 是否经过预期入口。
- 验证 Caddy 是否正在向 `X-Mizar-Client-IP` 填入真实地址。
- 在 R2 控制台查看 `feedback` 前缀是否生成对象。
- 检查 Telegram 机器人是否正常投递且不含敏感字段。

**章节来源**

- [tests/diagnostics/feedback.test.ts:1-189](file://tests/diagnostics/feedback.test.ts#L1-L189)
- [scripts/diagnostics/ingress.caddy:1-26](file://scripts/diagnostics/ingress.caddy#L1-L26)
- [docs/development/diagnostics-cloud-deployment.md:1-20](file://docs/development/diagnostics-cloud-deployment.md#L1-L20)

## 结论

Diagnostics Worker 的核心价值在于把用户主动提交的业务反馈与可选的脱敏诊断附件集中存入私有 R2，并提供稳定的 11 MiB 上传边界、原生限流、可信代理信任表和异步通知。Caddy 负责公网证书、请求体大小与真实客户端 IP 透传；Companion 与桌面端负责本地日志采样、脱敏、压缩和导出。

运维人员应重点审查 Wrangler Secret、域名、R2 生命周期、限流命名空间和可信代理白名单。开发者在实现幂等性、下载导入和大规模上报前，应以公开测试为依据验证响应码、负载限制与限流键选择。对于隐私合规，应保持 `description` 与 `contact` 留在私有 R2 中，不向 Telegram 暴露，并通过 14 天生命周期和用户可见导出机制满足最小化与可控删除的要求。