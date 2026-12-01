# 问题反馈与诊断包

用户主动提交反馈时，可填写问题描述、联系方式，并选择附带即时生成的脱敏诊断包。描述和附件至少提供一项；描述最多 2,000 字，联系方式最多 200 字。提交失败时可保存诊断包并私下交给维护者。

Companion 汇总最近三天内可用的轮转日志、异常性能窗口、近期 OBS 原生日志、观察器历史报告、运行状态及存储占用摘要，脱敏后附 `manifest.json` 生成 ZIP：云端上传不超过 10 MiB，本地保存不超过 32 MiB。本地 `support-export` 只保留最新一份。Host 与 Companion 的日志各自轮转；写入和正常退出之间的缓冲记录可能丢失。

Windows 上，Companion 从 `%APPDATA%/obs-studio` 和正在运行的 Portable OBS 配置目录收集日志。包含 Mizar 来源标记的近期日志在预算内按打开时的大小完整收录，整份脱敏，超出预算的文件在清单中计为跳过。凭据只用于脱敏。实时捕获诊断单独判读与当前 OBS 进程关联的近期捕获和渲染事件。

客户端向 `/v1/diagnostics/feedback` 发送 multipart 表单。Worker 使用原生限流，写入私有 R2 `feedback/YYYY-MM-DD/<reportId>/`，并异步发送 Telegram 摘要。描述和联系方式只保存在私有记录中，不出现在 Telegram 通知。R2 生命周期规则将该前缀下的原始资料在 14 天后自动清理；规则必须在桶上配置，Worker 本身不执行定时清理。
