# HUD 视觉与资源管理

<cite>
**本文档引用的文件**
- [document.ts](file://packages/hud-config/src/document.ts)
- [schemas.ts](file://packages/hud-config/src/schemas.ts)
- [constants.ts](file://packages/hud-config/src/constants.ts)
- [widget-descriptor.ts](file://packages/hud-config/src/widget-descriptor.ts)
- [theme-recipe.ts](file://packages/hud-config/src/theme-recipe.ts)
- [preset-pack.ts](file://packages/hud-config/src/preset-pack.ts)
- [resolver.ts](file://packages/hud-config/src/resolver.ts)
- [presets/catalog.ts](file://packages/hud-config/src/presets/catalog.ts)
- [presets/perfectworld.ts](file://packages/hud-config/src/presets/perfectworld.ts)
- [index.ts](file://packages/hud-config/src/index.ts)
- [GameplayHud.tsx](file://packages/hud-view/src/GameplayHud.tsx)
- [BpPresentation.tsx](file://packages/hud-view/src/BpPresentation.tsx)
- [ProgramView.tsx](file://packages/hud-view/src/ProgramView.tsx)
- [contract.ts](file://apps/companion/src/resource-store/contract.ts)
- [store.ts](file://apps/companion/src/resource-store/store.ts)
- [files.ts](file://apps/companion/src/resource-store/files.ts)
- [recovery.ts](file://apps/companion/src/resource-store/recovery.ts)
- [runtime.ts](file://apps/companion/src/resource-store/runtime.ts)
- [tokens.mjs](file://packages/design-tokens/scripts/tokens.mjs)
- [package.json](file://packages/design-tokens/package.json)
- [perfectworld.mizar-hud.json](file://docs/examples/perfectworld.mizar-hud.json)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介
本文档系统性记录 Mizar 项目中 HUD（游戏画面叠加层）的视觉系统与资源管理技术设计。重点说明以下三部分：
- HUD 配置描述模型：`hud-config` 包以 `document.ts` 为顶层模型，通过 `widget-descriptor.ts`、`theme-recipe.ts`、`preset-pack.ts`、`schemas.ts` 描述五个预设（ESL/EWC/IEM/PerfectWorld/default）。
- HUD 渲染消费层：`hud-view` 包中的 `GameplayHud.tsx`、`BpPresentation.tsx`、`ProgramView.tsx` 如何消费配置并渲染界面。
- 资源管理与主题变量系统：`resource-store` 以 `contract.ts` 定义契约、`store.ts` 缓存 `runtime.ts` 暴露的 API、`files.ts` 处理磁盘读写与 `recovery.ts` 恢复路径；`design-tokens` 将 tokens JSON 编译为 CSS。

文档同时给出真实示例链路——从加载 `perfectworld.mizar-hud.json` 到解析、生成 WidgetDescriptor、最终渲染——并在高密集度渲染场景下讨论防抖、diff 更新、WebGL Radar 注意事项、资源包打包与热更新策略，以及主题变量缺失导致的样式异常排查方法。

## 项目结构
HUD 视觉系统横跨三个关键包，外加一个资源存储子系统：

```mermaid
graph TB
    subgraph "hud-config"
        DOC["document.ts<br/>顶层文档模型"]
        SCH["schemas.ts<br/>Zod Schema 集合"]
        WDESC["widget-descriptor.ts<br/>Widget 描述符注册"]
        TREC["theme-recipe.ts<br/>主题配方解析"]
        PPACK["preset-pack.ts<br/>预设包导入导出"]
        RES["resolver.ts<br/>配置解析入口"]
        CATALOG["presets/catalog.ts<br/>广播风格目录"]
        PW["presets/perfectworld.ts<br/>PerfectWorld 风格"]
        CONST["constants.ts<br/>常量与枚举"]
    end

    subgraph "hud-view"
        PV["ProgramView.tsx<br/>多形态入口"]
        GH["GameplayHud.tsx<br/>比赛画面 HUD"]
        BP["BpPresentation.tsx<br/>地图禁选动画呈现"]
    end

    subgraph "resource-store"
        CRT["contract.ts<br/>API 契约"]
        STORE["store.ts<br/>状态机与文件系统"]
        FILES["files.ts<br/>安全 IO / Range"]
        REC["recovery.ts<br/>恢复路径"]
        RT["runtime.ts<br/>运行时装配"]
    end

    subgraph "design-tokens"
        TOKENS["scripts/tokens.mjs<br/>JSON → CSS 编译器"]
    end

    DOC --> SCH
    DOC --> WDESC
    DOC --> RES
    RES --> TREC
    RES --> PPACK
    RES --> CATALOG
    CATALOG --> CONST
    GH --> RES
    PV --> GH
    PV --> BP
    STORE --> FILES
    STORE --> CRT
    RT --> STORE
    RT --> REC
    TOKENS --> GH
```

**图示来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [presets/catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)
- [presets/perfectworld.ts:1-61](file://packages/hud-config/src/presets/perfectworld.ts#L1-L61)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [BpPresentation.tsx:1-303](file://packages/hud-view/src/BpPresentation.tsx#L1-L303)
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)
- [contract.ts:1-34](file://apps/companion/src/resource-store/contract.ts#L1-L34)
- [store.ts:1-406](file://apps/companion/src/resource-store/store.ts#L1-L406)
- [files.ts:1-239](file://apps/companion/src/resource-store/files.ts#L1-L239)
- [recovery.ts:1-43](file://apps/companion/src/resource-store/recovery.ts#L1-L43)
- [runtime.ts:1-127](file://apps/companion/src/resource-store/runtime.ts#L1-L127)
- [tokens.mjs:1-275](file://packages/design-tokens/scripts/tokens.mjs#L1-L275)

**章节来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)

## 核心组件

### HUD 配置顶层模型（document.ts）
`document.ts` 是整个 HUD 配置的入口，负责：
- 校验自定义布局、外观、预设的 id 唯一性，禁止使用 `builtin:` 前缀。
- 合并内置布局与主题到 `Map`，便于按 id 查找。
- 解析 `customPresets`，并对每个预设做引用校验（布局是否存在、主题是否存在）。
- 处理 `activePreset` 两种模式：`builtin` 直用内置预设 id；`custom` 要求携带 `snapshot` 快照并校验一致性。
- 返回标准化后的文档对象，仅保留非 `builtin:` 的自定义资源数组。

该函数对外暴露 `parseHudConfigDocument` 与 `createDefaultHudConfigDocument`。

**章节来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)

### Schema 与类型契约（schemas.ts）
`schemas.ts` 集中定义所有 HUD 配置的 Zod 校验规则，包括：
- 基本约束：`finiteNumber`、`resourceNameSchema`（名称非空且≤80 Unicode 字符）、`hexColorSchema`（必须为 #RRGGBB）、`unitIntervalSchema`（透明度 0~1）、`radiusSchema`（圆角 0~128）。
- 布局 schema：`hudLayoutSchema`，包含 `schemaVersion`、`id`、`name`、`widgets`。
- 外观 schema：`hudThemeSchema`，含面板风格、圆角风格、配色等。
- Widget 设置外层 schema：`hudWidgetSettingsSchema`（variant + settings），内部由各 widget descriptor 严格解析。
- 预设 schema：`hudPresetSchema`。
- 已解析主题 schema：`hudResolvedThemeSchema`（语义颜色、surface、半径、字体族）。
- 已解析预设 schema：`hudResolvedPresetSchema`（包含布局、主题、widgets）。
- active preset 判别 union：`builtin` vs `custom`。

**章节来源**
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)

### Widget 描述符注册（widget-descriptor.ts）
`defineHudWidgetDescriptor` 是框架无关的注册接缝（registry seam），用于声明式地注册一个新的 HUD widget。其校验逻辑非常严谨：
- 检查 `supportedVariants` 无重复，且 `defaultVariant` 属于其中。
- 要求 `settingsSchemaByVariant`、`defaultSettingsByVariant`、`variantLabels`、`dimensionsByVariant` 四者 variant 集合一致。
- 对每个 variant 的尺寸做范围校验（>0、≤画布宽高）。
- 校验每个 variant 的 defaults 是否“完整”（经 canonicalJson 序列化后保持不变）。
- 逐项校验 editorControls：path 唯一、与 setting 类型一致、options 合法、默认值存在。

返回的对象附带 `validateSettings(value)`，在运行时对传入的设置进行 strict 解析，确保 variant 合法性并抛出明确错误。

**章节来源**
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)

### 主题配方解析（theme-recipe.ts）
`theme-recipe.ts` 将用户/预设的 `HudTheme` 扩展为运行期可用的 `HudResolvedTheme`：
- 以 `recipe` id 在注册表中查找配方，找不到则回退 `DEFAULT_THEME_RECIPE`。
- 克隆 `theme`，再基于 recipe 生成 `semantic.colors`、`semantic.surface`、`semantic.radius`、`semantic.fontFamily`。

**章节来源**
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)

### 预设包（preset-pack.ts）
`preset-pack.ts` 实现可移植的预设作者资产格式（不包含激活快照与 gameplay 数据）：
- 字段校验使用 `z.strictObject`，限定 `format`、`formatVersion`、`preset`、`layout`、`theme`。
- 限制字节上限：256 KiB，超出即抛错。
- 校验 layout/theme 引用一致，并通过 `resolveHudVariantLayout` 把 layout 与 widgets 结合产出可变布局。
- 提供 `instantiateHudPresetPack` 在激活时重设 id/name 并重新建立 `layoutId`、`themeId` 引用。

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)

### 解析器与内置预设（resolver.ts、builtins.ts）
`resolver.ts` 暴露解析主流程：
- `resolveHudPreset(preset, layout, theme)` 解析三件套并产出 `HudResolvedPreset`。
- `resolveActiveHudPreset(document)` 根据 `activePreset.kind` 选择定制快照或内置预设。
- `getBuiltinResolvedPreset(id)` 从内置表查对应 preset + theme + layout 并解析。

内置预设通过 `constants.ts` 中的 `BUILTIN_PRESET_IDS`、`HUD_BROADCAST_STYLES` 与 `presets/catalog.ts` 中的 `HUD_BROADCAST_STYLE_CATALOG` 组合而成，涵盖 EWC、IEM、PerfectWorld、ESL 四种广播风格及默认内置预设。

**章节来源**
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [constants.ts:1-51](file://packages/hud-config/src/constants.ts#L1-L51)
- [presets/catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)

### PerfectWorld 预设（presets/perfectworld.ts）
`presets/perfectworld.ts` 定义了 PerfectWorld 风格的完整广播样式定义，包括：
- `label`、`showTeamName`。
- `widgetDimensions` 覆盖 round-history、top-score-bar、focused-player。
- `recipe`：继承 DEFAULT_THEME_RECUPE，重写 id、colors（侧队色、成功、炸弹、拆弹）、surfaces（solid/standard/light 三种不透明度与边框）。
- `layout`：给出上海布局中各 widget 的定位锚点与偏移，包括 radar、team-ct-rail、team-t-rail、series-strip、series-overview、focused-player 等。

**章节来源**
- [presets/perfectworld.ts:1-61](file://packages/hud-config/src/presets/perfectworld.ts#L1-L61)

## 架构总览
HUD 的配置到渲染链路可以抽象为「配置 → 解析 → 描述符 → 渲染」四层。

```mermaid
flowchart TD
    A["Mizar HUD JSON 配置"] --> B["parseHudPresetPack / parseHudConfigDocument"]
    B --> C["resolveHudPreset / resolveActiveHudPreset"]
    C --> D["HudResolvedPreset（语义化主题 + 布局 + widgets）"]
    D --> E["GameplayHud.tsx<br/>读取 HUD_WIDGET_REGISTRY 逐个实例化"]
    E --> F["Radar 专用分支（radar source）"]
    E --> G["program 源 widget（React renderer）"]
    D --> H["BpPresentation.tsx / ProgramSceneView"]
```

**图示来源**
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [BpPresentation.tsx:1-303](file://packages/hud-view/src/BpPresentation.tsx#L1-L303)

## 详细组件分析

### GameplayHud.tsx：HUD 渲染编排
`GameplayHud.tsx` 是 HUD 的主渲染编排器，核心职责：
- 通过 `themeStyle(resolvedPreset.theme, accentColor)` 计算根节点 CSS 变量，注入语义颜色、表面色、圆角、字体族等，直接消费 `resolvedPreset.theme.semantic.*`。
- 依据 `programFresh` 信号与雷达可用性决定是否直接返回 null，避免无效渲染。
- 构造 `widgetLayouts`：遍历 `HUD_WIDGET_REGISTRY`，为每个可见 widget 计算 placement box、查询 renderer entry、决定 design 变体。当雷达处于紧凑模式且未显式编辑放置时，调整 radar 位置。
- 根据 `overlays.pause.visual` 与 score variant 计算 design。
- 若处于暂停/加时阶段且满足条件，直接渲染 `BroadcastPause` 覆盖全屏。
- 正常路径下渲染 `AssetFonts`、可选固定聊天、自动聊天，以及全部 widget 列表。每个 widget 渲染容器上标记 `data-hud-design`、`data-hud-widget`、`data-renderer-availability` 属性，并基于 presentation boundary key 作为 React key，从而支持 diff 更新。

特别注意代码中对 Radar 的处理：`rendererEntry.source === 'radar'` 时使用 `staticFrame`、`radarSource`、`radarSnapshot` 等非 program 参数，而 `program` 源 widget 需要 `snapshot`、`presentationRevision`、`chatEnabled`、`widgetId` 等。

**章节来源**
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)

### BpPresentation.tsx：地图禁选（BP）演示
`BpPresentation.tsx` 负责地图禁选阶段的动画与内容展示：
- 提供 `TeamLogo`，在图片加载失败时回退显示队伍名首字母，并使用 canvas 尝试探测透明 PNG，避免跨域导致不可见却未被捕获的情况。
- 提供 `CompactMapArt`，配合 `getMapThumbnail` 与 `useAssetUrl` 展示地图缩略图，失败显示占位文本。
- 提供 `BpCompactPresentation`（紧凑型）与 `BpPresentation`（全屏型），两者共用 `ProgramCanvas` 和 `BroadcastArc`，并基于 `snapshot.state`、`revealedCount`、`projection.steps` 等驱动动画状态。
- 紧凑版与全屏版均设置 `data-state`、`data-animate` 等 data 属性供 CSS 层差异化表现。

**章节来源**
- [BpPresentation.tsx:1-303](file://packages/hud-view/src/BpPresentation.tsx#L1-L303)

### ProgramView.tsx：多形态统一入口
`ProgramView.tsx` 是一个轻量的分发组件：
- 接受联合类型 `ProgramViewProps`，区分 `kind: 'hud'`、`kind: 'scene'`、`kind: 'bp'` 三种模式。
- 始终包裹 `AssetProvider`，将 asset URL 解析器注入子树。
- 内部委托 `ProgramViewContent` 完成路由分发：hud 模式交给 `GameplayHud`，scene 模式交给 `ProgramSceneView`，bp 模式根据 `compact` 在 `BpCompactPresentation` 与 `BpPresentation` 之间切换。

这种设计使得调用方无需关心具体渲染细节，只需提供投影数据和配置即可。

**章节来源**
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)

### resource-store 契约与缓存（contract.ts、store.ts、runtime.ts）
`contract.ts` 定义了资源系统的公共契约：
- `ResourcePhase`：`missing | downloading | verifying | ready | failed` 五种阶段。
- `ResourceStatus`：记录 packId、phase、已下载字节、活跃版本与 sha256、失败原因。
- `PrepareOfficialResource`：外部实现准备官方资源的异步接口，回调进度。
- `StoreOptions`：root、诊断回调、`activateWhenSafe` 钩子。
- `ResourceStoreError`：带 code 与 totalBytes 的错误类型。

`store.ts` 实现了 `ResourceStore` 类，是资源管理的核心状态机：
- 私有字段维护 root、packRoot、stagingRoot、pointerPath、pendingPath，以及 pendingPointer、activeDirectory、status 等状态。
- `defaultResourceRoot()` 返回平台相关目录（Windows 下读 LOCALAPPDATA，其余 XDG_DATA_HOME 或 ~/.local/share）。
- `open()` 初始化目录、清理暂存区、恢复指针、修剪无用目录。
- `restore()` 优先恢复 pending pointer，再恢复 current pointer；指针内容需校验版本格式与目录有效。
- `repair()` 是核心更新流程：进入 `downloading` → 调用 prepare 写入暂存目录 → 校验 version/sha256/manifestDigest → 进入 `verifying` → 目标目录命名冲突处理 → rename 原子提交 → 可选择走 `activateWhenSafe` 钩子（失败时回写 pending.json 并抛出 `resource_activation_deferred`）→ 最终 prune。
- `activatePending()` 在稍后时间激活挂起版本。
- `assertFile` / `read` / `verifyExact` / `list` / `close` 等辅助 API。

`runtime.ts` 负责将 ResourceStore 挂载到 Fastify 应用：
- `registerResourceRuntime` 通过 `app.decorate('getResourceStore', ...)` 注入 store 访问器，并在 `onReady` 钩子打开 store。
- 若在启动时发现当前缓存版本与 manifest 不一致，且处于 core 模式，则自动触发 `repair`；失败时只 log warn，不阻断启动。
- 提供 `registerCompanionStaticWeb` 将官方 web 资源映射为静态访问。

**章节来源**
- [contract.ts:1-34](file://apps/companion/src/resource-store/contract.ts#L1-L34)
- [store.ts:1-406](file://apps/companion/src/resource-store/store.ts#L1-L406)
- [runtime.ts:1-127](file://apps/companion/src/resource-store/runtime.ts#L1-L127)

### files.ts：安全的磁盘读写与 Range 支持
`files.ts` 提供底层安全文件操作：
- `limits`：全局配额（文件数 4096、总量 512MiB、单文件 128MiB、pointer 16KiB）。
- `contentType(path)`：根据后缀推断 MIME，非法后缀抛错。
- `checkPath(path)`：拒绝反斜杠、冒号、非法文件名片段、系统设备名。
- `safePath(root, relative)`：双重防护（规范路径 + realpath）防止目录穿越。
- `ensureDirectory`、`readJson`、`atomicJson`：只读/写入指针文件（JSON）并确保原子性与大小限额。
- `assertRangeFile` / `readRangeFile`：解析 HTTP Range 头、返回流，并对 `bytes=...` 语法做强校验。

这些能力共同构成了资源包的可靠 I/O 基座。

**章节来源**
- [files.ts:1-239](file://apps/companion/src/resource-store/files.ts#L1-L239)

### recovery.ts：恢复路径与 Web 资源识别
`recovery.ts` 提供官方资源恢复路径：
- `prepareCurrentResource(manifest)` 返回 `PrepareOfficialResource` 实现，内部调用 `fetchOfficialResource`，下载结束后逐文件写出到目标目录，并返回版本、sha256、manifestDigest。
- `isOfficialWebResource(path)` 判断路径是否属于 replay fixtures 或 epl-s24 fixture-media，以便在静态 Host 中分流。

**章节来源**
- [recovery.ts:1-43](file://apps/companion/src/resource-store/recovery.ts#L1-L43)

### design-tokens：JSON → CSS 编译
`design-tokens` 包将 tokens JSON 编译为 CSS 变量：
- `scripts/tokens.mjs` 提供 `parseTokenJson`、`validateValue`、`compileTokens`，支持 base/semantic/product/broadcast/technical 五层文档，解析 `$type`、`$value`、`$description`、`$extensions`、`$deprecated`，并进行别名解析与层级依赖校验（base → semantic 单向依赖，同层别名允许、跨层不允许）。
- 生成输出形如 `--mizar-<path>` 的 CSS 变量，并通过 `RUNTIME_COLORS` 白名单声明哪些变量会在运行期由 host 动态写入。
- `package.json` 声明构建脚本：`build` 执行编译、`typecheck` 执行校验。

**章节来源**
- [tokens.mjs:1-275](file://packages/design-tokens/scripts/tokens.mjs#L1-L275)
- [package.json:1-16](file://packages/design-tokens/package.json#L1-L16)

## 真实示例：加载 perfectworld.mizar-hud.json → 解析 → 生成 WidgetDescriptor → 渲染
以下以仓库提供的示例配置文件为例，串讲从文件到界面的完整链路。

**步骤 1：载入预设包**
- 从 `docs/examples/perfectworld.mizar-hud.json` 中读取文本，`preset-pack.ts` 的 `readHudPresetPack` 先做字节长度校验（≤256 KiB），再用 `JSON.parse` + `z` schema 校验 format/formatVersion/preset/layout/theme，随后依次 `parseHudPreset` 与 `parseHudLayout`，最后校验 `layout.id === preset.layoutId` 与 `theme.id === preset.themeId`，并以 `resolveHudVariantLayout(layout, preset.widgets)` 生成可变布局。

**步骤 2：组装文档与解析预设**
- 上层将预设包结果写入 HUD 文档（或通过 `resolveActiveHudPreset` 直接取得已解析的 `HudResolvedPreset`），其中包含语义化的主题（semantic colors、surface、radius、fontFamily）、布局与 widgets。

**步骤 3：渲染消耗配置**
- `GameplayHud.tsx` 接收 `resolvedPreset`，调用 `themeStyle` 计算 CSS 变量，并遍历 `HUD_WIDGET_REGISTRY` 生成 `widgetLayouts`。
- 对每个 widget，根据 `descriptor.rendererAvailability` 决定是 program 源（React 组件）还是 radar 源（WebGL/Radar），分别传入不同 props。
- Radar 走 compact 分支时调整 top 坐标，保证与 series-strip 不重叠。

```mermaid
sequenceDiagram
    participant Loader as "调用方"
    participant Pack as "preset-pack.ts"
    participant Resolver as "resolver.ts"
    participant View as "GameplayHud.tsx"
    participant Token as "design-tokens"

    Loader->>Pack: readHudPresetPack(text)
    Pack-->>Loader: HudPresetPack
    Loader->>Resolver: resolveActiveHudPreset(document)
    Resolver-->>Loader: HudResolvedPreset
    View->>Resolver: resolvedPreset (theme/layout/widgets)
    View->>View: themeStyle(resolvedPreset.theme)
    View->>View: 遍历 HUD_WIDGET_REGISTRY 生成 widgetLayouts
    View-->>Loader: 渲染 JSX 与 CSS 变量
    Token-->>View: CSS 变量 (via style 注入)
```

**图示来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)

## 依赖关系分析
HUD 配置包内部与视图包之间存在清晰的单向依赖，资源子系统与运行时通过契约解耦：

```mermaid
graph LR
    S["schemas.ts"] --> D["document.ts"]
    D --> R["resolver.ts"]
    W["widget-descriptor.ts"] --> R
    T["theme-recipe.ts"] --> R
    P["preset-pack.ts"] --> R
    C["presets/catalog.ts"] --> R
    R --> V["GameplayHud.tsx"]
    BPV["BpPresentation.tsx"] --> V
    PV["ProgramView.tsx"] --> V
    CON["contract.ts"] --> ST["store.ts"]
    ST --> FL["files.ts"]
    ST --> RC["recovery.ts"]
    RT["runtime.ts"] --> ST
    TK["design-tokens scripts/tokens.mjs"] --> V
```

**图示来源**
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [contract.ts:1-34](file://apps/companion/src/resource-store/contract.ts#L1-L34)
- [store.ts:1-406](file://apps/companion/src/resource-store/store.ts#L1-L406)
- [runtime.ts:1-127](file://apps/companion/src/resource-store/runtime.ts#L1-L127)

**章节来源**
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)

## 性能考量
在高密集度 HUD 渲染场景下，以下几个优化点尤为重要：

1. **防抖（debounce）**
   - HUD 配置变更、预设切换、窗口尺寸变化都会触发大量重渲染。建议对高频事件（如鼠标移动、拖拽放置、键盘输入）做防抖处理，避免每帧重建 `widgetLayouts` 与主题样式对象。
   - `GameplayHud.tsx` 内已通过 `useMemo` 缓存 `rootThemeStyle`、`rootAssetStyle`、`rootStyle`、`score.showTimeoutFromSettings`、`widgetLayouts`，这是减少不必要 recompute 的关键。

2. **diff 更新**
   - 每个 widget 容器使用 `${descriptor.id}:${presentationBoundaryKey(snapshot, undefined)}` 或 `'radar'` 作为 React key，使得 snapshot 变更时能复用已挂载组件，只在必要子树做 diff。
   - `presentationBoundaryKey` 是关键：它决定了哪些 snapshot 字段的变更会触发 widget 级别重渲染，而非整棵 HUD 树重渲染。

3. **WebGL Radar 渲染注意事项**
   - Radar 走独立的 `radar` renderer 分支，需要 `staticFrame`、`radarSource`、`radarSnapshot` 而非 program snapshot。因此应避免在每次 update 中重新创建 Radar 对象的内存引用，否则会导致 WebGL 纹理/上下文抖动。
   - Radar 在紧凑模式下会被移动到 `series-strip` 的 top 位置，这会影响布局计算，需注意不要在该布局下重复插入 Radar。

4. **CSS 变量与主题变量缺失**
   - `themeStyle` 将 `resolvedPreset.theme.semantic.*` 映射为 CSS 变量。如果主题配方缺失某个语义字段（例如 `objectiveBomb`），浏览器会出现未定义变量的降级渲染（通常回到默认值或透明）。
   - `design-tokens` 的 `compileTokens` 会生成 `--mizar-*` 变量，但运行期仍需在 `GameplayHud.tsx` 注入实际值。若两者不一致，就会出现“CSS 中有变量定义但值为空”的现象。

5. **资源包体积与解压开销**
   - `preset-pack.ts` 强制 ≤256 KiB，避免一次性拉取过大文件。
   - `files.ts` 中 `limits.fileBytes = 128 * 1024 * 1024`、`totalBytes = 512 MiB`、`files = 4096` 保护磁盘空间不被耗尽。
   - `store.ts` 的 `pruneUnusedDirectories` 会在修复成功后清理旧目录，避免残留占用。

**章节来源**
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [tokens.mjs:1-275](file://packages/design-tokens/scripts/tokens.mjs#L1-L275)
- [files.ts:1-239](file://apps/companion/src/resource-store/files.ts#L1-L239)
- [store.ts:1-406](file://apps/companion/src/resource-store/store.ts#L1-L406)
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)

## 故障排查指南

### 主题变量缺失导致的样式异常
现象：HUD 某些区域颜色不正确或完全透明，控制台无明显报错。

排查要点：
1. **确认 semantic 字段完整**：`schemas.ts` 中 `hudResolvedThemeSchema` 要求 `semantic.colors`（textPrimary/textMuted/sideCt/sideT/stateDanger/stateWarning/stateSuccess/stateUnknown/objectiveBomb/objectiveDefuse）、`semantic.surface`（primary/strong/opacity/borderOpacity）、`semantic.radius`（sm/md/lg）、`semantic.fontFamily`（只能是 'Inter'）。任一缺失都会导致解析失败。
2. **确认 recipe 映射正确**：`theme-recipe.ts` 通过 `theme.recipe` 在 `HUD_THEME_RECIPE_REGISTRY` 中查找配方，找不到退回 `DEFAULT_THEME_RECIPE`。如果自定义主题的 recipe id 拼写错误，会导致拿到默认配色而非预期品牌色。
3. **确认 CSS 变量注入链**：`GameplayHud.tsx` 的 `themeStyle` 会把语义字段写入根元素 `style`。若 `resolvedPreset.theme.brandColor` 为空，accentColor 回退到 `brandColor` 本身；若 `brandColor` 也无效，则可能整体色调异常。
4. **确认 design-tokens 已编译**：`design-tokens/package.json` 的 `build` 脚本生成 `dist/tokens.css`。若未执行 build，样式文件中缺少 `--mizar-*` 变量。
5. **校验 JSON 中的 hexColor 格式**：`schemas.ts` 的 `hexColorSchema` 严格要求 `#RRGGBB` 且会自动 lowerCase。传入 `#FFAA00` 这类大写会被接受，但若漏掉 `#` 则抛错。

**章节来源**
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [package.json:1-16](file://packages/design-tokens/package.json#L1-L16)

### 资源库 unavailable / 版本不匹配
现象：启动日志出现“官方素材缓存不可用；保留原 Full 资源路径”。

排查要点：
1. **检查 `current.json` 指针**：`store.ts` 的 `restore()` 会读取 `current.json`，若指针无效（版本号/SHA 不符或目录不存在）会进入 `missing`。
2. **查看 pending 恢复**：`restore()` 会先尝试恢复 `pending.json`；若对应目录不在，清除 pending。
3. **检查 `activateWhenSafe` 是否放行**：`repair()` 中可通过 `activateWhenSafe` 延迟激活，未放行会写回 `pending.json` 并抛出 `resource_activation_deferred`。此时应调用 `activatePending()`。
4. **诊断回调**：`runtime.ts` 将 store 的诊断回调映射到 app 日志（warn/error），可通过日志定位错误码（`resource_descriptor_invalid`、`resource_pointer_invalid` 等）。
5. **core 模式自动准备**：若配置了 `manifest` 且为 core 模式，启动时会主动 `repair`；失败仅告警不影响启动。

**章节来源**
- [store.ts:1-406](file://apps/companion/src/resource-store/store.ts#L1-L406)
- [runtime.ts:1-127](file://apps/companion/src/resource-store/runtime.ts#L1-L127)

### 预设包校验失败
现象：解析时报错“预设文件不能超过 256 KiB”、“预设文件中的布局或外观引用不一致”。

排查要点：
1. 文件大小不超过 `HUD_PRESET_PACK_MAX_BYTES`。
2. `preset.layoutId` 必须等于 `layout.id`，`preset.themeId` 必须等于 `theme.id`。
3. `instantiateHudPresetPack` 会为新实例重新生成 id 并重新关联 `layoutId`、`themeId`。

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)

## 结论
本项目的 HUD 视觉系统与资源管理通过清晰的层次划分实现了高度可扩展与可验证的设计：

- **hud-config** 以 `document.ts` 为顶层模型、`schemas.ts` 为强校验边界、`widget-descriptor.ts` 为插件式扩展点、`theme-recipe.ts` 为主题配方体系、`preset-pack.ts` 为可移植资产格式，支撑 ESL/EWC/IEM/PerfectWorld/default 五套预设的描述与解析。
- **hud-view** 的 `GameplayHud.tsx`、`BpPresentation.tsx`、`ProgramView.tsx` 以极简分发包的方式消费配置，通过 `themeStyle` 注入语义 CSS 变量、通过 `widgetLayouts` 编排布局、通过 `data-*` 与 React key 保障 diff 更新效率。
- **resource-store** 以 `contract.ts` 定义契约，`store.ts` 实现版本/指针/暂存区的状态机，`files.ts` 保证路径安全、配额与 Range 支持，`recovery.ts` 对接官方资源恢复，`runtime.ts` 将这些能力接入 Fastify 运行时并提供 `activateWhenSafe` 钩子。
- **design-tokens** 以 JSON 分层文档驱动 CSS 变量生成，`RUNTIME_COLORS` 白名单确保运行期变量不被破坏。

这套体系的工程价值在于：**类型即契约、校验即安全、配方即可组合**。对于高密集度的 HUD 渲染，防抖与 diff 更新减少了不必要的重排，资源包的严格限额与指针机制保证了稳定性与可恢复性，主题变量的强约束则大幅降低了“变量缺失”这类隐性缺陷的发生率。