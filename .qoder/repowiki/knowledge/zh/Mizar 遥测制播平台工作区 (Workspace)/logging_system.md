## 一、整体方法

Mizar 不引入第三方日志库（无 pino / winston / bunyan 等），而是以 Fastify 的 `logger` 选项为入口，配合仓库内自实现的 `SessionJournal` 和 `scripts/qualification/product-logs.mjs`，构建一套**纯 NDJSON 结构化日志系统**。

日志按运行面分为三类输出路径：
- Companion HTTP 请求日志 → `SessionJournal` → 本地 `.ndjson` 片段 + 可选 stdout
- 桌面 Supervisor / Companion 标准输出 → `product-logs` 中的旋转器 → `supervisor.ndjson`
- 遥测/诊断事件 → `SessionJournal.record` 写入同一目录下的 `session-*.ndjson`

## 二、关键文件

| 文件 | 职责 |
|---|---|
| `apps/companion/src/local-web/http-host.ts` | 创建 Fastify 实例；当存在 `supportJournal` 时将 `logger.stream.write` 指向 `SessionJournal.write`，否则回退到原生 stdout |
| `apps/companion/src/support/session-journal.ts` | 核心日志写入器；按 segmentBytes/segments/pendingBytes 限流并做 segment 轮转 |
| `apps/companion/src/support/diagnostic-value.ts` | 证据清洗：对 credential 字段、URL 鉴权参数、token/secret/password 等值做 `[redacted]` 替换，错误对象展开成带 `cause` 链的结构化形式 |
| `scripts/qualification/product-logs.mjs` | Supervisor 与 Companion 子进程标准输出采集：`createSupervisorLog`、`createCompanionLog`，统一写入 `logs/supervisor.ndjson` |
| `apps/companion/src/server.ts` | 组装全部组件并将 `logger: true` 与 `supportLogsDirectory` 传给 HTTP host；`console.warn(JSON.stringify(...))` 形式的业务告警也在启动处集中发出 |
| `apps/companion/src/output/website-lifecycle.ts` | 通过 `FastifyBaseLogger.warn({ event, code, detail }, message)` 风格调用结构日志 |
| `apps/diagnostics-worker/src/index.ts` | 接收产物端上报的诊断 ZIP，并以 `MZ-` 编号 + Telegram 通知作为下游消费端 |

## 三、架构与设计决策

### 3.1 请求级日志：SessionJournal 单写者
`SessionJournal` 是异步 FIFO 队列（内部用 `writer` Promise 链串联），提供 `record(stage, evidence)`、`recordCommitted(stage, evidence)`、`recordDocumentCommitted(value)` 三个写入 API。每条记录是一个固定 Schema 的 NDJSON 行：

```text
schema           = "mizar-diagnostic-event/2"
eventId          = sessionId:sequence
producerKind     = "companion"
kind/stage       = 阶段名
time / observedAt / recordedAt / startupSessionId / hostStartupSessionId
…identity        = appVersion, gitSha, artifactSha256
…context         = requestId, browserOperationId, taskId, attemptId …
evidence         = diagnosticValue(evidence)
```

默认段大小 `SESSION_LIMITS.segmentBytes = 5 MiB`，最多保留 `10` 个 segment，pending 上限 `2 MiB`，超出则丢弃并递增 `dropped` 计数。

### 3.2 Fastify 路由日志复用同一 Journal
`http-host.ts` 中当 `supportJournal` 可用时，`Fastify({ logger: { stream: { write } }, logController: new Fastify.LogController({ disableRequestLogging: true }) })` —— 这意味着**所有 Fastify 默认请求日志都进入同一个 Journal 流**，同时可通过 `options.logger === true` 把 JSON 行也旁路到 `process.stdout`（开发环境）。在 `server.ts` 中确实使用了 `logger: true`。

### 3.3 证据安全清洗
`diagnosticValue` / `diagnosticEvidence` 递归遍历入参对象：
- key 匹配 `password|token|secret|credential|ticket|authorization|cookie|api[_-]?key` 等模式的值直接替换为 `[redacted]`
- `ticket` 键的值被哈希化后以 `[redacted-ticket:<sha256>]` 保留不可逆摘要
- URL 串若含用户名/密码或 query 中包含上述敏感键名，则脱敏
- Buffer / base64 data URI 转为 `{ bytes, sha256, content: 'binary-not-collected' }`
- ZodError 会重写 `message` 并把 issues 展平，避免大堆栈泄漏
- chat 类型事件仅保留 `chatIdentity` 白名单字段，其余裁剪

