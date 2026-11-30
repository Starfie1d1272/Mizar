# 诊断反馈云端部署

`Diagnostics Release` 在 `Release Promotion` 的 main 运行成功后，或手动触发时，检出 main、安装依赖、构建并检查 Worker，再使用 `DIAGNOSTICS_CLOUDFLARE_API_TOKEN` 部署。配置 `DIAGNOSTICS_ENDPOINT` 时部署后检查 `/health`。部署使用 `--keep-vars`，现有 Worker 变量不会被配置文件覆盖；启用接收需核对实际 `ACCEPTING` 为 `1`。

在 Cloudflare 的私有 `mizar-telemetry` R2 桶上配置 `feedback/` 前缀 14 天生命周期规则。Worker 使用 `DIAGNOSTICS_BUCKET` 和 `FEEDBACK_LIMITER` 绑定，`ACCEPTING=0` 可暂停反馈。使用 Wrangler Secret 配置 `TELEGRAM_BOT_TOKEN` 和 `TELEGRAM_CHAT_ID`；可选的 `FEEDBACK_VIEW_BASE_URL` 指向受保护的反馈记录查看入口。Telegram 不包含用户描述或联系方式。

国内入口使用 [Caddy 配置](../../scripts/diagnostics/ingress.caddy)：`request_body` 的 `max_size 11MB`，`handle /v1/diagnostics/*` 代理到 Worker，并以 `X-Mizar-Client-IP` 传递客户端地址。Worker 以 11 MiB 限制整个 multipart 请求、以 10 MiB 限制 ZIP 附件，与入口 `max_size 11MB` 一致；仅当 `cf-connecting-ip` 为可信入口 `47.103.131.158` 时才采用 `X-Mizar-Client-IP` 作为限流键。部署完成后检查生命周期规则、Secret、健康端点以及实际代理路径。

## 旧诊断系统一次性退役清单

新反馈链路正式切换时，由维护者手工依次执行；每一步先确认对象和范围，再执行不可逆删除。

1. 停用旧持续上传入口：确认已发布版本不再向旧入口上传，并撤下旧上传路由或将其返回关闭状态。
2. 确认并删除旧 R2 `mizar-telemetry` 桶下 `v1/` 前缀的全部对象；保留 `feedback/` 前缀。
3. 确认并删除旧 D1 `mizar-telemetry` 数据库。
4. 清理旧 Cron 触发器，并在旧 GitHub Environment 中删除 `DIAGNOSTICS_CONFIG_SHA256`、`DIAGNOSTICS_SCHEMA_SHA256`、`DIAGNOSTICS_BASELINE_*` 和 `DIAGNOSTICS_ADMIN_KEY`。
5. 为 `feedback/` 前缀配置 R2 14 天对象生命周期规则。
6. 通过 Wrangler Secret 配置 `TELEGRAM_BOT_TOKEN` 与 `TELEGRAM_CHAT_ID`。
7. 更新 `47.103.131.158` 上的 Caddy 配置（`max_size 11MB`）并 reload。
8. 通过国内代理实际上传一份接近 10 MiB 的诊断包，确认返回 201、R2 出现 `feedback/<日期>/<编号>/`、Telegram 收到含日期与路径的通知，且直连 Worker 伪造 `X-Mizar-Client-IP` 不改变限流键。
