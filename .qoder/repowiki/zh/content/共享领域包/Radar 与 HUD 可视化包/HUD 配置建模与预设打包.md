# HUD 配置建模与预设打包

<cite>
**本文引用的文件**   
- [constants.ts](file://packages/hud-config/src/constants.ts)
- [schemas.ts](file://packages/hud-config/src/schemas.ts)
- [document.ts](file://packages/hud-config/src/document.ts)
- [widget-descriptor.ts](file://packages/hud-config/src/widget-descriptor.ts)
- [widget-registry.ts](file://packages/hud-config/src/widget-registry.ts)
- [geometry.ts](file://packages/hud-config/src/geometry.ts)
- [variant-layout.ts](file://packages/hud-config/src/variant-layout.ts)
- [theme-recipe.ts](file://packages/hud-config/src/theme-recipe.ts)
- [canonical-json.ts](file://packages/hud-config/src/canonical-json.ts)
- [preset-pack.ts](file://packages/hud-config/src/preset-pack.ts)
- [resolver.ts](file://packages/hud-config/src/resolver.ts)
- [types.ts](file://packages/hud-config/src/types.ts)
- [validation.ts](file://packages/hud-config/src/validation.ts)
- [json.ts](file://packages/hud-config/src/json.ts)
- [index.ts](file://packages/hud-config/src/index.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [基线常量模型](#基线常量模型)
4. [Zod Schema 校验契约](#zod-schema-校验契约)
5. [文档解析流程](#文档解析流程)
6. [组件描述符框架](#组件描述符框架)
7. [内置组件注册表](#内置组件注册表)
8. [几何与布局分辨率](#几何与布局分辨率)
9. [主题配方与可复现序列化](#主题配方与可复现序列化)
10. [预设包导入实例化](#预设包导入实例化)
11. [活动预设解析器](#活动预设解析器)
12. [依赖关系分析](#依赖关系分析)
13. [错误处理汇总](#错误处理汇总)
14. [最小使用流程](#最小使用流程)
15. [结论](#结论)

## 引言

`@mizar/hud-config` 是一套面向 Counter-Strike 2 节目级 HUD 的配置建模库。它把用户 JSON、内置预设、布局、外观、组件变体、画布几何和主题配方统一为一次可校验的解析管线，最终生成供 `hud-view` 渲染使用的 `HudResolvedPreset` 快照。

该模块的关键目标是三个边界：

| 目标 | 约束方式 |
|---|---|
| 作者输入的 JSON 合法 | Zod schema 与额外断言 |
| 已激活快照不被后续升级重新解释 | 固定的 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION` 与完整 `settings` 检查 |
| 包交换不泄露运行时状态 | 只包含 `preset/layout/theme`，不含 snapshot 与比赛数据 |

仓库根索引通过 `index.ts` 集中导出类型、schema、解析器与预设包工具，使上层调用者不需要关心实现目录划分。

**章节来源**
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)
- [package.json:1-24](file://packages/hud-config/package.json#L1-L24)

## 项目结构

`packages/hud-config` 采用按职责分层的结构：

- `constants.ts`：画布尺寸、锚点、缩放策略、面板样式、角样式、内置 ID、广播风格。
- `types.ts`：所有领域类型，包括 `HudLayout`、`HudTheme`、`HudPreset`、`HudConfigDocument`、`HudResolvedPreset`、`HudWidgetDescriptor`。
- `schemas.ts`：基于 Zod 的 JSON 结构契约。
- `validation.ts`：布局、预设与已解析快照的二次校验。
- `document.ts`：完整配置文件解析与默认文档创建。
- `widget-descriptor.ts`：组件声明式描述的完备性检查与运行时设置验证。
- `widget-registry.ts`：雷达、选手栏、当前观察选手、比分条等具体组件的实现。
- `geometry.ts`、`variant-layout.ts`：位置、锚点、裁剪与尺寸合并。
- `theme-recipe.ts`：主题到语义颜色、表面与圆角的映射。
- `preset-pack.ts`、`resolver.ts`：外部包交换和最终快照生成。
- `canonical-json.ts`、`json.ts`：稳定比较、克隆与对象补全辅助。

```mermaid
graph TB
    Document["配置文件解析"] --> Validation["布局与预设校验"]
    Validation --> Geometry["几何与锚点计算"]
    Validation --> VariantLayout["变体布局合并"]
    Validation --> ThemeRecipe["主题配方计算"]
    Registry["组件注册表"] --> Descriptor["组件描述符框架"]
    PresetPack["预设包入口"] --> Document
    Resolver["活动预设解析器"] --> Builtin["内置资源"]
    Resolver --> VariantLayout
    Resolver --> ThemeRecipe
```

**图表来源**
- [document.ts:15-68](file://packages/hud-config/src/document.ts#L15-L68)
- [validation.ts:9-80](file://packages/hud-config/src/validation.ts#L9-L80)
- [resolver.ts:26-92](file://packages/hud-config/src/resolver.ts#L26-L92)
- [preset-pack.ts:20-77](file://packages/hud-config/src/preset-pack.ts#L20-L77)

## 基线常量模型

`constants.ts` 是整套 HUD 配置的运行时与兼容性基准。

### 版本与画布

| 常量 | 作用 | 重要约束 |
|---|---|---|
| `HUD_CONFIG_SCHEMA_VERSION` | 输入文档的 schema 版本 | 由 `h*LayoutSchema`、`h*ThemeSchema`、`h*PresetSchema` 使用 |
| `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION` | 已激活快照的版本边界 | 不允许未来 recipe 重新解释已启用快照 |
| `HUD_CANVAS_WIDTH` / `HUD_CANVAS_HEIGHT` | 固定节目画布大小 | 组件尺寸与 placement 必须在此范围内 |
| `HUD_GRID_SIZE` | 网格吸附单位 | 用于拖拽吸附 |

### 枚举集合

| 常量 | 值域 | 用途 |
|---|---|---|
| `HUD_WIDGET_IDS` | 顶部分数栏、CT/T 选手栏、雷达、当前观察选手、系列信息、冻结期详情、回合历史、目标状态、回合结果 | 强制补全 widget 记录键 |
| `HUD_ANCHORS` | 九宫格锚点 | `top-left` 到 `bottom-right` |
| `HUD_RESIZE_POLICIES` | `none`、`square`、`scale`、`width-only` | 控制尺寸是否允许持久化 |
| `HUD_PANEL_STYLES` | `solid`、`standard`、`light` | 主题表面配方选择 |
| `HUD_CORNER_STYLES` | `square`、`soft`、`rounded` | 主题圆角配方选择 |
| `HUD_BROADCAST_STYLES` | `ewc`、`iem`、`perfectworld`、`esl` | 广播风格的 label、recipe 与变体后缀 |
| `BUILTIN_PRESET_ID` | 默认内置 preset id | 空文档的初始 active preset |
| `BUILTIN_LAYOUT_ID` | 默认内置 layout id | 内部查找时作为常量 |
| `BUILTIN_THEME_ID` | 默认内置 theme id | 内部查找时作为常量 |
| `HUD_THEME_RECIPES` | `mizar-default` 与全部广播风格 | `HudTheme.recipe` 的取值域 |
| `BUILTIN_PRESET_IDS` | 默认 preset 与全部 `builtin:<style>-preset` | 内置 active preset 的来源集合 |

**章节来源**
- [constants.ts:1-51](file://packages/hud-config/src/constants.ts#L1-L51)
- [types.ts:1-158](file://packages/hud-config/src/types.ts#L1-L158)

## Zod Schema 校验契约

`schemas.ts` 用 Zod 声明了 JSON 骨架；真正的字段范围、缺失值处理和组件绑定主要由 `validation.ts`、`variant-layout.ts`、`widget-descriptor.ts` 共同完成。

### HudConfigDocument

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `schemaVersion` | 字面量 | 是 | 必须等于 `HUD_CONFIG_SCHEMA_VERSION` |
| `customPresets` | `HudPreset[]` | 是 | 自定义预设数组 |
| `customLayouts` | `HudLayout[]` | 是 | 自定义布局数组 |
| `customThemes` | `HudTheme[]` | 是 | 自定义外观数组 |
| `activePreset` | 判别联合 | 是 | `kind === 'builtin'` 或 `kind === 'custom'` |

`activePreset` 区分：

- 内置：`sourceId` 必须属于 `BUILTIN_PRESET_IDS`。
- 自定义：必须附带一个已由 `parseHudResolvedPreset` 校验过的快照。

### HudLayout

| 字段 | 类型 | 必填 | 默认值 | 约束 |
|---|---|---|---|---|
| `schemaVersion` | 字面量 | 是 | — | 必须等于 `HUD_CONFIG_SCHEMA_VERSION` |
| `id` | `string` | 是 | — | 长度 ≥ 1 |
| `name` | `string` | 是 | — | 非空白且 ≤ 80 Unicode 字符 |
| `widgets` | 记录 | 是 | — | 必须由 `hasExactWidgetKeys` 覆盖全部 `HUD_WIDGET_IDS` |

### HudTheme

| 字段 | 类型 | 必填 | 默认值 | 约束 |
|---|---|---|---|---|
| `schemaVersion` | 字面量 | 是 | — | 当前 schema 版本 |
| `id` / `name` | `string` | 是 | — | `name` 为有效资源名 |
| `brandColor` | `#RRGGBB` | 是 | — | 自动转为小写 |
| `panelStyle` | 枚举 | 是 | — | 面板样式 |
| `cornerStyle` | 枚举 | 是 | — | 圆角样式 |
| `recipe` | 枚举 | 否 | `mizar-default` | 主题配方来源 |

### HudPreset

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `id` / `name` | 字符串 | 是 | 名称不能超过 80 个 Unicode 字符 |
| `layoutId` | `string` | 是 | 被 `document.ts` 与 `validation.ts` 单独引用并拒绝缺失布局 |
| `themeId` | `string` | 是 | 被 `document.ts` 与 `validation.ts` 单独引用并拒绝缺失外观 |
| `widgets` | 记录 | 是 | 必须覆盖完整 widget registry |

### HudWidgetEntry

对应类型 `HudWidgetSettings`，仅要求：

| 字段 | 必填 | 约束 |
|---|---|---|
| `variant` | 是 | 去除空白后长度 ≥ 1 |
| `settings` | 是 | 记录对象 |

真正决定 `settings` 可用字段的是组件自身的 `settingsSchemaByVariant`。

### HudPlacement 与 Resolved 类型

`HudWidgetPlacement` 来自 `hudWidgetPlacementSchema`：

- `visible` 必须为布尔值。
- `anchor` 必须是已知锚点。
- `offsetX` / `offsetY` 必须是有限数字。
- `size.width` / `size.height` 可选但必须 > 0。
- `scale` 可选但必须 > 0。

`HudResolvedTheme` 在此基础上扩展语义层：

| 语义部分 | 字段 | 约束 |
|---|---|---|
| 颜色 | 文本主次、双方队伍色、危险警告成功未知、C4 起爆与拆弹 | 全部为 `#RRGGBB` |
| 表面 | primary、strong、opacity、borderOpacity | opacity 位于 `[0, 1]` |
| 圆角 | sm、md、lg | 非负且 ≤ 128 |
| 字体 | fontFamily | 严格为 `Inter` |

`HudResolvedPreset` 使用 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION`，并把 `layoutId` / `themeId` 与 `layout.id` / `theme.id` 保持一致性作为快照边界。

**章节来源**
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)
- [types.ts:60-158](file://packages/hud-config/src/types.ts#L60-L158)

## 文档解析流程

`parseHudConfigDocument` 是整个 JSON 文档进入应用时的核心入口。

### 处理顺序

```mermaid
flowchart TD
    Start["接收 unknown JSON"] --> Parse["Zod 解析 hudConfigDocumentSchema"]
    Parse --> UniqueLayouts["校验 customLayouts 自定义 ID 唯一"]
    UniqueLayouts --> UniqueThemes["校验 customThemes 自定义 ID 唯一"]
    UniqueThemes --> UniquePresets["校验 customPresets 自定义 ID 唯一"]
    UniquePresets --> MergeLayouts["内置布局与自定义布局合并入 Map"]
    MergeLayouts --> MergeThemes["内置外观与自定义外观合并入 Map"]
    MergeThemes --> ValidatePresetRefs["逐个校验 preset 引用布局与外观"]
    ValidatePresetRefs --> CheckActive{"activePreset 是否为 custom"}
    CheckActive -->|否| ReturnDocs["返回精简后的文档"]
    CheckActive -->|是| ValidateSnapshot["解析并校验 resolved snapshot"]
    ValidateSnapshot --> IdMatch{"snapshot.preset.id 等于 sourceId"}
    IdMatch -->|否| ThrowIdMismatch["抛出 sourceId 与 snapshot.preset.id 不一致"]
    IdMatch -->|是| ReturnDocs
```

**图表来源**
- [document.ts:15-68](file://packages/hud-config/src/document.ts#L15-L68)

### 关键规则

1. 自定义资源的 `id` 不能以 `builtin:` 开头。
2. `customLayouts`、`customThemes`、`customPresets` 内部不能出现重复 ID。
3. 自定义布局与自定义外观在返回前会剔除 `builtin:` 前缀的资源，避免暴露内部命名。
4. `customPresets` 中的 `layoutId` / `themeId` 必须在合并后的 Map 中。
5. 当 `activePreset.kind === 'custom'`：
   - `sourceId` 必须存在于已解析的 `customPresets` 集合。
   - snapshot 必须通过 `parseHudResolvedPreset`。
   - `parsed.activePreset.sourceId` 必须等于 `snapshot.preset.id`。
6. `createDefaultHudConfigDocument()` 输出当前 schema 版本、空的自定义资源，以及指向 `BUILTIN_PRESET_ID` 的内置 active preset。

注意：`document.ts` 中主动使用 schema version 校验的是外层 `hudConfigDocumentSchema`；其 `customLayouts`、`customThemes`、`customPresets` 的逐项 strict 校验会在后续 `parseHudLayout`、`parseHudPreset` 等函数处继续执行。

**章节来源**
- [document.ts:15-68](file://packages/hud-config/src/document.ts#L15-L68)
- [schemas.ts:120-167](file://packages/hud-config/src/schemas.ts#L120-L167)

## 组件描述符框架

`defineHudWidgetDescriptor` 是一个框架中性工厂。它负责建立 `supportedVariants`、`defaultVariant`、`settingsSchemaByVariant`、`defaultSettingsByVariant`、`variantLabels`、`dimensionsByVariant`、`editorControls` 之间的完整性契约，并注册 `validateSettings` 解析分派。

### 完备性断言

| 检查 | 失败原因 |
|---|---|
| `supportedVariants` 有重复值 | “组件 … supportedVariants 不得重复” |
| `defaultVariant` 不在 `supportedVariants` | “component defaultVariant 必须属于 supportedVariants” |
| `settingsSchemaByVariant` 与 variants 数量或成员不一致 | “必须为每个 supported variant 提供独立 settings schema” |
| `defaultSettingsByVariant` 与 variants 不一致 | “defaults 与 variants 不一致” |
| `variantLabels` 与 variants 不一致 | “variant labels 与 variants 不一致” |
| `dimensionsByVariant` 与 variants 不一致 | “组件尺寸与 variants 不一致” |
| 某 variant 缺少 label | “Variant 缺少名称” |

### 尺寸约束

每个 variant 的 `{ width, height }` 必须：

1. 为有限数字；
2. 大于 0；
3. 不超过 `HUD_CANVAS_WIDTH` / `HUD_CANVAS_HEIGHT`。

### Defaults 必须完整

对每个 variant，会用 `settingsSchemaByVariant` 解析 `defaultSettingsByVariant`，再用 `canonicalJson` 与原始 defaults 做稳定字符串比较。若 schema 的 transform 改变了键或值，则说明 defaults 不完整或未正确对齐 schema。

### editorControls 去重与类型匹配

`editorControls` 针对每个 variant 执行：

1. `control.variants` 必须非空且全部属于 `supportedVariants`。
2. 只对命中当前 variant 的 control 参与校验。
3. `control.path` 在同一 descriptor 内不可重复。
4. `boolean` 类型的 control 必须读取布尔默认值。
5. 其他类型为 string，并使用 `option.value` 作为取值域。
6. `options` 不能为空、不能有重复 value，且必须包含默认值。
7. 把控制可能取到的每个值注入 defaults，再调用 parser，从而进行取值有效性验证。

### 运行时 validateSettings

返回函数的入口签名是 `(value) => HudWidgetSettings`：

1. 先用 `hudWidgetSettingsSchema` 校验 envelope。
2. 判断 `variant` 是否在 `supportedVariants`。
3. 根据 variant 取得 `settingsSchemaByVariant`。
4. 返回 `{ variant, settings }`。

这一约定使 widget 实现可以信任传入的 `envelope` 已经经过组件自己的变体和字段约束。

```mermaid
flowchart TD
    Define["defineHudWidgetDescriptor(definition)"] --> SupportCheck["检查 supportedVariants 无重复"]
    SupportCheck --> DefaultVariant{"defaultVariant 是否合法"}
    DefaultVariant -->|否| ErrorSupport["抛出支持集合错误"]
    DefaultVariant -->|是| ParserCheck["检查 settings schema 数量与成员"]
    ParserCheck --> DefaultsCheck["检查 defaults 与 variants 一致"]
    DefaultsCheck --> LabelCheck["检查 variant labels 一致"]
    LabelCheck --> DimensionCheck["检查 dimensionsByVariant 一致"]
    DimensionCheck --> CanvasLimit["检查宽高为正且不超出画布"]
    CanvasLimit --> ControlsLoop["遍历每个 variant 检查 editorControls"]
    ControlsLoop --> ValidateFactory["构造 validateSettings 解析工厂"]
    ValidateFactory --> Return["返回完整 descriptor"]
```

**图表来源**
- [widget-descriptor.ts:17-112](file://packages/hud-config/src/widget-descriptor.ts#L17-L112)
- [canonical-json.ts:1-9](file://packages/hud-config/src/canonical-json.ts#L1-L9)
- [constants.ts:4-5](file://packages/hud-config/src/constants.ts#L4-L5)

**章节来源**
- [widget-descriptor.ts:17-112](file://packages/hud-config/src/widget-descriptor.ts#L17-L112)

## 内置组件注册表

`widget-registry.ts` 不仅注册标签，还通过 `widgetContract(id)` 把 `id` 映射到具体 schema、label 映射、styled widgets 判定、变体集合、默认值与 editor controls 生成逻辑。

### schema 分类

| 组件 | schema |
|---|---|
| `radar` | `radarWidgetSettingsSchema` |
| `team-ct-rail` / `team-t-rail` | `playerRailSettingsSchema` |
| `focused-player` | `focusedPlayerSettingsSchema` 或 `minimalFocusedPlayerSettingsSchema` |
| `top-score-bar` | `topScoreBarSettingsSchema` |
| 其他 | `emptyWidgetSettingsSchema` |

`playerRailSettingsSchema` 包含：

| 字段 | 类型 | 默认值 |
|---|---|---|
| `showTeamName` | boolean | `true` |
| `showAvatar` | boolean | `true` |
| `showMoney` | boolean | `true` |
| `showLoadout` | boolean | `true` |
| `showUtility` | boolean | `true` |
| `showTeamSummary` | boolean | `true` |
| `showAllChat` | boolean | `true` |
| `showBombPrediction` | boolean | `true` |
| `deadInformation` | `'stats' \| 'minimal'` | `'stats'` |

`focusedPlayerSettingsSchema` 包含 `showMedia`、`showMetrics`、`showReserveAmmo`；`minimalFocusedPlayerSettingsSchema` 只暴露 `showReserveAmmo`，并且默认关闭。

### focusedPlayerPresentationSettings 契约

该函数先通过 `getHudWidgetDescriptor('focused-player').validateSettings(envelope)` 分派到组件解析器。

- 如果 `variant === 'minimal'`，则固定 `showMedia: false` 与 `showMetrics: false`，并解析最小设置集。
- 否则解析完整 `focusedPlayerSettingsSchema`。

这表示“minimal 变体”在数据结构层面的承诺是不提供媒体区和指标区，渲染端不应再打开这些区域。

### widgetContract 行为

1. **id 选择器**：按 `radar`、左右队选手栏、`focused-player`、`top-score-bar` 选择 schema；其余组件使用空 schema。
2. **labels**：把 `showTeamName`、`showAvatar`、`showMoney`、`showLoadout`、`showUtility`、`showTeamSummary`、`showAllChat`、`showBombPrediction`、`showMedia`、`showMetrics`、`showReserveAmmo`、`showTeamLogo`、`showSeriesWins`、`showAliveMatchup`、`showTimeout`、`showObjectiveAuxiliary` 映射为中文编辑标签。
3. **styled widgets**：雷达、比分条、两个选手栏、当前观察选手、系列条、冻结期详情、回合历史会被标记为 styled。
4. **variants**：
   - `focused-player` 拥有 `default` 与 `minimal`。
   - 所有 styled widgets 追加 `HUD_BROADCAST_STYLES`：`ewc`、`iem`、`perfectworld`、`esl`。
   - 非 styled widgets 只有 `default`。
5. **editorControls**：
   - 跳过 `showAllChat`。
   - `zoomMode` 生成 select 控件，选项为 `full-map` 与 `auto`。
   - `deadInformation` 生成 select 控件，选项为 `stats` 与 `minimal`。
   - 其余字段生成 boolean 控件，并按以下 style 过滤：
     - `focused-player` 中除 `showReserveAmmo` 以外的字段禁用 `minimal`。
     - `team-ct-rail` / `team-t-rail` 中 `showTeamName` 禁止 `perfectworld`。
     - `top-score-bar` 的 `showSeriesWins` 与 `showAliveMatchup` 也屏蔽 `perfectworld`。
     - `focused-player` 的 `showReserveAmmo` 屏蔽 `esl`。
6. **变体 schema 与默认值**：
   - `default` 始终写入 schema 解析器。
   - styled widgets 对每个广播风格复制一份 schema 解析器与 clone 后的默认值。
   - `focused-player` 增加 minimal 变体的 schema 与默认值；并将 `default`、`ewc`、`esl`、`iem` 默认的 `showMetrics` 设为 `false`。
   - `team-ct-rail` / `team-t-rail` 把 `perfectworld` 默认的 `showTeamName` 设为 `false`。

**章节来源**
- [widget-registry.ts:1-200](file://packages/hud-config/src/widget-registry.ts#L1-L200)
- [types.ts:100-158](file://packages/hud-config/src/types.ts#L100-L158)

## 几何与布局分辨率

`geometry.ts` 负责把“锚点 + 偏移”转换为画布矩形，并在边界上裁剪、反求偏移。

### 默认 Placement

`DEFAULT_PLACEMENTS` 为每个 `HudWidgetId` 提供初始可见性、锚点与偏移。其中 `radar` 显式提供 `400 × 400` 的正方形尺寸。其余未定义 `size` 的组件由 `WIDGET_DIMENSIONS` 补齐。

### 尺寸合并

`getWidgetDimensions(id, placement)`：

1. 若 placement 自带 `size`，优先使用。
2. 否则回退到 `WIDGET_DIMENSIONS[id]`。

这意味着布局可以覆盖组件的默认尺寸，但会被后续布局分辨率进一步规范化。

### 锚点与裁剪

- `anchorPoint(anchor)` 把锚点归一化为画布上的对齐点。
- `placementToUnclampedBox` 用对齐点、尺寸与 offset 计算原始矩形。
- `placementToBox` 调用 `clampWidgetBox` 得到可视矩形。
- `clampWidgetBox` 把宽高限制在画布以内，并把左上坐标限制为画布边界内。
- `placementFromBox` 把矩形转回 placement。
- `normalizeHudPlacement` 把任意 placement 规范化为落在画布内的等效 placement。

### 越界诊断

`validatePlacementWithinCanvas` 先计算 unclamped box，再与 clamped box 比较。只要 `left`、`top`、`width`、`height` 任一发生变化，就抛出“组件位置或尺寸超出 1920 × 1080 画布边界”。这是排查“组件被截断”的直接线索。

### Radar 特殊规则

- `resizeRadarPlacement` 要求 placement 已有 square size，否则会抛出“Radar placement 缺少 square size”。
- resize 时会把新尺寸限制在 `[grid || 1, min(HUD_CANVAS_WIDTH, HUD_CANVAS_HEIGHT)]`。
- `placementFromBox` 只在 radar 且 base 带 `size` 时才回填尺寸。

`variant-layout.ts` 在此基础上做变体尺寸合并：

- `resolveHudVariantLayout` 遍历 `layout.widgets`。
- 若 `descriptor.resizePolicy !== 'none'`，保留现有 placement。
- 否则取出 `dimensionsByVariant[variant]`。
- 若当前宽高已经相等，直接复用 placement。
- 否则调用 `normalizeHudPlacement(id, { ...placement, size: dimensions })`。

`validateHudVariantLayout` 用于已冻结快照校验：

- 忽略 `resizePolicy !== 'none'` 的组件。
- 如果 saved 的 current 就是 `default` 且等于全局 `WIDGET_DIMENSIONS`，视为兼容快照。
- 否则要求当前宽高与 expected 的 variant 尺寸完全一致。

**章节来源**
- [geometry.ts:1-175](file://packages/hud-config/src/geometry.ts#L1-L175)
- [variant-layout.ts:1-43](file://packages/hud-config/src/variant-layout.ts#L1-L43)
- [widget-dimensions.ts:1-26](file://packages/hud-config/src/widget-dimensions.ts#L1-L26)

## 主题配方与可复现序列化

### 主题配方计算

`theme-recipe.ts` 提供：

| 导出 | 作用 |
|---|---|
| `HUD_THEME_RECIPE_REGISTRY` | `mizar-default` 加全部广播风格配方，且整体被 deepFreeze |
| `resolveHudThemeRecipe(theme)` | 找到配方，并把 theme 拷贝后填充 `semantic` |

处理规则：

1. `theme.recipe` 在注册表中找不到时使用 `DEFAULT_THEME_RECIPE`。
2. `cloneJson(theme)` 防止污染传入的主题对象。
3. `semantic.colors` 来自配方的 `colors`。
4. `semantic.surface` 来自 `surfaces[panelStyle]`。
5. `semantic.radius` 来自 `radii[cornerStyle]`。
6. `semantic.fontFamily` 严格取自配方。

这意味着 `panelStyle` 和 `cornerStyle` 的值必须能够命中主题配方中的 surface 与 radius 分组。

### canonicalJson 的稳定比较

`canonicalJson`：

- 将 null、primitive 走原生 `JSON.stringify`。
- 数组递归序列化。
- 对象按键排序后生成紧凑字符串。

它被用在两个语义上：

1. `widget-descriptor.ts` 保证 `canonicalJson(settings) === canonicalJson(defaults)`，从而确认 defaults 未被 schema 转换改写。
2. `validation.ts` 确保 `Resolved settings` 没有因为 defaults 被重新解析而改变内容，从而拒绝不完整的 snapshot settings。

**章节来源**
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [canonical-json.ts:1-9](file://packages/hud-config/src/canonical-json.ts#L1-L9)

## 预设包导入实例化

`preset-pack.ts` 定义了可在编辑器之间传输的最小资产格式。

### 包元数据

| 常量 | 值 | 含义 |
|---|---|---|
| `HUD_PRESET_PACK_FORMAT` | `mizar-hud-preset` | 包格式标识 |
| `HUD_PRESET_PACK_VERSION` | 1 | 包版本 |
| `HUD_PRESET_PACK_MAX_BYTES` | 256 KiB | 最大字节数 |

包的必需字段：

| 字段 | 类型 | 必填 |
|---|---|---|
| `format` | 字面量 | 是 |
| `formatVersion` | 字面量 | 是 |
| `preset` | `HudPreset` | 是 |
| `layout` | `HudLayout` | 是 |
| `theme` | `HudTheme` | 是 |

### 解析与体积校验

`readHudPresetPack(text)` 先对原始文本编码成 UTF-8 字节数。超过 256 KiB 时抛出“预设文件不能超过 256 KiB”，然后才执行 `JSON.parse` 与 schema 校验。

`parseHudPresetPack(value)` 会：

1. 再次校验体积上限；
2. 解析 schema；
3. 调用 `parseHudPreset(parsed.preset)`；
4. 调用 `parseHudLayout(parsed.layout)`；
5. 校验 `preset.layoutId === layout.id`；
6. 校验 `preset.themeId === theme.id`；
7. 把 layout 送入 `resolveHudVariantLayout(layout, preset.widgets)`。

因此，“布局或外观引用不一致”的错误既可能来自 schema，也可能来自这两个显式一致性断言。

### instantiateHudPresetPack 的新关联

当用户要把共享预设包导入到自己的工作空间时，必须通过 `instantiateHudPresetPack`：

- 使用提供的 `createId()` 重写 `layout.id` 与 `layout.name`；
- 同样重写 `theme.id` 与 `theme.name`；
- 重写 `preset.id` 与 `preset.name`；
- 把 `preset.layoutId` / `preset.themeId` 指向本次生成的新 id。

该接口不返回 snapshot。snapshot 只能在 `resolver.ts` 的 `resolveHudPreset` 中生成。

```mermaid
sequenceDiagram
    participant Author as "预设作者"
    participant Reader as "读入程序"
    participant Pack as "parseHudPresetPack"
    participant Builder as "instantiateHudPresetPack"
    participant Resolver as "resolveHudPreset"

    Author->>Reader: 提交 JSON 文本
    Reader->>Reader: 检查 UTF-8 字节数是否 ≤ 256 KiB
    Reader->>Pack: parseHudPresetPack(JSON)
    Pack-->>Reader: preset/layout/theme
    Reader->>Builder: 提供 createId()
    Builder-->>Reader: 新 preset/layout/theme
    Reader->>Resolver: resolveHudPreset(preset, layout, theme)
    Resolver-->>Reader: HudResolvedPreset
```

**图表来源**
- [preset-pack.ts:20-77](file://packages/hud-config/src/preset-pack.ts#L20-L77)
- [resolver.ts:31-61](file://packages/hud-config/src/resolver.ts#L31-L61)

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)
- [schemas.ts:77-91](file://packages/hud-config/src/schemas.ts#L77-L91)

## 活动预设解析器

`resolver.ts` 是从文档到最终渲染态的桥梁。

### resolveHudTheme

它只做一层薄包装：

- 调用 `resolveHudThemeRecipe(theme)`；
- 把 `HudTheme` 升级为 `HudResolvedTheme`；
- 不参与任何 id 一致性校验。

### resolveHudPreset

该函数负责三件事：

1. 分别用 `parseHudLayout`、`parseHudPreset`、`hudThemeSchema` 解析输入。
2. 校验：
   - `parsedPreset.layoutId === parsedLayout.id`；
   - `parsedPreset.themeId === parsedTheme.id`。
3. 构建快照：
   - `schemaVersion` 固定为 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION`；
   - `preset` 保存 trimmed 名称与引用 id；
   - `layout` 调用 `cloneJson(resolveHudVariantLayout(...))`；
   - `theme` 调用 `resolveHudTheme`；
   - `widgets` 调用 `cloneJson(parsedPreset.widgets)`。

`cloneJson` 是防泄漏约定：resolved snapshot 不应该再持有调用方传入的原始布局、主题或 widgets 引用。

### resolveActiveHudPreset

| 条件 | 行为 |
|---|---|
| `activePreset.kind === 'custom'` | 直接 clone 并返回 `activePreset.snapshot` |
| 否则 | 调用 `getBuiltinResolvedPreset(sourceId)` |

注意：这里不会重新运行 `parseHudConfigDocument` 的 custom resources 校验，因为它期望传入已经是 `HudConfigDocument` 的有效状态；实际调用者通常需要先把 JSON 交给 `parseHudConfigDocument`。

### resetLayoutDraft / resetThemeDraft / resetPresetDraft

这三个重置函数都遵循相同语义：

1. 从内置原型获取模板；
2. 覆盖掉 `id`；
3. 覆盖掉 `name`。

这保证了 UI 重置时不破坏用户已有的主键或业务 name。

### getBuiltinResolvedPreset

如果 `id` 未在 `getBuiltinPresets()` 中找到，抛出“未知内置 HUD 预设：…”。随后依次查找 theme 与 layout，再通过 `resolveHudPreset` 生成最终快照。

```mermaid
flowchart TD
    Input["document 或 raw preset/layout/theme"] --> Kind{"activePreset.kind"}
    Kind -->|custom| Clone["返回 clone(snapshot)"]
    Kind -->|builtin| Find["按 sourceId 查找内置预设"]
    Find --> Found{"是否存在"}
    Found -->|否| ThrowUnknown["抛出未知内置预设错误"]
    Found -->|是| Resolve["resolveHudPreset(preset, layout, theme)"]
    Resolve --> Freeze["写入 resolved snapshot"]
    Freeze --> Output["HudResolvedPreset"]
```

**图表来源**
- [resolver.ts:26-92](file://packages/hud-config/src/resolver.ts#L26-L92)

**章节来源**
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)

## 依赖关系分析

`@mizar/hud-config` 内部存在明确的单向依赖方向。

```mermaid
graph LR
    Constants["constants.ts"] --> Schemas["schemas.ts"]
    Constants --> Types["types.ts"]
    Constants --> WidgetRegistry["widget-registry.ts"]
    Constants --> Geometry["geometry.ts"]
    Schemas --> Validation["validation.ts"]
    Schemas --> Document["document.ts"]
    Schemas --> Resolver["resolver.ts"]
    Types --> Validation
    Types --> Resolver
    Types --> Validator["validator 使用 types"]
    Json["json.ts"] --> VariantLayout["variant-layout.ts"]
    Json --> Resolver
    Canonical["canonical-json.ts"] --> WidgetDescriptor["widget-descriptor.ts"]
    Canonical --> Validation
    WidgetRegistry --> WidgetDescriptor
    Geometry --> VariantLayout
    VariantLayout --> Validation
    VariantLayout --> Resolver
    ThemeRecipe["theme-recipe.ts"] --> Resolver
    Builtins["builtins.ts"] --> Document
    Builtins --> Resolver
    PresetPack["preset-pack.ts"] --> VariantLayout
    PresetPack --> Resolver
```

主要依赖特征：

1. `constants.ts` 是叶节点。
2. `types.ts` 被 schema、validation、resolver、widget descriptor、widget registry 共同消费。
3. `widget-registry.ts` 反向依赖 `widget-descriptor.ts`，但后者不知道具体组件。
4. `validation.ts` 同时依赖 geometry、variant-layout、widget-registry 与 canonical-json，因此它是较深的聚合层。
5. `resolver.ts` 聚合 document、builtins、theme-recipe、variant-layout 与 validation。
6. `preset-pack.ts` 通过 `instantiateHudPresetPack` 向 resolver 提供已改 id 的轻量资源，而不是直接构造 snapshot。

**图表来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)

**章节来源**
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)

## 错误处理汇总

下表按照错误来源分层整理。

| 场景 | 错误提示 | 触发位置 |
|---|---|---|
| 自定义布局的 id 重复 | `布局 自定义资源 ID 不得重复：<id>` | `assertUniqueCustomIds` |
| 自定义外观的 id 重复 | `外观 自定义资源 ID 不得重复：<id>` | `assertUniqueCustomIds` |
| 自定义预设的 id 重复 | `预设 自定义资源 ID 不得重复：<id>` | `assertUniqueCustomIds` |
| 自定义资源使用 `builtin:` 前缀 | `<kind> 自定义资源不得使用 builtin: ID` | `assertUniqueCustomIds` |
| 布局引用不存在 | `HudPreset 引用不存在的布局：<layoutId>` | `parseHudConfigDocument` |
| 外观引用不存在 | `HudPreset 引用不存在的外观：<themeId>` | `parseHudConfigDocument` |
| 活动预设引用不存在 | `activePreset 引用不存在的预设：<sourceId>` | `parseHudConfigDocument` |
| 活动 preset snapshot id 不一致 | `activePreset.sourceId 与 resolved snapshot 的 preset.id 不一致` | `parseHudConfigDocument` |
| Layout widgets 未完整 | `HudLayout 必须完整包含第一版组件 Registry` | `parseHudLayout` |
| Layout 缺少某个 widget | `HudLayout 缺少组件：<id>` | `parseHudLayout` |
| Widget 不接受 scale | `组件 <id> 不允许持久化 scale` | `parseHudLayout` |
| Widget 不允许调整尺寸 | `组件 <id> 不允许调整尺寸` | `parseHudLayout` |
| Square 尺寸缺失 | `<label> 必须显式保存正方形尺寸` | `parseHudLayout` |
| Square 尺寸非方形 | `<label> 只能使用正方形尺寸` | `parseHudLayout` |
| 不支持的尺寸策略 | `第一版暂不支持组件 <id> 的 <resizePolicy> 尺寸策略` | `parseHudLayout` |
| Placement 超出画布 | `组件 <id> 的位置或尺寸超出 1920 × 1080 画布边界` | `validatePlacementWithinCanvas` |
| Preset widgets 未完整 | `HudPreset 必须完整包含第一版组件 Registry` | `parseHudPreset` |
| Preset 缺少 widget settings | `HudPreset 缺少组件设置：<id>` | `parseHudPreset` |
| Resolved widgets 未完整 | `HudResolvedPreset 必须完整包含第一版组件 Registry` | `parseHudResolvedPreset` |
| Resolved 缺少 widget settings | `HudResolvedPreset 缺少组件设置：<id>` | `parseHudResolvedPreset` |
| Resolved layout id 不一致 | `HudResolvedPreset 的 layoutId 与布局 ID 不一致` | `parseHudResolvedPreset` |
| Resolved theme id 不一致 | `HudResolvedPreset 的 themeId 与外观 ID 不一致` | `parseHudResolvedPreset` |
| Resolved settings 被 defaults 改写 | `Resolved settings 必须完整，不能按当前 defaults 归一化` | `parseHudResolvedPreset` |
| 组件尺寸与 variant 不一致 | `组件 <id> 的尺寸与 variant 不一致` | `validateHudVariantLayout` |
| 组件 supportedVariants 重复 | `组件 <id> 的 supportedVariants 不得重复` | `defineHudWidgetDescriptor` |
| defaultVariant 不在支持集中 | `组件 <id> 的 defaultVariant 必须属于 supportedVariants` | `defineHudWidgetDescriptor` |
| settings schema 与 variants 不一致 | `组件 <id> 必须为每个 supported variant 提供独立 settings schema` | `defineHudWidgetDescriptor` |
| defaults 与 variants 不一致 | `组件 <id> 的 defaults 与 variants 不一致` | `defineHudWidgetDescriptor` |
| variant labels 不一致 | `组件 <id> 的 variant labels 与 variants 不一致` | `defineHudWidgetDescriptor` |
| dimensionsByVariant 不一致 | `组件尺寸与 variants 不一致` | `defineHudWidgetDescriptor` |
| 组件尺寸超画布 | `组件尺寸超出支持范围` | `defineHudWidgetDescriptor` |
| 缺少 variant label | `Variant 缺少名称` | `defineHudWidgetDescriptor` |
| control variant 无效 | `Control variant 无效` | `defineHudWidgetDescriptor` |
| control path 重复 | `Control path 重复` | `defineHudWidgetDescriptor` |
| control 类型与默认值不一致 | `Control 与 setting 类型不一致` | `defineHudWidgetDescriptor` |
| control 缺少合法默认值 | `Control 缺少合法默认值` | `defineHudWidgetDescriptor` |
| 运行时不支持 variant | `组件 <id> 不支持 variant：<variant>` | `defineHudWidgetDescriptor.validateSettings` |
| 运行时缺少 variant schema | `组件 <id> 缺少 variant settings schema：<variant>` | `defineHudWidgetDescriptor.validateSettings` |
| Layout 与 preset 引用不一致 | `HudPreset 与 HudLayout 引用不一致` | `resolveHudPreset` |
| Theme 与 preset 引用不一致 | `HudPreset 与 HudTheme 引用不一致` | `resolveHudPreset` |
| 预设文件过大 | `预设文件不能超过 256 KiB` | `parseHudPresetPack` / `readHudPresetPack` |
| 包内布局或外观引用不一致 | `预设文件中的布局或外观引用不一致` | `parseHudPresetPack` |
| Radar resize 缺少方形尺寸 | `Radar placement 缺少 square size` | `resizeRadarPlacement` |
| 未知内置预设 | `未知内置 HUD 预设：<id>` | `getBuiltinResolvedPreset` |

关于 `renderer availability`：`HudWidgetDescriptor.rendererAvailability` 的类型是 `'implemented' | 'unimplemented'`，用于描述组件是否已实现渲染能力。当前文档对象与 resolver 并未在该路径上做可用性分支，因此这类差异应由上层 UI 或 `hud-view` 层依据此字段决定是否显示渲染器。

**章节来源**
- [document.ts:15-68](file://packages/hud-config/src/document.ts#L15-L68)
- [validation.ts:9-80](file://packages/hud-config/src/validation.ts#L9-L80)
- [widget-descriptor.ts:17-112](file://packages/hud-config/src/widget-descriptor.ts#L17-L112)
- [geometry.ts:61-175](file://packages/hud-config/src/geometry.ts#L61-L175)
- [preset-pack.ts:33-77](file://packages/hud-config/src/preset-pack.ts#L33-L77)
- [resolver.ts:31-92](file://packages/hud-config/src/resolver.ts#L31-L92)

## 最小使用流程

最安全、与源码行为一致的端到端用法如下。

```mermaid
flowchart LR
    A["JSON 文本"] --> B["readHudPresetPack"]
    B --> C["parseHudConfigDocument"]
    C --> D["resolveActiveHudPreset"]
    D --> E["resolvedPreset.layout"]
    D --> F["resolvedPreset.widgets"]
    D --> G["resolvedPreset.theme"]
    E --> H["React HUD 组件"]
    F --> H
    G --> H
```

### 步骤 1：读取预设包

- 若只有一个本地 `preset/layout/theme`，可直接构造 `createHudPresetPack(preset, layout, theme)`。
- 若从文件或网络收到文本，应使用 `readHudPresetPack`，它会先执行 UTF-8 字节大小检查，再进行 JSON 解析与 schema 校验。
- 若需要让该包成为使用者工作空间的独立副本，必须调用 `instantiateHudPresetPack(value, createId)`，由上层提供 `createId()` 重写 `id` 与 `name`，并更新 `preset.layoutId` / `preset.themeId`。

### 步骤 2：解析文档

调用 `parseHudConfigDocument(document)`。它会：

1. 校验 `schemaVersion`；
2. 校验自定义资源 id 唯一性与前缀；
3. 合并内置与自定义 layout、theme；
4. 校验 `customPresets` 引用的 layout 与 theme；
5. 校验 `activePreset.kind === 'custom'` 时的 snapshot 一致性；
6. 返回精简后的 `customLayouts` / `customThemes`。

### 步骤 3：解析活动预设

- 如果 `activePreset.kind === 'custom'`，使用 `cloneJson(activePreset.snapshot)`。
- 如果是 `builtin`，调用 `getBuiltinResolvedPreset(sourceId)`。
- 如果需要自己组合，则调用 `resolveHudPreset(preset, layout, theme)`。

此时会得到稳定的 `HudResolvedPreset`，其 `schemaVersion` 为 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION`。

### 步骤 4：交给 React 组件

上游应直接消费：

| 字段 | 用途 |
|---|---|
| `resolvedPreset.layout` | 组件 anchors、offsets、fixed sizes |
| `resolvedPreset.widgets` | 组件 variant 与经组件 schema 校验的 settings |
| `resolvedPreset.theme` | brandColor、panelStyle、cornerStyle 及 semantic 颜色 |

不要直接使用用户提供的 `HudTheme` 原始对象，也不要修改 returned snapshot。snapshot 通过 `cloneJson` 生成，应保持只读。

**章节来源**
- [preset-pack.ts:20-77](file://packages/hud-config/src/preset-pack.ts#L20-L77)
- [document.ts:15-68](file://packages/hud-config/src/document.ts#L15-L68)
- [resolver.ts:26-92](file://packages/hud-config/src/resolver.ts#L26-L92)
- [json.ts:1-25](file://packages/hud-config/src/json.ts#L1-L25)

## 结论

`@mizar/hud-config` 的核心价值是把“作者 JSON”逐层收敛为一份不可被后续版本重新解释的 `HudResolvedPreset`。这套机制的关键设计点包括：

1. `constants.ts` 集中定义画布、枚举、内置 ID 与广播风格。
2. `schemas.ts` 提供输入骨架，`validation.ts` 承担 registry 完备性、尺寸策略、画布边界与 resolved snapshot 不可变性检查。
3. `document.ts` 负责自定义 ID 白名单、内置与自定义 Map 合并、preset 引用一致性，以及 `activePreset` 的二次 snapshot 校验。
4. `widget-descriptor.ts` 用一组完备性断言保证 variant、schema、defaults、labels、dimensions、editorControls 完全对齐。
5. `widget-registry.ts` 把 id、schema、label、变体、styled 风格、editor controls、broadcast style 过滤整合为一个组件侧视图。
6. `geometry.ts` 与 `variant-layout.ts` 把 anchoring、grid snapping、canvas clipping 与 variant envelope 合并成确定性的 layout。
7. `theme-recipe.ts` 把面板与圆角风格展开为语义颜色与 surface。
8. `preset-pack.ts` 限制为 256 KiB、严格 format 与引用一致性，并通过 `instantiateHudPresetPack` 隔离 id。
9. `resolver.ts` 是唯一生成 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION` 的位置，并在找不到内置预设时提供明确错误。

对外部贡献者的建议是：新增字段时优先补充 schema、editor controls、variant defaults、尺寸范围、canonical-json 比较与对应的错误信息，而不是仅在渲染层接受更多值。这样能保证 JSON 文本、打包、校验与最终渲染保持同一份权威契约。