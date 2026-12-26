# 开发与验证

本文说明本地开发入口、验证分工与测试原则。版本发布与实机验收见[发布流程](release-readiness.md)。

## 本地运行

Node、pnpm 和命令以根 [package.json](../../package.json) 为准。云环境如有 `/workspace/.onboarding/activate.sh` 先 source。

```sh
pnpm install --frozen-lockfile
pnpm build
export GSI_TOKEN=mizar-local-preview   # PowerShell: $env:GSI_TOKEN = "mizar-local-preview"
pnpm dev
```

开发网页为 `http://127.0.0.1:4173/`，Companion 为 `http://127.0.0.1:3000/`；生产构建由 Companion 同时提供网页和协议。

| 路径                      | 用途                   |
| ------------------------- | ---------------------- |
| `/`                       | 准备中心               |
| `/operator/hud`           | HUD 编辑器             |
| `/workspace`              | 浏览器工作台预览       |
| `/operator`               | 制作控制               |
| `/program`、`/program/bp` | HUD 与 BP 播出         |
| `/debug`                  | 运行诊断               |
| `/operator/bp`            | 重定向到 BP 预览工作台 |

## 工作区构建图

工作区由 pnpm 原生任务图调度 `build → ^build`。定向构建使用依赖闭包 `...` 与 `--fail-if-no-match`（如 `pnpm --filter @mizar/companion... --fail-if-no-match run build`）。工作区依赖循环由 pnpm 的 `disallowWorkspaceCycles` 拒绝，源码导入边界由 [ESLint](../../eslint.config.js) 检查。

## 验证层次

**本地默认只跑改动相关的轻量格式（`pnpm format:prettier:check`、`pnpm format:rust:check`）、轻量静态检查（`pnpm exec eslint <改动文件> --max-warnings=0`，避免 `pnpm lint` 触发全量 `build:packages`）与必要定向测试；全量构建、测试、类型检查与 Windows 编译默认交给 CI。**

| 改动面                 | 必要核对                                                                   |
| ---------------------- | -------------------------------------------------------------------------- |
| 文档                   | 链接、被引用标题与当前源码一致                                             |
| 领域逻辑、协议、持久化 | 对应现有测试、类型、ESLint 与 Program 投影隔离检查                   |
| 界面或视觉             | 相关交互与失败状态、`pnpm design:check`                                    |
| 脚本、工具链、CI       | 相关脚本测试与真实入口                                                     |
| 原生宿主、安装、更新   | Windows CI 编译/clippy；真实安装、OBS、CS2 与音画交互需在 Windows 实机验收 |

### 测试职责与独立判定

- 优先复用现有测试，从生产入口验证关键副作用、持久化顺序、恢复与隔离边界。
- 不依赖内部调用顺序写脆弱测试；外部环境（Windows/CS2/OBS）缺失时明确标注未验证范围。

## 操作记录与失败可诊断性审查

关键操作需按「记录 → 保留脱敏原因链 → 持久化 → 可导出」闭环实现，不吞掉错误原因，也不将凭据、令牌或推流密钥写入日志或导出包；详细回传契约见[诊断契约](../reference/diagnostics-delivery.md)。

## CI 检查

常规 CI 由 [CI 工作流](../../.github/workflows/ci.yml) 执行：

```sh
node scripts/ci/tests.mjs scripts
pnpm build
node scripts/ci/tests.mjs product
pnpm typecheck
pnpm format:check   # Prettier、.github/**/*.{yml,yaml} 与两套 Rust workspace 的 cargo fmt --check
pnpm exec eslint . --max-warnings=0
pnpm architecture:check
pnpm design:tokens:verify
pnpm local-web:production-smoke
```

如需核对便携包结构，先生成产品构建输出，再运行 `pnpm qualification:offline`。该命令复用现有构建输出、跳过 Windows Node 下载，并检查应用文件、元数据和说明。Windows 产物验证 `node scripts/qualification/product-smoke.mjs <解包目录>` 经 `Mizar.exe --gsi`，在独立 `MIZAR_STATE_ROOT` 及合成的 `game/csgo/cfg` 内检查旧配置归档、重试不覆盖备份及退出后恢复，不能证明真实 Steam 安装和运行中 GSI 已通过验收。请在空闲的 Windows 测试机执行，避免与正在使用的 3000 端口制播服务冲突。

PR 与 `main` 推送按 [CI 计划](../../scripts/ci/plan.mjs) 的文件差异选择构建任务。纯文档、发布与 PR 元数据工作流、Rust 和 WebInstaller 的独立改动可跳过 JS 构建。跨语言 IPC 和生命周期契约变更同时触发 JS 构建与 Windows Rust 检查。手动运行或无法取得有效差异时执行全量常规检查。`verify-update-recovery.mjs` 通过 `workflow_dispatch`（`update_recovery=true`）显式执行。

发布校验要求指定源码 SHA 在 `main` 上的最新 CI 运行及其 `ci-gate`、`quality`、`build` 和 `native build / Windows` 任务均为 `success`。如果校验失败（包括构建任务为 `skipped`），通过 `ci.yml` 的 `workflow_dispatch` 为该 SHA 运行完整 CI，成功后再重试发布。

## 桌面 IPC 与可靠输出

修改 [ipc_contract.rs](../../apps/desktop/src-tauri/ipc_contract.rs) 后，在 `apps/desktop/src-tauri` 运行 `rustc --edition=2021 ipc_generate.rs` 重新生成绑定，Windows CI 会核对生成的能力清单。

## 样例、重放与来源

真实样例验证使用只读 `pnpm fixtures:*:verify`，生成或同步使用对应 `:generate` / `:sync` 并检查 diff。回放与排练隔离生产检查点和网站快照。
