## 1. 体系概览

Mizar 没有统一的 `errors/` 目录，也没有全局的错误中间件或异常类。错误处理在三个层面协作：

- **应用层**：`apps/companion/src/*` 每个子域自行导出一个带 `code` / `status` 字段的自定义 `Error` 子类，例如 `ObsActionError`、`ObsOutputError`、`ObsVideoError`、`ObsCaptureWarmupError`、`ObsExitSafetyError`、`SourceLoadError`、`RivalHubResponseError`、`RivalHubRequestError`、`HudConfigEditorConflictError`、`HudConfigCommandError`、`HudConfigPersistenceError`、`DistributionHttpError`、`ResourceStoreError`、`PackExportError`、`ObserverPreparationError`、`HostWindowControlError`、`ObsOutputCommandError`、`HudConfigMutationError` 等。
- **协议/校验层**：`packages/protocol/src/*.ts` 中的解析函数使用 Zod 校验失败时抛出裸 `new Error(message)`，其中消息来自 `parsedEndpoint.error.issues[0].message`（如 assist.ts 第 115、126 行）；某些约束（如 payload 大小）则抛固定字符串码，例如 `output_payload_too_large`、`context_payload_too_large`。
- **诊断/遥测层**：companion 通过 `diagnosticValue`、`sourceErrorEvidence`、`liveErrorEvidence` 将错误对象序列化为不携带消息/堆栈/URL/凭据的 JSON 证据，供日志与远程上报消费。

项目未引入 `pino`、`winston` 之类的结构化日志框架，也未出现 `try/catch` 之外的异步错误传播约定（如 RxJS error handler）。`console.error` 被用作兜底告警（例如 observer-workspace.ts 中多个 `.catch(() => console.error('...'))`）。没有发现 `process.on('uncaughtException')`、`process.on('unhandledRejection')` 处理器，也没有 `throw new process.ExitCode(...)` 之类的设计。

## 2. 关键文件与包

- `apps/companion/src/match-context/source-error.ts`：定义 `SourceFailureCode` 联合类型（`network` | `timeout` | `authorization` | `not_found` | `unavailable` | `invalid_response` | `invalid_manifest` | `match_mismatch`）和 `SourceLoadError`。其 JSDoc 明确要求 loader 必须把网络、可用性、文件与源格式失败包装为该类，其他异常被视为程序/不变量错误且**允许穿过采集边界**——这是此处唯一的“规则性”要求，由源码注释声明、无测试断言。
- `apps/companion/src/match-context/rivalhub-http-errors.ts`：集中 HTTP 侧错误分类，含 `LiveErrorEvidence` 类型、`liveErrorEvidence`、`liveTimeout`、`requestFailureReason`、`rootNetworkCode`、`requestFailureCode`、`RivalHubResponseError`、`networkError`、`readReliableBody`。`readReliableBody` 限制读取最多 4096 字节并带 1s AbortSignal timeout，避免保留原始 body。
- `apps/companion/src/obs/action-error.ts`：`ObsActionError` + `obsActionMessage(code)` 查表返回用户可见中文消息（`OBS 正在输出；结束输出后可修复制播配置。` 等），是 Obs 相关命令 UI 层显示消息的唯一来源。
- `apps/companion/src/hud-config/store.ts`：三件套冲突/命令/持久化错误；`HudConfigEditorConflictError` 暴露 `expectedRevision` / `actualRevision`，用于提示重读。
- `packages/testkit/src/capture/errors.ts`：`CaptureFormatError`（代码 + captureId + lineNumber + path）、`FaultPlanError`，作为捕获格式/故障注入的失败契约。
- `apps/companion/src/telemetry/observer-workspace.ts`：`ObserverPreparationError`（stage + reason + errnoCode），上层 `catch(error)` 后根据实例类型分派 `diagnosticValue`，再按 `ObserverPreparationError?.stage / reason / errnoCode` 构造遥测字段。

## 3. 架构与约定

### 3.1 错误对象形态

自定义 Error 子类普遍持有两类信息：

| 属性 | 用途 | 典型载体 |
|---|---|---|
| `code` | 机器可读的错误码，字符串或数值 | `ObsActionError.code`、`SourceLoadError.code`、`RivalHubResponseError.code`、`captureErrors.CaptureErrorCode`、`DistributionHttpError` 等 |
| `status` | 上游 HTTP status 数字，仅 `SourceLoadError` | `src/match-context/source-error.ts` |
| `cause` | 被包装的原生错误，用于构建证据树 | `SourceLoadError.cause`、`HudConfigPersistenceError.cause`、`RivalHubRequestError` 内部 `{ cause: evidence }` |
| 特定字段 | 领域语义 | `HudConfigEditorConflictError.expectedRevision / actualRevision`、`ObserverPreparationError.stage / errnoCode`、`CaptureFormatError.captureId / lineNumber / path` |

