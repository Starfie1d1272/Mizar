## 总体方案

本仓库是一个基于 **pnpm Workspaces** 的 TypeScript/Node.js Monorepo，同时包含 Rust/Tauri 桌面端（`apps/desktop/src-tauri`、`apps/desktop/installer`），因此依赖管理分为两套工具链：

- **JS/TS 侧**：pnpm v12.26.0（由根 `package.json` 的 `packageManager` 字段锁定，`engines.pnpm` 限定 12.x），配合 `pnpm-lock.yaml` 生成确定性安装；公共依赖集中收敛到 pnpm 12 引入的 **`catalog:`** 机制（`pnpm-workspace.yaml` 中声明）。
- **Rust 侧**：Cargo/Cargo.lock（位于 `apps/desktop/src-tauri/` 和 `apps/desktop/installer/`），通过根级 `rust-toolchain.toml` 指定版本。

## 关键文件

| 文件 | 作用 |
| --- | --- |
| `pnpm-workspace.yaml` | 工作区包扫描（`apps/*`、`packages/*`）、`catalog` 版本基线、`overrides`、安全策略、任务拓扑约束 |
| `package.json` | 根工作区元信息、Node/pnpm 版本锁定（`engines` + `devEngines.runtime`）、统一脚本入口 |
| `pnpm-lock.yaml` | pnpm 确定性锁定文件（未展开） |
| `renovate.json` | 依赖更新机器人配置，继承远端 `github>Starfie1d1272/.github` |
| `rust-toolchain.toml` | 固定 Rust toolchain 版本 |
| `apps/*/package.json`、`packages/*/package.json` | 各包的私有 npm 发布名（如 `@mizar/core`、`@mizar/protocol` 等），内部依赖以相对路径或协议引用声明 |
| `apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/installer/Cargo.toml` | Rust 依赖声明，配套 `Cargo.lock` |

## 约定与模式

1. **集中版本基线**：根 `pnpm-workspace.yaml` 的 `catalog` 段统一管理高频依赖（如 `typescript`、`vitest`、`zod`、`fastify`、`prettier`、`eslint` 等），在子包中以 `"version": "catalog:"` 表示“从 catalog 取”，避免版本号散落。
2. **强制去重与安全加固**：
   - `blockExoticSubdeps: true` 禁止 exotic 子依赖。
   - `verifyDepsBeforeRun: error` 在运行前校验依赖完整性。
   - `trustPolicy: no-downgrade` 拒绝降级。
   - `minimumReleaseAge: 1440` 对新增依赖施加 1440 分钟的冷却期。
   - `disallowWorkspaceCycles: true` 禁止工作区间环依赖。
   - `catalog.minimumReleaseAgeExcludePrune` / `exclude` 对 `@cs2-toolkit/*` 豁免冷却期。
3. **覆盖与补丁**：`overrides` 中显式覆盖了受 CVE 影响的 `ws`、`glob`，以及 `miniflare` 派生的 `undici`、`sharp`；并启用 `esbuild`、`workerd` 作为允许构建器。该文件注释解释了具体安全原因（如 `GHSA-37g9-w4hg-h9qr`、`GHSA-2m5v-pch6-74hx` 等）。 
4. **任务执行拓扑**：`tasks.build.dependsOn: ['^build']`、`tasks.typecheck.dependsOn: ['^build']`、`tasks.consumer:typecheck.dependsOn: ['build']`，保证所有包在类型检查前完成构建，并通过 `pnpm -r run build`、`pnpm --filter './packages/*...'` 在根脚本中触发。
5. **版本升级自动化**：根 `renovate.json` 将配置外迁至远端 GitHub repo（`extends: ["github>Starfie1d1272/.github"]`），本地仅保留 schema 引用；Renovate 负责扫描全部 `package.json` 与 `Cargo.toml`，生成 PR。
6. **Rust 侧独立管理**：Rust 依赖不经过 pnpm，由各子 crate 的 `Cargo.toml` 声明，Lockfile 随源码提交；格式检查通过根脚本 `format:rust` 调用 `cargo fmt` 完成。
7. **开发环境版本锁定**：根 `package.json` 的 `engines` 要求 Node `26.x` / pnpm `12.x`；`devEngines.runtime.onFail: "download"` 允许 pnpm 自动下载兼容版 Node；`@typescript/native` 通过 `catalog:` 指向 `npm:@typescript/typescript6@6.0.2`，表明 TS 工具采用 native 二进制分发。
8. **包内导出契约**：各库包用 `exports` 映射子路径（如 `@mizar/core` 下的 `./runtime`、`./telemetry`、`./game-events` 等），对外只暴露稳定子模块，这是 JS 侧模块边界的声明式契约。

## 约束（有明确来源）

- 必须使用 pnpm（`packageManager: "pnpm@12.26.0"`）；Node 版本被 `engines` 限定为 `26.x`。
- 公共依赖必须走 `catalog:`，不允许在子包中写死版本。（约束点来源：`pnpm-workspace.yaml` 中 `catalog` 段的集中 + 各子包 `"version": "catalog:"` 用法）
- 禁止工作区间循环依赖、禁止 downgrade、运行前校验依赖、exotic 子依赖被 block。
- 新引入依赖需满足 `minimumReleaseAge: 1440`（`@cs2-toolkit/*` 除外）。
- 已知的 `ws`、`glob`、`miniflare` 派生依赖版本覆盖不可省略（这些覆盖带有明确的 CVE 说明注释）。
- 依赖更新通过 Renovate 管理，配置托管于 `github>Starfie1d1272/.github`，不在本地硬编码策略。

## 结论

依赖管理的核心是 **pnpm workspaces + catalog**，辅以强安全策略（`trustPolicy`、`blockExoticSubdeps`、`verifyDepsBeforeRun`）、`overrides` 补丁以及远端 Renovate 驱动的版本升级；Rust 部分则保持独立的 Cargo 体系，两者由根级统一脚本协调。