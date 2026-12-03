# 依赖维护

包管理器版本以根 `package.json` 的 `packageManager` 为准。云端、本地和 CI 使用同一个精确版本；CI 安装步骤从项目清单读取版本。开发机缺少兼容的 Node 时，pnpm 按 `devEngines.runtime` 下载。

日常安装和 CI 使用 `pnpm install --frozen-lockfile`。拉取代码后先安装，再运行检查。依赖声明或配置与已安装的依赖不一致时，pnpm 会拒绝运行脚本。

有意升级时先运行 `pnpm outdated -r --format json` 检查最新稳定版，再同步修改 catalog 与各包的精确版本声明。运行 `pnpm update -r --include-workspace-root` 生成锁文件，并用 `pnpm audit` 检查漏洞。解析依赖时遵循工作区的 24 小时发布年龄、信任等级和传递依赖来源规则；清理已失效的例外和覆盖项。pnpm 12 的锁文件包含包管理器 bootstrap 和项目依赖两个 YAML document；不要手工删段、排序或在命令退出时恢复旧锁文件。升级包管理器引起的一次格式转换应与升级一起提交。

CI 和 Windows 便携包使用 Node.js 26.14.0，`@types/node` 使用同一主版本。升级便携包运行时需同步更新 [版本和 Windows x64 归档 SHA-256](../../scripts/qualification/runtime-config.mjs)。

验证安装稳定性：保存锁文件 SHA-256，连续执行冻结安装与日常 `pnpm exec` / `pnpm run`，确认哈希不变。需要新增、移除或升级依赖时重新生成锁文件；冻结安装不承担版本更新。

工作区编译顺序由项目清单与 pnpm 原生任务图推导，跨包前置依赖统一在清单声明；规则见[开发验证](development-validation.md#工作区构建图)。

TypeScript 7 用于原生编译/类型检查。TypeScript 6 的最新稳定 API 包通过 `typescript` alias 供旧编译器 API 消费方使用（架构检查、ESLint，RivalHub 还包括 Next.js 配置/构建检查）；这不是应用运行时依赖。迁移这些工具需要明确验证新的 API 和检查覆盖，不能直接替换导致检查失效。

桌面宿主和安装器共用 [Rust 工具链](../../rust-toolchain.toml)，各自提交 `Cargo.lock`。使用 `cargo update --manifest-path` 指向对应的 `Cargo.toml` 更新兼容依赖。Windows CI 使用 `--locked` 编译，`rust-audit` 检查两份锁文件中的 RustSec 公告。

生产网页启停检查使用 Chrome 或 Chromium；需要指定浏览器时，给 `pnpm local-web:production-smoke` 设置 `CHROME_BIN`。
