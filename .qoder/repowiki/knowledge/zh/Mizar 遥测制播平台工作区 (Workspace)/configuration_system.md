## 概述

Mizar 是 Node.js + TypeScript 为主（Tauri/Rust 桌面端 + Companion 后端）的遥测制播平台，其“配置系统”按来源分为三组互不隶属的配置载体，由不同的加载路径组合而成：

1. **构建/发布期配置**：根目录 `config/` 下的静态文件。
2. **CS2 游戏客户端配置**：通过 CS2 `-exec` 参数注入的 `mizar_observer.cfg`。
3. **运行时环境配置**：Companion 进程在启动时从内置资源或项目目录读取的 `distribution.json`；Web 端通过 Vite `import.meta.env` 暴露编译期常量。

本仓没有统一的 `application.yaml` / `process.env.*` 集中层，而是让每个子系统自行定义 schema + 读取器，再通过构建脚本和 CI 计划串联。以下分主题说明。

---

## 一、构建与发布分发配置：`config/distribution.json`

**位置**：仓库根 `config/distribution.json`。

**结构**（经 Zod `distributionConfigSchema` 校验）：

| 字段 | 含义 |
| --- | --- |
| `githubReleaseProxies` | GitHub Release 下载地址的回退代理 URL 数组 |
| `probe.sampleBytes` / `probe.timeoutMs` | 下载源探测探针采样大小与超时 |
| `timeouts.firstByteMs` / `stallMs` / `metadataMs` | HTTP 请求的各阶段超时 |

**加载规则**（`apps/companion/src/distribution/sources.ts` 的 `getDistributionConfig`）：

- 使用**候选链优先级**依次尝试：
  1. 打包产物中的 `dist/distribution/distribution.json`（相对 `import.meta.url`）
  2. 源码树顶层 `config/distribution.json`
- 任一成功则**缓存到模块级变量**，后续调用直接返回（惰性单例）。
- 全部失败抛 `Error('distribution_config_missing', { cause })`。
- 使用 `z.strictObject` 做**零容忍解析**（不允许未知字段）。

**构建期拷贝**（`apps/companion/package.json` 的 build 脚本）：将顶层 `config/distribution.json` 复制到 `dist/distribution/distribution.json`，使其可被 `import.meta.url` 解析到的 `../../` 相对路径命中。

**嵌入发行版**：PowerShell Web Installer (`scripts/web-installer/build.ps1`) 通过 `csc.exe /resource:…` 把 `config/distribution.json` 内嵌为程序集 manifest resource `distribution.json`，C# `Downloader.cs` 用 `Assembly.GetManifestResourceStream("distribution.json")` 取出并校验完整性，否则抛出含中文提示的 `InvalidDataException`。

**CI 约束**（`.github/workflows/ci.yml`, `scripts/ci/plan.mjs`, `scripts/ci/plan.test.mjs`）：`config/distribution.json` 被加入影响构建产物的变更扫描清单，修改会触发 Windows installer 重构建。

---

## 二、CS2 游戏端配置：`config/mizar_observer.cfg`

**位置**：仓库根 `config/mizar_observer.cfg`，纯 `echo/bind` 形式的 Steam/CS2 console config，内容为：关闭原生数字键、`1`~`0` 绑定到 `slot1`~`slot10`、`h` 切换 `cl_draw_only_deathnotices`，并在末尾打印 `echo MIZAR_OBSERVER_CFG_LOADED` 用于确认加载。

**写入策略**（`packages/core` 观察员会话逻辑及 `apps/desktop/src-tauri/src/cs2_spectator.rs`）：

- Rust 端通过 `include_bytes!("../../../../config/mizar_observer.cfg")` 在编译期**嵌入二进制**为常量 `CFG`。
- 宿主机启动前对同路径旧文件做**指纹/结构检查**，若已存在且不属于固定配置则拒绝覆盖并报 `同名 mizar_observer.cfg 不属于固定配置，已保留原文件。`
- 启动 CS2 时以 `+exec mizar_observer.cfg` 注入（`apps/companion/src/orchestration/tool.ts:764`）。
- 退出时自动追加 `exec mizar_observer.cfg` 恢复用户原始值（`apps/desktop/src-tauri/src/cs2_frame_rate.rs`）。受管键位备份在取消/退出事务中按角色撤销，无法确认启动结果时保留键位备份。
- 该文件同样被 qualification 测试**断言字节一致**（`scripts/qualification/offline.mjs:94-95`），构建时由 `build.mjs:542-543` 复制进 bundle 的 `resources/config/mizar_observer.cfg`。

---

## 三、运行时环境与构建期环境变量：Vite `import.meta.env` 与 Node 环境变量