### 3.4 子进程标准输出捕获
`product-logs.mjs` 提供：
- `createSupervisorLog(stateRoot, sessionId)`: 写出 `logs/supervisor.ndjson`，每行形如 `{ timestamp, startupSessionId, stage, ...fields }`
- `createCompanionLog(stateRoot, name, sessionId, { maxBytes, secrets })`: 以名称命名 `logs/<name>`，写入 JSON header 行 `{ timestamp, startupSessionId, stage: 'companion_output_start' }`，随后把原始文本按行截断，超长行写成 `[Mizar: oversized log line omitted]`
- 两者均实现按字节阈值旋转，`rotate(path)` 只保留一个旧段
- `safeLogText` 在前置层再次做 Bearer / Cookie / `rh_mizar_*` / token=xxx 等正则脱敏
- `awaitDesktopStart` 等待子进程输出精确标记 `MIZAR_DESKTOP_START\n` 才放行，作为“启动握手”而非日志

### 3.5 调用风格分层
- **业务侧诊断（Companion 主进程）**：优先使用 `console.warn(JSON.stringify({...event,...}))` 形式（见 `observer-workspace.ts`、`observer-process.ts`、`server.ts`）或直接 `logger.warn({ event, code, detail }, msg)`（见 `website-lifecycle.ts`）。这些最终要么由 stdout 旁路落地，要么走 `session-journal`。
- **HTTP 请求上下文**：一律通过 `SessionJournal.withRequest({ requestId, ... })` / `withSystem(run)` 注入 `async_hooks` 上下文，让后续所有 `record()` 自动携带 `requestId` 等操作元数据。
- **远程诊断投递**：`apps/diagnostics-worker/src/index.ts` 负责消费，返回 `{ error: code }` 标准化响应，并通过 R2 对象存储 `feedback/YYYY-MM-DD/MZ-<id>/report.json`。

## 四、约定与约束（描述性）

1. **日志行必须是合法 NDJSON**——任何写入前都经 `JSON.stringify` + `safeLogText` 双保险，`createSupervisorLog` 注释明确「Logging failure must not throw from a child/stream callback and kill a live runtime」，写入异常只做 catch 忽略。
2. **不允许向日志暴露凭据**——`diagnosticValue` 的凭据 key 列表与 `safeLogText` 的 `Bearer / authorization / cookie / rh_mizar_* / password / token / secret / credential` 正则共同构成清洗策略；调用方需显式传 `secrets` 数组补漏。
3. **事件必须带 `stage` 字符串**——`SessionJournal.record(stage, evidence)` 要求 `stage` 为唯一可识别的阶段标识；`recordDocumentCommitted` 还额外校验 value 必须符合 `@mizar/protocol` 的文档诊断事件契约且 ≤ 32 KiB。
4. **segment 与 pending 预算强制执行**——`session-journal.ts` 对 `SESSION_LIMITS.segmentBytes` 与 `pendingBytes` 双重判断，超出即弃用 `Promise.reject('session_journal_pending_budget')` 而不抛给上层。
5. **文件权限固定为 `0o600`**——`SessionJournal`、`createCompanionLog`、`createSupervisorLog` 写入文件时显式指定 mode，确保日志可读范围限于所有者。
6. **Fastify 默认请求日志已关闭**——通过 `logController: new Fastify.LogController({ disableRequestLogging: true })` 关闭冗余重复输出，统一由 `sessionJournal.write` 接管。
7. **Diagnostic 事件编码版本固化**——`schema: "mizar-diagnostic-event/2"` 常量，下游消费者依赖该版本号做兼容处理。
8. **桌面启动握手不是日志**——`awaitDesktopStart` 要求子进程在控制通道上输出 `MISMATCH_DESKTOP_START` 标记（长度 < 64 字节），超时视为失败，这是启动流程的硬性同步点。

## 五、适用范围说明

当前分析覆盖了 Companion 主进程、桌面 Supervisor 标准输出捕获、以及远端 diagnostics-worker。包级代码（`packages/core`、`packages/protocol`）不包含主动日志语句，仅暴露结构化数据契约供上层消费。日志系统因此是**应用装配层责任**，不属于 core 公共库能力。