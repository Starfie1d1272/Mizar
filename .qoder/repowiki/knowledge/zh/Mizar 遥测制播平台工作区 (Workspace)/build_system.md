## 1. 使用的系统与工具链

Mizar 工程根采用 **pnpm workspaces**（`pnpm@12.26.0`，见 `package.json`）作为唯一编排入口，仓库内通过 `pnpm-workspace.yaml` 聚合 `apps/*` 与 `packages/*` 两个顶层目录下的全部包。

- **JavaScript/TypeScript 构建**：各子包的 `build` script 默认由各自的 `tsconfig.build.json` + 包内打包器驱动；根脚本 `pnpm build` 即 `pnpm -r run build`。类型检查走 TypeScript（工作区依赖版本 `7.x` 与 `6.x` 并存），E2E 与单元测试基于 **Vitest**。
- **CSS 设计令牌**：`pnpm design:tokens:generate` 调用 `packages/design-tokens/scripts/tokens.mjs` 将 JSON token 编译为单一 CSS 变量文件。
- **Rust / Tauri 桌面端**：位于 `apps/desktop/src-tauri` 的 Host 程序使用 Tauri v2（`tauri ^2.13.0`），其 `Cargo.toml` 定义了 `release` 与 `ci` 两个 profile（前者开启 `strip` + `lto thin`，后者关闭 LTO、启用增量）。固定 Rust channel `1.100.1`（`rust-toolchain.toml`），并强制安装 `clippy` 与 `rustfmt` 组件。
- **安装器**：`apps/desktop/installer/Cargo.toml` 是独立的 Cargo crate；Windows NSIS 安装包由 PowerShell 脚本 `scripts/qualification/create-windows-setup.ps1`（模板 `windows-setup.nsi`）生成；Web 侧的启动器 C# 源码经 `scripts/web-installer/build.ps1` 内的 `csc.exe` 编译。
- **CI**：GitHub Actions（`.github/workflows/ci.yml`, `release.yml`, `diagnostics-release.yml`, `pr-metadata.yml`）。
- **资源包打包**：`scripts/asset-packs/cli.mjs` + `archive.mjs` 实现 EPL 资源 ZIP 包与清单。
- **Node 可移植运行时的**：`scripts/qualification/runtime-config.mjs` 固定 Node 二进制版本及其 SHA-256，`build.mjs` 中 `downloadNodeRuntime` 负责校验下载。

## 2. 关键文件

| 路径 | 作用 |
| --- | --- |
| `package.json` | 根脚本与 pnpm 命令总入口（`build`/`typecheck`/`lint`/`testkit:*`/`fixtures:*`/`design:*`） |
| `pnpm-workspace.yaml` | workspace 声明、`catalog:` 依赖锁定、`tasks.build/typecheck.dependsOn: ['^build']`、`disallowWorkspaceCycles`、`trustPolicy: no-downgrade` |
| `.github/workflows/ci.yml` | PR/push 门禁计划（plan/multi-jobs）、Linux `build`+`quality`+`native`+`rust-audit` |
| `.github/workflows/release.yml` | `workflow_dispatch` 触发全量打包、Provenance 签名、更新清单、NSIS 安装器发布 |
| `.github/workflows/diagnostics-release.yml` | Diagnostics Worker 部署 |
| `scripts/qualification/build.mjs` | 统一产物拼装（含 `--resource-mode full|core-only`、`--desktop-profile ci|release`、Node runtime 注入、Observer/Mulnx 组件组装） |
| `scripts/qualification/*.mjs` | 版本读取(`app-version.mjs`)、发布身份(`release-identity.mjs`)、产物裁剪(`core-candidate.mjs`)、更新清单(`update-manifest.mjs`)、离线工件(`offline.mjs`)、运行时配置(`runtime-config.mjs`)、Observer 组件(`observer-component.mjs`)、Mulnx 打包(`mulnx-bundle.mjs`)等 |
| `scripts/asset-packs/{cli,pack,archive}.mjs` | 官方 EPL 资源包构建与 ZIP32 输出 |
| `rust-toolchain.toml` | 固定 Rust toolchain 版本与组件 |
| `apps/desktop/src-tauri/Cargo.toml` | Tauri Host crate 定义、`ci` profile、Tauri version pin |
| `apps/desktop/installer/Cargo.toml` | 安装器 crate，支持 `mizar-applier/ui-preview` feature |
| `scripts/qualification/windows-setup.nsi` | NSIS 安装器脚本模板 |
| `scripts/web-installer/build.ps1` | WebInstaller 打包与 C# 编译流程 |

## 3. 架构与设计约定