- Web 端统一通过 Vite 插件暴露的 `import.meta.env.*`（`apps/web/vite.config.ts` 控制）访问编译期常量，例如 `import.meta.env.VITE_VISUAL_FIXTURES` 控制演示数据注入与视觉测试开关。
- Node 端（Companion / 脚本）走标准 `process.env` / `import.meta.env`，未发现额外 `.env` 文件；生产部署（Cloudflare Worker 等）通过 wrangler 配置注入。
- 版本与运行时锁定位于 `scripts/qualification/runtime-config.mjs`，由 `QUALIFICATION_NODE_VERSION`、`NODE_WIN_X64_ARCHIVE_SHA256` 导出，并通过 CI 断言强制一致。

---

## 四、应用级领域配置（HUD / Broadcast / Telemetry）

除运行时分发配置外，本项目还有若干独立的“领域配置包”，它们遵循统一的建模模式（类型 + JSON Schema + Zod + 默认预设）：

| 包 | 职责 | schema 位置 | 默认预设 |
| --- | --- | --- | --- |
| `packages/hud-config` | HUD 文档/布局/主题/Widget 注册 | `schemas.ts`、`constants.ts` | `presets/*.ts` 中的 builtins |
| `packages/broadcast-config` | HUD / Program / Music / Camera 四类模块引用模型 | `validation.ts`、`model.ts` | presets 包下预置集合 |
| `packages/rivalhub` | RivalHub Manifest / ScheduleWindow | `manifest/` + `common-schemas.ts` | fixtures 样例 |
| `packages/telemetry-gsi` | GSI → Mizar Telemetry 适配 | `production-config.json` | 固定生产映射 |
| `packages/design-tokens` | JSON 设计令牌 → CSS `:root` 变量 | `src/base.tokens.json` 等 | — |

这些包不提供“运行时加载器”——它们提供类型、schema 与预设，由上层（如 `apps/companion/src/broadcast-config/`、`apps/web`）决定从文件系统、IPC 还是内存对象读取后交给对应消费方。

---

## 五、约定与约束（descriptive + enforceable）

### 约定

- 仓库根 `config/` 只放**供构建/宿主写入**的静态基础配置（`distribution.json`、`mizar_observer.cfg`），业务级 JSON 配置放在各自包的 `src/presets/` 或 `test/fixtures/`。
- 所有外部可变的 JSON 配置都配有一份 Zod schema 做结构化校验，且优先使用 `z.strictObject`。
- 需要注入宿主环境的 JSON 通过 `package.json` 的 `build` 脚本复制或 C# `/resource:` 内嵌方式进入产物；禁止硬编码路径之外的运行时磁盘读。

### 实际强制的规则

1. **`distribution.json` 必须可用**：`getDistributionConfig()` 在两个候选均不可读时抛出错误，Companion 进程因此无法启动。
2. **`distribution.json` 字段白名单**：Zod `strictObject` 拒绝任何未声明字段；`githubReleaseProxies` 每项必须是合法 URL 字符串。
3. **`mizar_observer.cfg` 不可被静默覆盖**：Rust 端检测到同名文件非固定配置时拒绝写入并报错。
4. **`mizar_observer.cfg` 内容一致性**：`scripts/qualification/offline.mjs` 断言 bundle 内内容与仓库顶层完全相等，差异会导致资格性测试失败。
5. **安装器内嵌配置完整性**：C# `Downloader.cs` 校验 manifest resource `distribution.json` 存在、格式有效、关键字段完整，否则抛出 `InvalidDataException`。
6. **配置文件变更触发构建/部署**：`.github/workflows/ci.yml` 与 `scripts/ci/plan.mjs` 把这两个文件列入影响面，修改会重新触发 Windows installer 构建与相关 CI 任务。
7. **Node runtime 版本固定**：`scripts/qualification/runtime-config.mjs` 的 `QUALIFICATION_NODE_VERSION` 被 `build.mjs` 与 CI 联合断言，不得私自更改。

---

## 六、关键文件索引

- `config/distribution.json` — 发行下载源与探测/超时配置（Zod strict + 候选链加载）
- `config/mizar_observer.cfg` — 受管的 CS2 观战绑定与键位配置文件（Rust include_bytes + 启动 exec + 退出恢复）
- `apps/companion/src/distribution/sources.ts` — distribution.json 读取、缓存、HTTP 回退与 probe 实现
- `apps/companion/package.json` — 构建期 copy `distribution.json` 到产物
- `scripts/web-installer/build.ps1` / `scripts/web-installer/Downloader.cs` — PowerShell 内嵌 + C# 读取分发配置
- `.github/workflows/ci.yml` — CI 中打包 & 资源列表里包含这两个文件
- `scripts/ci/plan.mjs` / `scripts/ci/plan.test.mjs` — 文件变更 → 构建任务映射
- `scripts/qualification/runtime-config.mjs` — Node 版本与归档 SHA 的版本锁定
- `apps/web/src/App.tsx`, `apps/web/operator/*` — `import.meta.env.VITE_*` 编译期开关用法
- `packages/hud-config/src/schemas.ts`, `packages/broadcast-config/src/validation.ts`, `packages/rivalhub/src/common-schemas.ts`, `packages/telemetry-gsi/src/production-config.json`, `packages/design-tokens/src/*.tokens.json` — 各领域配置的 schema / 固定映射定义