`RivalHubRequestError` 额外挂到 `name = 'RivalHubRequestError'` 和 `code = RIVALHUB_TIMEOUT | RIVALHUB_NETWORK_FAILED | RIVALHUB_REQUEST_FAILED`，并用 `Object.assign` 附加到裸 `Error` 上。

### 3.2 错误码取值策略

- **字符串码优先**：`ObsActionError` 使用 `messages as const` 的字面量键做映射表，`obsActionMessage(code)` 只读表项、不存在时返回 `undefined`（软降级而非抛错）。
- **命名常量**：`CaptureFormatError`、`SourceFailureCode` 用联合字符串字面量，禁止硬编码散落的字面量。
- **HTTP status**：`SourceLoadError.status` 透传数字状态码；其余网络错误统一归入 `code` 分类。

### 3.3 错误证据收集与脱敏

`sourceErrorEvidence(error, depth = 0)` 与 `liveErrorEvidence(error, depth = 0)` 都遵循相同原则（源码注释明确说明）：**不保留 message、stack、URL 或响应字节**。它们仅提取 `error.name`、`error.code`（过滤非安全整型、非标识符字符串）和 `cause`（递归深度上限 2）。`sourceErrorEvidence` 额外保留 `SourceLoadError.status`。所有可能泄漏值的字符串都要经过标识符白名单校验（`/^[A-Za-z_][A-Za-z0-9_.-]*$/`），并对疑似凭据的 token/secret/password 前缀进行拒绝。

`requestFailureReason(error)` 基于以上证据将其收敛为一个稳定的人类可读原因：`invalid_response`、`response_read_failed`、`timeout`、`network_failed`、`unknown`。

`readReliableBody(response)` 对远程响应体做防御式读取：`AbortSignal.timeout(1000)` + 累计长度上限 4096 bytes + `finally` 中 `reader.cancel()`，解析失败静默返回 `undefined`。

### 3.4 错误传播与分类路径

- Companion 的 OBS、match-context、hud-config、distribution 各子域各自 catch → 封装为对应 `*Error` → 向上传播给调用方。UI 层通过检查 `instanceof *Error` 和 `code` 字段决定显示文本或重试按钮。
- RivalHub HTTP 请求的 `catch(error)` 先尝试匹配 `RivalHubResponseError`、`RIVALHUB_TIMEOUT`、`RIVALHUB_NETWORK_FAILED`，再退化为 `networkError(error)` 生成 `RivalHubRequestError`。
- 遥测通道只消费脱敏后的 `diagnosticValue` / `sourceErrorEvidence` / `liveErrorEvidence`，从不直接 `JSON.stringify(error)`。

## 4. 已观察到的约定与约束

- **约定（可验证模式）**：每个子域的自定义错误类均以 `*Error extends Error` 命名，并显式设置 `this.name = '...'`，同时暴露 `code` 用于下游 switch/if 分派；用户可见文案集中在中文 `messages` 字面量或构造函数参数内（见 `action-error.ts` 的 `ObsActionError`、`rivalhub-http-errors.ts` 的 `RivalHubResponseError`）。
- **约定（可验证模式）**：遥测侧的 `sourceErrorEvidence` / `liveErrorEvidence` 以 `depth > 2` 截断，并且对字符串做标识符白名单 + 凭据关键词拒绝，证明“禁止传递消息/堆栈/URL/响应体”不是口号而是强制执行的实现。`SourceLoadError` 的 JSDoc 也显式写明该契约。
- **约定（可验证模式）**：`networkError` 会检查 `error.rootCauseCode`（若存在则走 `diagnosticNetworkCode` 转换）以及 `liveTimeout`，据此分配 `RIVALHUB_TIMEOUT` / `RIVALHUB_NETWORK_FAILED` / `RIVALHUB_REQUEST_FAILED`，从而让上游无需关心底层是 Timeout、ETIMEDOUT、UND_ERR_* 还是 SyntaxError。
- **约定（可验证模式）**：`FastifyInstance` 未注册全局 `addErrorHandler` 或 `setErrorHandler`（全仓 grep 未命中），因此 HTTP/订阅层的错误仍沿 Promise reject 或回调回传，由调用方 catch 后处理。
- **约束（仅在 companion/obs 子域内观察到）**：OBS 动作的错误文案通过 `ObsActionError.code` 查表，调用处不应拼接消息，而应调用 `obsActionMessage(code)` 取得中文文案。
- **约束（仅在 match-context 子域内观察到）**：loader 失败必须用 `SourceLoadError` 包装；其他异常属于程序错误，允许越过采集边界，此要求由 `source-error.ts` 的 JSDoc 陈述，未见单独单元测试覆盖该约束。

## 5. 空白点

- 前端（`apps/web`、`apps/lhm-export`）未发现有独立的错误类定义（grep 未发现新 `extends Error`），其网络错误主要依赖外部库（如 zod、@mizer/protocol 类型）。
- 未发现在 CLI 工具中使用统一错误退出码系统，脚本错误多直接抛出原 `Error`。
- 无 panic/recover（非 Rust/Tauri IPC 代码路径外）。
