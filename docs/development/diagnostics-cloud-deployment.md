# 诊断反馈云端部署

`Diagnostics Release` 在 `Release Promotion` 的 main 运行成功后，或手动触发时，检出 main、安装依赖、构建并检查 Worker，再使用 `DIAGNOSTICS_CLOUDFLARE_API_TOKEN` 部署。配置 `DIAGNOSTICS_ENDPOINT` 时部署后检查 `/health`。部署使用 `--keep-vars`，现有 Worker 变量不会被配置文件覆盖；启用接收需核对实际 `ACCEPTING` 为 `1`。

在 Cloudflare 的私有 `mizar-telemetry` R2 桶上配置 `feedback/` 前缀 14 天生命周期规则。Worker 使用 `DIAGNOSTICS_BUCKET` 和 `FEEDBACK_LIMITER` 绑定，`ACCEPTING=0` 可暂停反馈。使用 Wrangler Secret 配置 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`；可选的 `FEEDBACK_VIEW_BASE_URL` 指向受保护的反馈记录查看入口。Telegram 不包含用户描述或联系方式。

国内入口使用 [Caddy 配置](../../scripts/diagnostics/ingress.caddy)：`request_body` 的 `max_size 11MB`，`handle /v1/diagnostics/*` 代理到 Worker，并以 `X-Mizar-Client-IP` 传递客户端地址。Worker 以 10 MiB 限制整个 multipart 请求，因此 ZIP 和表单开销必须共同处于该上限内。部署完成后检查生命周期规则、Secret、健康端点以及实际代理路径。
