## 采用的系统/方法

Mizar 未使用任何组件库、Tailwind 或 SCSS/Less 预处理方案，而是采用**纯 CSS Custom Properties + JSON Design Tokens** 的前端样式体系：

- 设计令牌集中以 JSON 定义于 `packages/design-tokens/src/*.tokens.json`。
- 构建期由 Node.js 脚本 `packages/design-tokens/scripts/tokens.mjs` 解析、校验、别名引用与跨层依赖检查，最终编译为单一 `:root` CSS 变量文件 `dist/tokens.css`。
- 业务代码与样式仅通过 `var(--mizar-*)` 引用这些变量，不使用任何原子类或预处理器。

## 关键文件

| 职责 | 路径 |
|---|---|
| 令牌生成器 & 校验器 | `packages/design-tokens/scripts/tokens.mjs` |
| 令牌 schema：基础层 | `packages/design-tokens/src/base.tokens.json` |
| 令牌 schema：语义层 | `packages/design-tokens/src/semantic.tokens.json` |
| 令牌 schema：产品层 | `packages/design-tokens/src/product.tokens.json` |
| 令牌 schema：广播层 | `packages/design-tokens/src/broadcast.tokens.json` |
| 令牌 schema：技术层 | `packages/design-tokens/src/technical.tokens.json` |
| 生成的产物 | `packages/design-tokens/generated/tokens.css`（以及包导出的 `dist/tokens.css`） |
| Web 应用全局样式入口 | `apps/web/src/styles.css` |
| HUD 主题变体切换逻辑 | `packages/hud-view/src/hud-design.ts` |
| HUD 广播材质 CSS | `packages/hud-view/src/broadcast-material.css`、`bp.css`、`gameplay-hud.css`、`program.css`、`stats-insert.css`、`program-scenes.css` |
| LHM Export 应用样式 | `apps/lhm-export/src/style.css` |
| Storybook 配置 | `apps/web/.storybook/main.ts`、`apps/web/.storybook/preview.tsx` |
| Web Vite 构建 | `apps/web/vite.config.ts` |

## 架构与约定

### 分层（layer）设计

`compileTokens` 函数按五层组织令牌：`base` → `semantic` → `product` / `broadcast` / `technical`。每一层在同一个 `document` 根节点下以同名 surface 对象存在。

### 命名空间与取值规则

- 所有令牌值都会编译为 `--mizar-${path.replaceAll('.', '-')}` 形式的 CSS 变量名（例如 `{ semantic }.type.family.body` → `--mizar-type-family-body`）。
- token name 必须符合 `^[a-z0-9]+(?:-[a-z0-9]+)*$`，键前缀 `$` 只允许 `$type`、`$value`、`$description`、`$extensions`、`$deprecated`。
- 已支持的类型：`color`、`dimension`、`duration`、`fontFamily`、`fontWeight`、`number`、`cubicBezier`，且各自有数值范围校验（如 `color` 要求 `{ colorSpace: 'srgb', components: [3], alpha }`，`dimension` 限制单位 `px`/`rem` 等）。
- 非 base 层的令牌必须以 `{name}` 形式**别名**引用其它令牌，禁止硬编码像素/颜色字面量。
- 跨层依赖被显式约束：`base` 只能引用 `base`；`semantic` 可引用 `base`；表面层（product/broadcast/technical）只能引用 `semantic` 或同层。

### 运行期动态令牌

生成脚本维护了 `RUNTIME_COLORS` 白名单，列出可在运行时由宿主（Companion/HUD）注入的值（如 `--mizar-hud-accent`、`--mizar-side-ct`、`--mizar-event-accent` 等），用于战队皮肤、阵营色等场景。

### HUD 广播主题变体

`packages/hud-view/src/hud-design.ts` 从 `@mizar/hud-config` 的 `HUD_BROADCAST_STYLES` 读取可用的广播风格枚举，并以 `'current'` 作为默认回退；实际选择通过 `hudDesignForVariant` 完成，从而将 HUD 配置中的 `variant` 映射到具体 CSS 主题。HUD 相关的所有主题 CSS 集中在 `packages/hud-view/src/*.css`。

### 响应式策略

未发现 `breakpoint()` mixin、Tailwind 断点等框架式做法；样式使用原生 CSS Grid/Flexbox，并通过 CSS `clamp()`（见 `apps/web/src/styles.css` 中的 `font-size: clamp(2.5rem, 8vw, 5rem)`）、`minmax()`、`calc(100dvh - ...)` 实现弹性缩放。

## 约束与约定

- **令牌文件必须为合法 JSONC 但禁用注释与尾逗号**：`parseTree` 调用设置 `allowTrailingComma: false, disallowComments: true`，否则直接抛错（强制来源：`scripts/tokens.mjs` 中 `parseTokenJson`）。
- **不允许重复名称 / 循环引用**：每个 group 内键名唯一；别名解析时以 stack 检测环（强制来源：`walk` 与 `resolveToken`）。
- **同一层内必须用别名而非字面量**：`if (layer !== 'base' && !aliasPattern.test(group.$value)) throw Error(...)` —— 这是编译期强制的硬性约束。
- **surface 根命名固定**：`product`/`broadcast`/`technical` 三个 surface 必须各自独立成顶层 key，且该层内不能出现除自身名字外的顶层 key（`layer: wrong surface root` 错误）。
- **令牌只读、手动生成**：`tokens.css` 头部注释为 `Generated from src/*.tokens.json. Do not edit.`，人工修改会被下次构建覆盖。
- **CSS 不使用 CSS Modules / tailwind / sass / less**：仓库内未发现对应 loader 配置，Vite 仅引入 `@vitejs/plugin-react`，`.css` 即普通 CSS + Custom Properties（验证：`pnpm-lock.yaml` 中 `postcss` 仅来自第三方依赖，未接入 `tailwindcss` 等）。
- **Storybook 扫描 UI 故事的路径固定**：`apps/web/.storybook/main.ts` 的 `stories` 数组限定为 `../src/ui/**/*.stories.*` 与 `../src/patterns/**/*.stories.*`（强制来源：`main.ts` 配置）。