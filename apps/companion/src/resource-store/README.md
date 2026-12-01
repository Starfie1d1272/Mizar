# ResourceStore

`ResourceStore.open(options)` 管理官方 EPL 默认资源（`official:epl-default`）的本地只读缓存，采用 Windows 安全的单指针原子切换布局：

```
%LOCALAPPDATA%/Mizar/assets/epl-default/
├── current.json        # 原子指针：{ version, sha256, directory }
├── <version>/          # 当前生效版本目录
└── staging/            # 临时下载与安全解压工作区
```

- 下载与恢复：从应用内置可信清单（`official-resource-manifest.json`）获取 `version`、`url`、`sha256` 与 `bytes`，经 `distribution/resources.ts`（结合 `config/distribution.json` 的 `githubReleaseProxies` 回退）下载到 `staging/`，校验一次完整文件 SHA-256 与 ZIP 内部清单，安全解压到版本目录后原子写入 `current.json`，再尽力清理不再使用的旧版本目录（绝不直接 `rename` 覆盖在读目录）。
- 播放与访问：读取 `current.json` 指向的目录，直接通过 Fastify 静态文件与 HTTP Range 提供访问；下载或校验失败时清理 `staging/`，不影响已有可用版本。
