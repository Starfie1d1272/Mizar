# HUD 配置描述与视图渲染

<cite>
**本文档引用的文件**
- [document.ts](file://packages/hud-config/src/document.ts)
- [types.ts](file://packages/hud-config/src/types.ts)
- [schemas.ts](file://packages/hud-config/src/schemas.ts)
- [constants.ts](file://packages/hud-config/src/constants.ts)
- [resolver.ts](file://packages/hud-config/src/resolver.ts)
- [validation.ts](file://packages/hud-config/src/validation.ts)
- [widget-descriptor.ts](file://packages/hud-config/src/widget-descriptor.ts)
- [theme-recipe.ts](file://packages/hud-config/src/theme-recipe.ts)
- [preset-pack.ts](file://packages/hud-config/src/preset-pack.ts)
- [variant-layout.ts](file://packages/hud-config/src/variant-layout.ts)
- [builtins.ts](file://packages/hud-config/src/builtins.ts)
- [json.ts](file://packages/hud-config/src/json.ts)
- [canonical-json.ts](file://packages/hud-config/src/canonical-json.ts)
- [geometry.ts](file://packages/hud-config/src/geometry.ts)
- [widget-dimensions.ts](file://packages/hud-config/src/widget-dimensions.ts)
- [catalog.ts](file://packages/hud-config/src/presets/catalog.ts)
- [default-theme.ts](file://packages/hud-config/src/presets/default-theme.ts)
- [perfectworld.ts](file://packages/hud-config/src/presets/perfectworld.ts)
- [esl.ts](file://packages/hud-config/src/presets/esl.ts)
- [ewc.ts](file://packages/hud-config/src/presets/ewc.ts)
- [GameplayHud.tsx](file://packages/hud-view/src/GameplayHud.tsx)
- [BpPresentation.tsx](file://packages/hud-view/src/BpPresentation.tsx)
- [ProgramView.tsx](file://packages/hud-view/src/ProgramView.tsx)
- [ProgramCanvas.tsx](file://packages/hud-view/src/ProgramCanvas.tsx)
- [assets.tsx](file://packages/hud-view/src/assets.tsx)
- [hud-renderer-registry.tsx](file://packages/hud-view/src/hud-renderer-registry.tsx)
- [ProgramCueEffectContext.tsx](file://packages/hud-view/src/ProgramCueEffectContext.tsx)
- [index.ts](file://packages/hud-view/src/index.ts)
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
9. [变更预设的验证步骤](#变更预设的验证步骤)
10. [结论](#结论)

## 简介

`@mizar/hud-config` 是 HUD 的“纯数据与解析层”。它不直接挂载 React 或 Canvas，而是把 JSON 文档校验、布局规范、主题配方、Widget 清单、内置预设和可携带预设包解析为类型安全的运行时模型。消费方 `@mizar/hud-view` 再使用这些模型生成样式、计算 Widget 坐标、绑定节目数据和 WebGL Radar 数据，最终渲染到程序画布中。

这套体系的重点在于边界清晰：

- 输入格式由 Zod schema 严格约束。
- 布局尺寸受 1920 × 1080 画布、网格锚点和组件变体共同约束。
- 主题通过配方派生语义色，避免样式硬编码。
- Widget 设置通过注册器声明式校验，而不是各组件各自实现解析。
- 视图层只负责根据 `HudResolvedPreset` 选择渲染器、放置 Box 和注入 CSS 变量。

```mermaid
flowchart TB
    Document["HUD JSON 文档<br/>或预设打包文件"] --> Validate["Zod 校验<br/>+ 资源唯一性"]
    Validate --> Layout["校验并标准化布局"]
    Validate --> Theme["校验外观定义"]
    Validate --> Preset["校验并组装组件设置"]
    Layout --> Variant["按组件变体解析布局尺寸"]
    Theme --> Recipe["解析主题配方<br/>生成语义主题"]
    Preset --> Resolution["校验 preset 引用<br/>生成解析结果"]
    Variant --> Result["HudResolvedPreset"]
    Recipe --> Result
    Resolution --> Result
    Result --> View["@mizar/hud-view 计算 Box<br/>注入主题样式<br/>调用渲染器"]
```

**图来源**
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [variant-layout.ts:1-43](file://packages/hud-config/src/variant-layout.ts#L1-L43)

**章节来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.js#L1-L167)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)

## 项目结构

HUD 配置层可以划分为三个职责区：

| 职责 | 主要文件 | 说明 |
|---|---|---|
| 文档与类型契约 | [document.ts](file://packages/hud-config/src/document.ts)、[types.ts](file://packages/hud-config/src/types.ts) | `HudConfigDocument`、`HudResolvedPreset`、`HudWidgetDescriptor` 等对外模型 |
| 结构与校验 | [schemas.ts](file://packages/hud-config/src/schemas.ts)、[validation.ts](file://packages/hud-config/src/validation.ts)、[json.ts](file://packages/hud-config/src/json.ts) | Zod schema、完整键校验、JSON 工具 |
| 布局与几何 | [variant-layout.ts](file://packages/hud-config/src/variant-layout.ts)、[geometry.ts](file://packages/hud-config/src/geometry.ts)、[widget-dimensions.ts](file://packages/hud-config/src/widget-dimensions.ts) | 锚点、Box、网格吸附、画布裁剪 |
| 主题与配方 | [theme-recipe.ts](file://packages/hud-config/src/theme-recipe.ts)、[constants.ts](file://packages/hud-config/src/constants.ts) | 主题配方、广播风格枚举、预设 ID |
| Widget 描述 | [widget-descriptor.ts](file://packages/hud-config/src/widget-descriptor.ts) | 变体、默认值、编辑控件、尺寸和设置解析 |
| 预设与打包 | [preset-pack.ts](file://packages/hud-config/src/preset-pack.ts)、[builtins.ts](file://packages/hud-config/src/builtins.ts)、[catalog.ts](file://packages/hud-config/src/presets/catalog.ts) | 六个内置预设及打包/反序列化合约 |
| 解析入口 | [resolver.ts](file://packages/hud-config/src/resolver.ts) | 合并文档、布局、主题、预设，得到运行时模型 |

```mermaid
graph TB
    ConfigIndex["@mizar/hud-config/index.ts"]
    ConfigIndex --> Schemas["schemas.ts<br/>Zod 结构"]
    ConfigIndex --> Types["types.ts<br/>外部类型"]
    ConfigIndex --> Document["document.ts<br/>文档解析"]
    ConfigIndex --> Validation["validation.ts<br/>布局/预设解析"]
    ConfigIndex --> Resolver["resolver.ts<br/>运行态解析"]
    ConfigIndex --> Descriptor["widget-descriptor.ts<br/>Widget 描述"]
    ConfigIndex --> Theme["theme-recipe.ts<br/>主题配方"]
    ConfigIndex --> Pack["preset-pack.ts<br/>预设包"]
    ConfigIndex --> Variant["variant-layout.ts<br/>布局变体"]
    ConfigIndex --> Builtins["builtins.ts<br/>内置资源"]
    Resolver --> Document
    Validation --> Variant
    Builtins --> Catalog["presets/catalog.ts"]
    Catalog --> DefaultTheme["default-theme.ts"]
    Catalog --> Ewc["ewc.ts"]
    Catalog --> Iem["iem.ts"]
    Catalog --> Perfect["perfectworld.ts"]
    Catalog --> Esl["esl.ts"]
```

**图来源**
- [index.ts](file://packages/hud-config/src/index.ts)
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)

视图层位于 `@mizar/hud-view`：

| 文件 | 职责 |
|---|---|
| [ProgramView.tsx](file://packages/hud-view/src/ProgramView.tsx) | 统一宿主入口，决定渲染 HUD、场景还是禁选展示 |
| [GameplayHud.tsx](file://packages/hud-view/src/GameplayHud.tsx) | 从 `HudResolvedPreset` 计算 Box、注入主题样式、调用渲染器 |
| [ProgramCanvas.tsx](file://packages/hud-view/src/ProgramCanvas.tsx) | 固定 1920 × 1080 的程序画布容器 |
| [assets.tsx](file://packages/hud-view/src/assets.tsx) | 资源 URL 解析、字体与品牌素材 CSS 变量 |
| [BpPresentation.tsx](file://packages/hud-view/src/BpPresentation.tsx) | 禁选阶段全屏与紧凑场景 |
| [hud-renderer-registry.tsx](file://packages/hud-view/src/hud-renderer-registry.tsx) | Web 侧渲染器注册表 |
| [ProgramCueEffectContext.tsx](file://packages/hud-view/src/ProgramCueEffectContext.tsx) | 节目提示事件在玩家 Widget 间的传递 |

**章节来源**
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)
- [assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)

## 核心组件

### document.ts：顶层文档解析

`parseHudConfigDocument` 是文档模型的权威入口：

1. 使用 `hudConfigDocumentSchema` 校验 schema 版本、自定义预设数组、自定义布局数组、自定义外观数组和当前激活预设。
2. 检查自定义布局、自定义外观、自定义预设中的 `id` 不能以 `builtin:` 开头，且不得重复。
3. 将内置布局与自定义布局合并成 Map；自定义主题同样并入内置主题。
4. 解析所有自定义预设后，检查其引用的 `layoutId` 和 `themeId` 是否存在。
5. 若 `activePreset.kind` 为 `custom`，则进一步解析快照，并要求快照中的 `preset.id` 与 `sourceId` 一致。
6. 返回规范化后的文档对象：包含活动预设、自定义预设数组以及未带 `builtin:` 前缀的布局和外观数组。

`createDefaultHudConfigDocument` 提供最小合法初始文档，其中活动预设指向内置预设 ID。

**章节来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [constants.ts:1-51](file://packages/hud-config/src/constants.ts#L1-L51)

### schemas.ts：JSON 结构契约

`schemas.ts` 定义所有持久化格式：

- 布局：要求 schema 版本、非空 ID、名称最多 80 个 Unicode 字符，以及按字符串索引的 Widget 放置记录。
- 外观：要求 schema 版本、ID、名称、十六进制品牌色、面板风格、边角风格和主题配方；主题配方可缺省为默认配方。
- Widget 设置：每个组件都有 `variant` 和 `settings` 字段。schema 明确注明“外层 envelope 应保持未来中立，具体 settings 的严格校验由描述器负责”。
- 预设：包含 layoutId、themeId 和完整 widgets 记录。
- 已解析外观：补充语义颜色、表面属性、圆角和字体。
- 已解析预设快照：用于在役兼容边界，锁定 preset、layout、theme 和 widgets 快照。
- 文档最外层：支持 `builtin` 或 `custom` 两种活动预设形式。

**章节来源**
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)

### widget-descriptor.ts：Widget 清单与设置解析契约

`defineHudWidgetDescriptor` 创建组件描述器，并把设置校验函数绑定到描述器上。构建期它会做大量一致性检查：

- `supportedVariants` 不得重复，且必须包含 `defaultVariant`。
- 每个 supported variant 必须有独立的 settings schema、默认值、variant label 和尺寸。
- 各 variant 的尺寸必须是有限正数，且不能超过 1920 × 1080。
- default settings 经 `canonicalJson` 序列化后必须等于传入值本身，保证 defaults 没有隐式缺失键。
- 编辑控件路径不得重复，控件类型必须和默认 setting 类型一致，控件允许值必须包含默认值。
- 每次对控件取值调用对应 variant 的 settings schema 都要成功。

生成的 `validateSettings` 先校验外层 `variant` + `settings`，再根据 variant 调用注册器的 settings schema，最后返回统一的 `HudWidgetSettings` 结构。

```mermaid
flowchart TD
    Definition["组件描述定义"] --> CheckVariants["检查 supportedVariants<br/>和 defaultVariant"]
    CheckVariants --> CheckSchemas["检查 variant settings<br/>defaults、labels、dimensions"]
    CheckSchemas --> CheckEditorControls["检查 editorControls<br/>path、类型、默认值"]
    CheckEditorControls --> BuildParser["构建 validateSettings"]
    BuildParser --> Input["待解析设置"]
    Input --> ValidateVariant{"variant 是否有效"}
    ValidateVariant -->|否| ErrorVariant["抛出不支持的 variant 错误"]
    ValidateVariant -->|是| LookupSchema["查找 variant schema"]
    LookupSchema --> ParseSettings["用 schema 解析 settings"]
    ParseSettings --> Success["返回 HudWidgetSettings"]
```

**图来源**
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)
- [canonical-json.ts:1-9](file://packages/hud-config/src/canonical-json.ts#L1-L9)

**章节来源**
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)
- [types.ts:100-158](file://packages/hud-config/src/types.ts#L100-L158)

### theme-recipe.ts：主题配方语义化

`resolveHudThemeRecipe` 通过 `theme.recipe` 在主题配方注册表中查找配方；找不到时使用默认配方。它会复制原始外观，然后填充语义层：

- `semantic.colors` 来自配方颜色。
- `semantic.surface` 按外观定义的 `panelStyle` 选取面片。
- `semantic.radius` 按外观定义的 `cornerStyle` 选取圆角。
- `fontFamily` 固定为 `Inter`。

这意味着业务组件不应直接读取 `brandColor` 以外的原始配色，而应通过 `--mizar-hud-*` 等 CSS 变量间接访问。

**章节来源**
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [default-theme.ts:1-50](file://packages/hud-config/src/presets/default-theme.ts#L1-L50)

### preset-pack.ts：预设打包契约

`preset-pack.ts` 定义可移植的 HUD 资产包：

- 固定 `format` 为 `mizar-hud-preset`，固定 `formatVersion` 为 1。
- 最大字节限制为 256 KiB，防止过大文本进入内存。
- 包内容只包含可作者化资源：`preset`、`layout`、`theme`。
- 在/运行期的活动快照与实际游戏帧不包含在内。
- `parseHudPresetPack` 校验格式、校验 layout 与 theme 引用，并对 layout 进行变体布局解析。
- `createHudPresetPack` 是单向安全构造。
- `readHudPresetPack` 从文本解析。
- `instantiateHudPresetPack` 为导入预设分配新 id，并把 preset 中的 layoutId、themeId 更新为新的本地 ID，从而完成解耦导入。

`docs/examples/perfectworld.mizar-hud.json` 是该合约的一个真实示例，包括完美世界风格的 top-score-bar、team rails、radar、focused player、series strip、round history 等 Widget 设置，以及对应的布局与主题。

```mermaid
flowchart LR
    JsonText["预设 JSON 文本"] --> Decode["JSON.parse"]
    Decode --> SizeCheck["256 KiB 大小检查"]
    SizeCheck --> Schema["格式 + schema 校验"]
    Schema --> LayoutParse["解析布局"]
    Schema --> PresetParse["解析预设"]
    LayoutParse --> CrossRef["校验 layoutId 与 themeId"]
    PresetParse --> CrossRef
    CrossRef --> VariantLayout["解析布局变体"]
    VariantLayout --> Pack["HudPresetPack"]
    Pack --> Instantiate["instantiateHudPresetPack"]
    Instantiate --> FreshIds["重新分配 id<br/>写入引用"]
```

**图来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [perfectworld.mizar-hud.json:1-175](file://docs/examples/perfectworld.mizar-hud.json#L1-L175)

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [perfectworld.mizar-hud.json:1-175](file://docs/examples/perfectworld.mizar-hud.json#L1-L175)

### builtins.ts 与六个内置预设

`builtins.ts` 负责生成五个层次：

1. 默认布局。
2. 默认外观。
3. 默认预设。
4. 六个内置布局：默认布局加上 ESL、EWC、IEM、Perfect World 覆盖的布局差异。
5. 六个内置外观：默认外观加上每个广播风格的 brandColor 和 recipe。
6. 六个内置预设：`builtin:mizar-default-preset` 以及 `builtin:{style}-preset`。

六个风格由 `HUD_BROADCAST_STYLES` 枚举导出：ESL、EWC、IEM、Perfect World。默认预设对应 `BUILTIN_PRESET_ID`，并通过 `completeWidgetRecord` 为全部十一个已知 Widget 生成默认 variant 设置。每个广播风格预设还会根据组件是否支持该 style variant 选择实际 variant；团队 rail 组件额外设置 `showTeamName`。

```mermaid
classDiagram
    class HudConfigDocument {
        +number schemaVersion
        +HudPreset[] customPresets
        +HudLayout[] customLayouts
        +HudTheme[] customThemes
        +activePreset
    }

    class HudResolvedPreset {
        +number schemaVersion
        +preset
        +layout
        +theme
        +widgets
    }

    class HudResolvedTheme {
        +string id
        +string name
        +string brandColor
        +string panelStyle
        +string cornerStyle
        +string recipe
        +semantic
    }

    class HudThemeRecipe {
        +string id
        +colors
        +surfaces
        +radii
        +fontFamily
    }

    class HudWidgetDescriptor {
        +string id
        +string label
        +rendererAvailability
        +supportedVariants
        +defaultVariant
        +resizePolicy
        +defaultPlacement
        +dimensionsByVariant
        +validateSettings(value)
    }

    HudConfigDocument --> HudResolvedPreset : "解析为"
    HudResolvedPreset --> HudResolvedTheme : "包含"
    HudResolvedTheme --> HudThemeRecipe : "语义层来自配方"
    HudResolvedPreset --> HudWidgetDescriptor : "按 id 取得描述与设置"
```

**图来源**
- [types.ts:1-158](file://packages/hud-config/src/types.ts#L1-L158)
- [builtins.ts:1-134](file://packages/hud-config/src/builtins.ts#L1-L134)
- [catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)

**章节来源**
- [builtins.ts:1-134](file://packages/hud-config/src/builtins.ts#L1-L134)
- [catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)
- [constants.ts:1-51](file://packages/hud-config/src/constants.ts#L1-L51)
- [perfectworld.ts:1-61](file://packages/hud-config/src/presets/perfectworld.ts#L1-L61)
- [esl.ts:1-44](file://packages/hud-config/src/presets/esl.ts#L1-L44)
- [ewc.ts:1-26](file://packages/hud-config/src/presets/ewc.ts#L1-L26)

### geometry.ts 与布局变体

`geometry.ts` 维护 1920 × 1080 画布下的锚点系统。每个 anchor 映射到画布比例上的对齐点，再结合 offsetX 和 offsetY 计算 unclamped Box；最终 `placementToBox` 会执行边界裁剪。

相关行为还包括：

- `getWidgetDimensions` 优先使用显式 size，否则回退到 `WIDGET_DIMENSIONS`。
- `validatePlacementWithinCanvas` 如果裁剪改变了 Box，即视为越界错误。
- `normalizeHudPlacement` 会把任意位置规范化回 grid 对齐。
- `moveWidgetPlacement` 和 `snapToGrid` 支持拖拽时按 10 像素网格对齐。
- `resizeRadarPlacement` 保证 radar 保持正方形，并在画布范围内限幅。

`variant-layout.ts` 的核心语义是：保留作者已设置的 anchor 和偏移，只对 resizePolicy 不是 `none` 的组件匹配变体尺寸；如果尺寸变化，则重新规范化 placement，但不会破坏已有显式布局。同时 `validateHudVariantLayout` 允许“当前版本的默认冻结快照”保持原始尺寸。

**章节来源**
- [geometry.ts:1-175](file://packages/hud-config/src/geometry.ts#L1-L175)
- [widget-dimensions.ts:1-26](file://packages/hud-config/src/widget-dimensions.ts#L1-L26)
- [variant-layout.ts:1-43](file://packages/hud-config/src/variant-layout.ts#L1-L43)

### resolver.ts：解析集中点

`resolver.ts` 整合以下模块：

- `resolveHudTheme`：包装主题配方解析。
- `resolveHudPreset`：校验 preset 与 layout、theme 引用一致，生成 `HudResolvedPreset`。
- `resolveActiveHudPreset`：文档已解析完成后，要么克隆 custom 快照，要么查找并解析内置预设。
- `getBuiltinResolvedPreset`：通过 preset id 找到预设、布局与主题，统一走 `resolveHudPreset`。
- reset 辅助方法用于编辑器重置草稿。

需要注意的是：`resolveActiveHudPreset` 内部仍会调用 `parseHudConfigDocument`，确保文档处于合法状态后再取活动预设。

**章节来源**
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)

## 架构总览

HUD 配置到渲染的整体调用链可以概括为以下阶段：

1. 加载 HUD 文件或预设包。
2. 用 Zod schema 校验结构与 schema 版本。
3. 解析自定义布局、主题、预设。
4. 校验 Widget 唯一 ID、引用、完整性和尺寸。
5. 解析布局变体尺寸。
6. 根据 theme.recipe 生成语义主题。
7. 产出 `HudResolvedPreset`。
8. 视图层读取 `resolvedPreset.theme`，生成 CSS 变量。
9. 遍历 `HUD_WIDGET_REGISTRY`，按 placement 计算 Box。
10. 从 `HUD_RENDERER_REGISTRY` 选择 program 或 radar 渲染器。
11. 渲染组件，并由 WebSocket/Radar 源推进运行时数据。

```mermaid
sequenceDiagram
    participant Host as "宿主应用"
    participant Pack as "预设包解析"
    participant Doc as "文档解析"
    participant Valid as "布局与预设校验"
    participant Resolve as "预设解析"
    participant View as "GameplayHud"
    participant Registry as "渲染器注册表"
    participant Canvas as "ProgramCanvas"

    Host->>Pack: "加载 perfectworld.mizar-hud.json"
    Pack-->>Host: "HudPresetPack"
    Host->>Doc: "parseHudConfigDocument"
    Doc->>Valid: "解析布局与自定义预设"
    Valid-->>Doc: "HudConfigDocument"
    Host->>Resolve: "resolveActiveHudPreset(document)"
    Resolve->>Resolve: "resolveHudVariantLayout"
    Resolve->>Resolve: "resolveHudThemeRecipe"
    Resolve-->>Host: "HudResolvedPreset"
    Host->>View: "GameplayHud(resolvedPreset, snapshot, radarSource)"
    View->>Registry: "按 widget id 获取渲染器"
    View->>Canvas: "ProgramCanvas + CSS 变量"
    Registry-->>View: "Program 或 Radar 渲染器"
    View-->>Host: "HUD 画布渲染输出"
```

**图来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)

**章节来源**
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)

## 详细组件分析

### GameplayHud：配置驱动的 HUD 根组件

`GameplayHudProps` 是 HUD 的主要接口，包括：

| 属性 | 类型 | 含义 |
|---|---|---|
| `snapshot` | `ProgramSnapshot \| null` | 主节目数据 |
| `presentationRevision` | `number` | 驱动 Widget diff 的更新批次 |
| `resolvedPreset` | `HudResolvedPreset` | 已解析的配置 |
| `radarSource` | `RadarViewSource` | 实时雷达空间数据 |
| `radarSnapshot` | `RadarSnapshot` | 静态或回放雷达快照 |
| `overlays` | Native HUD overlays | 暂停、聊天等叠加控制 |
| `accent` | `Accent` | 覆盖品牌强调色 |
| `staticFrame` | `boolean` | Radar 是否使用静态帧 |
| `gg` | `boolean` | 调试模式开关 |

`themeStyle` 是唯一由该模块向 DOM 注入的主题入口，它将语义色、表面色、圆角、透明度、边框透明度和字体族转成 CSS 变量。强调色优先取 `fixed`，其次取 `event` 事件色，否则回退到预设 `brandColor`。

Widget 布局通过 `useMemo` 基于 `resolvedPreset`、`rendererRegistry` 和 compact radar 标志计算。渲染分支有两个：

- `sourceOwner === 'program'`：需要真实节目快照。
- `sourceOwner === 'radar'`：使用 `radarSource` 或 `radarSnapshot`，并且仅在 `radarAvailable` 时为真。

Widget 容器的 key 会根据数据来源和 `presentationBoundaryKey` 生成，从而在不产生全局重排的前提下隔离无效更新。当设计变为非 current 时，容器还会追加 `hud-redraw` 类名，触发样式级刷新。

compact Radar 是一种特殊优化：仅对标准 slot 且位置和默认位置一致的非新鲜数据阶段，把 radar 移动到 series-strip 上方，减少顶部 UI 重叠。

**章节来源**
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)

### hud-renderer-registry.tsx：Web 渲染器桥接

注册表将框架中性描述与 Web React 渲染器绑定：

- `IMPLEMENTED_RENDERERS` 显式登记 radar、focused-player、top-score-bar、team-ct-rail、team-t-rail、series-overview、series-strip、round-history。
- 其余 `HUD_WIDGET_IDS` 被置为 `unimplemented`，避免误渲染未知组件。
- `getHudRendererEntry` 在缺少 entry 时抛出错误。
- `assertHudRendererRegistryConsistency` 在模块加载期对比描述器与注册表的可用性、null 状态和 source owner。
- radar 使用 `RadarHudWidgetRendererProps`，不强制要求 `ProgramSnapshot`；program 组件必须接收真实节目数据。

这种设计使 `@mizar/hud-config` 无需知道任何 React 组件。

```mermaid
flowchart TD
    Descriptor["HudWidgetDescriptor"] --> Entry["HudRendererEntry"]
    Entry --> Program["source = program<br/>需要 ProgramSnapshot"]
    Entry --> Radar["source = radar<br/>需要 RadarViewSource"]
    Entry --> Unimpl["availability = unimplemented"]
    Program --> Render["React 渲染器"]
    Radar --> Render
```

**图来源**
- [hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

**章节来源**
- [hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

### assets.tsx：资源 URL 解析与品牌样式

`AssetProvider` 接收 `AssetUrlResolver`，默认恒等函数，因此宿主可完全接管资源地址。`assetStyle` 输出两个品牌 CSS 变量，并把绝对或相对路径转换为安全的 `url(...)` 字符串，同时对 `<` 做转义，避免注入风险。`AssetFonts` 通过动态 `@font-face` 注入 Barlow Condensed、ESLLegend、SourceHanSans 等字体。

**章节来源**
- [assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)

### ProgramView 与 ProgramCanvas

`ProgramView` 是一个无副作用入口：它接收 `kind` 并分发到 HUD、Scene 或 Bp 展示。无论哪种模式，都会包裹 `AssetProvider`，使嵌套组件都能调用 `useAssetUrl`。

`ProgramCanvas` 提供 `PROGRAM_CANVAS_WIDTH = 1920` 和 `PROGRAM_CANVAS_HEIGHT = 1080`，并把 `assetStyle(resolve)` 作为根容器样式。注意这里是一个普通 div 容器，并不是 canvas 元素；真正的共享 WebGL 上下文由 Radar 组件及其适配器在内部维护，HUD 自身通过 box 定位把 React 组件放在同一画布坐标系中。

**章节来源**
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)
- [ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)
- [assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)

### BpPresentation：禁选阶段展示

`BpPresentation` 与 `BpCompactPresentation` 都包裹在 `ProgramCanvas` 中。它们消费 `BpSnapshot`、投影信息、队伍 logo 和地图缩略图。团队 logo 和图片加载失败时会回退到 fallback，跨域 canvas 像素检测异常也被安全捕获。

虽然本节不直接解析 HUD 配置，但它展示了 `@mizar/hud-view` 的另一条渲染路径：同一 `ProgramCanvas` + `AssetProvider` 既可用于禁选场景，也可承载 `GameplayHud`。

**章节来源**
- [BpPresentation.tsx:1-303](file://packages/hud-view/src/BpPresentation.tsx#L1-L303)

### Program Cue Effect 传递

`ProgramCueEffectContext` 提供两级契约：

- `ProgramCueEffect`：每条效果的节目提示信号以及单调过期时间。
- `ProgramCueEffectSnapshot`：一次批量效果快照。
- `ProgramCueEffectProvider`：把快照注入 React 上下文。
- `useProgramCueEffectsForPlayer(sourcePlayerId)`：过滤出目标玩家相关的击杀或影响效果。

HUD 中的玩家相关 Widget 通过该 hook 消费 cue effect，配合 `presentationRevision` 避免高频数据导致的无限更新。

**章节来源**
- [ProgramCueEffectContext.tsx:1-37](file://packages/hud-view/src/ProgramCueEffectContext.tsx#L1-L37)

## 依赖关系分析

`@mizar/hud-config` 只依赖 zod，属于轻重量类型与校验基础设施。视图层依赖 react、protocol、cs2-assets、hud-config 和 radar 相关库。

```mermaid
graph TB
    HudConfig["@mizar/hud-config"]
    Zod["zod"]
    HudView["@mizar/hud-view"]
    Protocol["@mizar/protocol"]
    BroadcastConfig["@mizar/broadcast-config"]
    Cs2Assets["@mizar/cs2-assets"]
    Radar["@mizar/radar"]

    HudConfig --> Zod
    HudView --> HudConfig
    HudView --> Protocol
    HudView --> BroadcastConfig
    HudView --> Cs2Assets
    HudView --> Radar
```

**图来源**
- [package.json](file://packages/hud-config/package.json)
- [package.json](file://packages/hud-view/package.json)

关键耦合点：

| 耦合方向 | 风险 | 缓解方式 |
|---|---|---|
| 描述器 ↔ 渲染器 | React renderer 与框架中性 descriptor 不一致 | `assertHudRendererRegistryConsistency` |
| Widget ids ↔ layout/widgets | 遗漏或新增 id 后旧快照失效 | `hasExactWidgetKeys` 和 `completeWidgetRecord` |
| variant ↔ dimensions ↔ schema | 三者形状不一致 | `widget-descriptor.ts` 构建期断言 |
| layout variant ↔ 默认快照 | 尺寸漂移导致校验失败 | `validateHudVariantLayout` 的存储默认豁免 |
| asset url 解析 | 开发环境与生产 CDN 不一致 | `AssetProvider` + 自定义 resolver |

**章节来源**
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)
- [json.ts:1-25](file://packages/hud-config/src/json.ts#L1-L25)
- [variant-layout.ts:1-43](file://packages/hud-config/src/variant-layout.ts#L1-L43)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)

## 性能考量

HUD 通常在同一帧内更新多个 React 组件，同时可能复用 WebGL 画面。推荐做法如下。

### Widget diff 更新

最佳策略是让 `presentationRevision` 随整体界面更新，但不要为每个独立数据项单独升级它。这样可以把整屏 Widget 作为一次性 batch 更新，减少多次 React reconciliation。

Widget 容器的 key 使用了 `${descriptor.id}:${presentationBoundaryKey(snapshot, undefined)}`，因此即使 `snapshot` 整体变化，只有边界或数据来源变化的分支才会重建。对于 radar，key 直接简化为 `'radar'`，避免频繁的数据变化引起多余卸载与挂载。

### 防抖与重绘

高频数据（如摄像头位、选手位置）建议由上游数据层节流，而不是在 HUD 每一帧修改顶层 `snapshot`。样式切换时 `hud-widget-design` 和 `hud-redraw` 是主要的重绘信号；应尽量避免在同一帧反复切换 non-current 与 current design。

### Canvas 与 WebGL 共享上下文

HUD 的 “canvas” 概念分两层：

1. `ProgramCanvas` 是 1920 × 1080 的 HTML 容器，负责字体和品牌素材变量。
2. radar 组件在其内部维护 WebGL 画面，并与 `RadarViewSource` 共享数据源。

因此真正共享的是数据流，而不是让 HUD 的其他 React 组件直接读写 WebGL context。HUD 侧只需要提供 `box.left`、`box.top`、`box.width`、`box.height`，把 spatial frame 交给 radar 适配层处理。

### 资源 URL 解析与 AssetProvider

`AssetProvider` 的 resolver 应该在应用初始化时创建一次，不要每帧重建。`assetStyle` 会在 React render 中被反复读取，因此 resolver 应是稳定引用。只有在 CDN 域名、环境或跨域策略变化时才替换 resolver。

### 高密集 HUD 的运行时建议

| 场景 | 建议 |
|---|---|
| 多 Widget 同时刷新 | 提升 `presentationRevision`，减少逐组件 state 更新 |
| Radar 频繁移动 | 优先更新 `radarSnapshot` 或 `radarSource`，不要让父组件因它重算整个页面 |
| 切换预设 | 先完成 `resolveActiveHudPreset`，再生成新 `resolvedPreset`，避免中间态渲染 |
| 测试或调试 | 可用 `staticFrame=true` 关闭 radar 动态帧，观察 DOM 与样式重绘 |
| 自定义资源加载失败 | 在 resolver 中记录路径，不要让它产生重复请求 |

**章节来源**
- [GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)
- [assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)
- [ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)

## 故障排查指南

### 主题变量缺失导致的样式异常

症状通常是文字不可见、背景透明、圆角消失或 Team 颜色异常。排查顺序：

1. 确认主题 schema 版本与 `hudConfigDocumentSchema` 一致。
2. 确认 `theme.recipe` 能在 `HUD_THEME_RECIPE_REGISTRY` 中找到；找不到会使用 `DEFAULT_THEME_RECIPE`，可能导致品牌色与预期不同。
3. 检查 `panelStyle` 是否在 `HUD_PANEL_STYLES` 中，以及 `cornerStyle` 是否在 `HUD_CORNER_STYLES` 中。
4. 检查 `brandColor` 是否为 #RRGGBB 十六进制。
5. 查看 `themeStyle` 输出的 CSS 变量是否到达 DOM 根节点。
6. 若使用自定义预设包，确认 `themeId` 在新实例化后仍指向最新 theme。
7. 若使用内置预设，确认预设中 `themeId` 与 `getBuiltinThemes()` 中对应 theme 保持一致。

常见原因还包括：开发者绕过 `HudResolvedPreset.theme.semantic` 直接读取原始 theme，或者在未安装 `Inter` 字体的环境中显示字体异常。当前 `HudResolvedTheme.semantic.fontFamily` 固定为 `Inter`，但实际字体资源由 `AssetFonts` 动态注入。

**章节来源**
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [schemas.ts:60-125](file://packages/hud-config/src/schemas.ts#L60-L125)
- [GameplayHud.tsx:60-98](file://packages/hud-view/src/GameplayHud.tsx#L60-L98)
- [assets.tsx:26-49](file://packages/hud-view/src/assets.tsx#L26-L49)

### 布局超出画布

`validatePlacementWithinCanvas` 会抛出“组件的位置或尺寸超出 1920 × 1080 画布边界”。修复方式是：

1. 确认 anchor 是否合理。
2. 检查 offsetX / offsetY 是否与期望的对齐方向相反。
3. 检查 component 是否处于 resizePolicy 为 `none` 的状态，此时不允许自定义 scale 或调整尺寸。
4. 对 square 组件，确保 width 等于 height。

**章节来源**
- [validation.ts:1-32](file://packages/hud-config/src/validation.ts#L1-L32)
- [geometry.ts:64-97](file://packages/hud-config/src/geometry.ts#L64-L97)

### preset 与 layout、theme 引用不一致

`resolveHudPreset`、`parseHudConfigDocument`、`parseHudResolvedPreset` 和 `parseHudPresetPack` 都在不同层级检查引用。错误信息通常明确指出是哪个布局或外观不存在，或 layout/theme 相互矛盾。

**章节来源**
- [document.ts:34-68](file://packages/hud-config/src/document.ts#L34-L68)
- [validation.ts:62-80](file://packages/hud-config/src/validation.ts#L62-L80)
- [resolver.ts:40-53](file://packages/hud-config/src/resolver.ts#L40-L53)
- [preset-pack.ts:43-55](file://packages/hud-config/src/preset-pack.ts#L43-L55)

### Widget settings 不完整或变体不一致

`widget-descriptor.ts` 会拒绝：

- defaults 缺失字段。
- variant 列表和 schema、label、dimension、editorControls 数量不一致。
- editor control path 重复。
- control 默认值与 setting 类型不匹配。
- 不在控件选项中。
- `validateSettings` 遇到未知 variant。

若用户保存设置后丢失字段，通常是 `validateSettings` 中的 settings schema 比保存值更严格，或在迁移过程中没有保留历史键。

**章节来源**
- [widget-descriptor.ts:20-112](file://packages/hud-config/src/widget-descriptor.ts#L20-L112)
- [validation.ts:53-60](file://packages/hud-config/src/validation.ts#L53-L60)

### 内置预设无法生效

内置预设通过 `BUILTIN_PRESET_IDS` 与 `getBuiltinPresets` 共同生成。若代码里添加了广播风格但没有把它加入 catalog，则 preset、layout、theme 都不会自动生成。应首先检查 `HUD_BROADCAST_STYLES` 与 `HUD_BROADCAST_STYLE_CATALOG` 的一致性。

**章节来源**
- [constants.ts:33-51](file://packages/hud-config/src/constants.ts#L33-L51)
- [builtins.ts:19-73](file://packages/hud-config/src/builtins.ts#L19-L73)
- [catalog.ts:1-14](file://packages/hud-config/src/presets/catalog.ts#L1-L14)

## 变更预设的验证步骤

### 快速验证完整链路

1. 打开 `docs/examples/perfectworld.mizar-hud.json`。
2. 调用 `parseHudPresetPack`，确认 format 和 formatVersion 有效。
3. 检查 `preset.layoutId` 与 `layout.id` 一致。
4. 检查 `preset.themeId` 与 `theme.id` 一致。
5. 检查每个 Widget 是否有 `variant` 和 `settings`。
6. 调用 `validateHudVariantLayout(layout, widgets)`，确认非 none 尺寸的组件满足变体维度。
7. 对 layout 调用 `parseHudLayout`，确保所有 Widget 在 1920 × 1080 内。
8. 用 `resolveHudPreset(preset, layout, theme)` 生成 `HudResolvedPreset`。
9. 在 `GameplayHud` 中传入 `resolvedPreset.theme.brandColor` 或 accent，确认 CSS 变量出现。
10. 对 `top-score-bar`、`radar`、`team-ct-rail`、`team-t-rail`、`focused-player`、`series-strip`、`series-overview`、`round-history`、`objective`、`round-result` 逐项检查渲染器和 visibility。

### 变更预设后建议检查的内容

| 项目 | 检查方式 |
|---|---|
| schema 版本 | 对比 `HUD_CONFIG_SCHEMA_VERSION` |
| 已解析快照 | 对比 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION` |
| 布局引用 | `preset.layoutId == layout.id` |
| 主题引用 | `preset.themeId == theme.id` |
| Widget 完整性 | `hasExactWidgetKeys` |
| 尺寸策略 | `parseHudLayout` 与 `validateHudVariantLayout` |
| 编辑控件 | 控件 path、默认值、选项集合 |
| 渲染器可用性 | `assertHudRendererRegistryConsistency` |
| 资源可见性 | `AssetProvider` 的 resolve 是否返回有效 CDN 路径 |

### 常见问题解决方案

| 问题 | 原因 | 解决方式 |
|---|---|---|
| 预设超过 256 KiB | `JSON.stringify` + TextEncoder 超阈值 | 拆分资源或移除冗余键 |
| 布局缺少某个组件 | 新版 Widget 未出现在历史保存中 | 使用 `completeWidgetRecord` 补齐默认值 |
| radar 尺寸报错 | square 组件的 width 不等于 height | 重新生成 `size.width === size.height` 的 placement |
| 颜色与主题不符 | theme.recipe 未匹配或面板风格错误 | 核对 `HUD_THEME_RECIPES` 与 `panelStyle` |
| 预设导入后 id 冲突 | 没有调用 `instantiateHudPresetPack` | 为新资源生成新 id 并重写 `layoutId`、`themeId` |
| 自定义资源 id 以 builtin 开头 | 规则禁止 | 改用非 `builtin:` 前缀 |
| 组件渲染为空 | `rendererAvailability` 为 unimplemented | 在 `IMPLEMENTED_RENDERERS` 注册渲染器 |
| 高频重绘 | snapshot 每帧变化 | 提升 `presentationRevision`，减少组件独立 state |

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)
- [json.ts:1-25](file://packages/hud-config/src/json.ts#L1-L25)
- [variant-layout.ts:20-43](file://packages/hud-config/src/variant-layout.ts#L20-L43)
- [hud-renderer-registry.tsx:92-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L92-L118)

## 结论

HUD 配置描述层与视图渲染层通过清晰的分层形成良好边界：

- `@mizar/hud-config` 只表达“能保存、能校验、能解析的 HUD 事实”。
- `@mizar/hud-view` 只负责“如何把这些事实变成 DOM、样式、React 组件和雷达空间画面”。
- 通过 `HudResolvedPreset`、`themeStyle`、`HUD_WIDGET_REGISTRY` 和 `HUD_RENDERER_REGISTRY`，两者可以在不互相暴露细节的情况下协作。
- 变更预设时应优先验证 schema、引用完整性、widget 完整性、布局尺寸和预设包新 id 的写入。
- 性能问题的首选方案是把高频数据收敛到 `snapshot` 或 radar 源，并用 `presentationRevision`、stable resolver 以及稳定的 registry 减少不必要的重绘。