# 官方数据资源契约

本包只负责官方 EPL 示例资源包（`official:epl-default`）的轻量清单结构、确定性 ZIP32 归档校验与路径安全检查，不引入 Sigstore / TUF 依赖。

- `index.mjs`：定义 `PACK_ID`、`LIMITS`、`REPLAY_IDS`、`parsePackManifest`、`parseOfficialResourceManifest` 及路径安全校验 `assertResourcePath`。
- `archive.mjs` / `content.mjs`：提供确定性 ZIP 编解码与包内文件 SHA-256 / 路径穿越 / 符号链接保护。