### 3.1 pnpm task 依赖图与工作区约束
`pnpm-workspace.yaml` 中把 `tasks.build.dependsOn` 和 `tasks.typecheck.dependsOn` 都设为 `['^build']`，因此任何子包执行 `pnpm build` / `pnpm typecheck` 时会自动先构建其所有依赖包——这构成了整个 monorepo 的顺序保证。配合 `disallowWorkspaceCycles: true`、`trustPolicy: no-downgrade`、`blockExoticSubdeps: true`、`verifyDepsBeforeRun: error`，实现了依赖关系只允许单向上流、禁止降级的硬性约束。

### 3.2 分层构建模型
```text
CI plan ──► pnpm build (vite/esbuild → apps web/companion) 
                ├─ node scripts/ci/tests.mjs product   （按变更筛选测试）
                ├─ pnpm typecheck                       
                └─ local-web-production-smoke           （启动并访问主页）
quality ──► release-notes:check + architecture:check + design:tokens:verify + format:check + eslint
native (Windows) ──► cargo build --locked --profile ci (src-tauri, installer)
                     ├─ clippy (-D correctness,suspicious)
                     └─ Windows IPC ACL 校验脚本
```
`scripts/ci/plan.mjs` 根据 diff 决定是否跳过 `run_build` / `run_native_rust` / `run_web_installer`，从而在 PR 场景下做最小化验证。

### 3.3 发布产物结构
`scripts/qualification/build.mjs` 产出三类 bundle（Full / Core 仅包含核心模块）以及：
- `release-manifest.json` / `core-release-manifest.json`
- `distribution-manifest.json` / `core-distribution-manifest.json`
- `update-manifest.json`（附带 Sigstore provenance 后会被封装成 `update-envelope.v1`）
随后 `create-windows-setup.ps1` 用 NSIS 生成 `*.exe`，非 `-` 标签稳定版还会额外打包 WebInstaller。

### 3.4 版本与来源校验
发布流水线在执行任何构建前依次调用：`app-version.mjs`（校验 tag 格式）、`release-identity.mjs`（release 身份）、`verify-source-ci.mjs`（确认该 SHA 已由 CI 构建过），并在已存在 tag 时比对 tag 指向的 commit SHA —— 这些都是强制性的断言错误。

## 4. 观察到的约定与规则

- **Node/pnpm 版本锁定**：根 `engines.node = 26.x`，`devEngines.runtime.version = 26.x`，`packageManager = pnpm@12.26.0`，CI 中使用 `node@26.14.0` 并由 `pnpm/setup` 自动拉取 pnpm。`minimumReleaseAge = 1440` 且仅对 `@cs2-toolkit/*` 豁免 prune，表明对外部包有 24 小时冷缓存期要求。
- **`pnpm install --frozen-lockfile`** 在所有 CI job 中使用，禁止隐式锁文件更新。
- **Rust 构建一律加 `--locked` 与 `--profile ci`**（`ci.yml` 中多处 `cargo build --locked --profile ci`），release 阶段再切换至 `release` profile。
- **Clippy 质量门**：`-D clippy::correctness -D clippy::suspicious` 作为失败条件；`cargo audit` 针对 `apps/desktop/src-tauri/Cargo.lock` 与 `apps/desktop/installer/Cargo.lock` 分别执行。
- **Node 运行时不可变性**：`build.mjs` 中的 `resolveNodeVersion` 仅在请求版本等于 `QUALIFICATION_NODE_VERSION` 时才放行，否则会抛错“qualification 使用的 Node runtime 固定为…请通过普通 PR 更新 runtime-config.mjs”，属于显式 enforced 的规则。
- **clean checkout 强制**：`ensureCleanCheckout` 在非 `--allow-dirty` 模式下检查 `git status --porcelain`，若有未提交内容直接拒绝构建。
- **标签必须命中 main**：`release.yml` 中 `if: github.repository == 'Starfie1d1272/Mizar'` 且步骤 `Require main release workflow` 显式抛错 `Release must run from main`。
- **Provenance 绑定**：稳定版（tag 不含 `-`）的 `update-manifest.json` 及所有 `*.zip`/`*.exe` 均使用 `actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8` 进行 attestation；非稳定版跳过。
- **资源包版本独立**：可通过输入 `resource_pack_version` 覆盖应用版本号，最终由 `scripts/asset-packs/cli.mjs` 输出 `official-resource-manifest.json` 并把 archive 的 name/sha256/bytes 写入。
- **构建 profile 受参数控制**：`build.mjs` 解析 `--desktop-profile`，仅接受 `ci` 或 `release` 两个值，否则报 `无效的桌面构建 profile`。
- **标签名长度限制**：`--label` 校验正则 `/^[A-Za-z0-9][A-Za-z0-9.-]{0,39}$/`，最多 40 字符。