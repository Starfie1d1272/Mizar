# Radar 与 HUD 可视化包

<cite>
**本文引用的文件**   
- [index.ts](file://packages/radar/src/index.ts)
- [frame.ts](file://packages/radar/src/frame.ts)
- [project-frame.ts](file://packages/radar/src/project-frame.ts)
- [public-projection.ts](file://packages/radar/src/public-projection.ts)
- [map-geometry.ts](file://packages/radar/src/map-geometry.ts)
- [default-map-geometry-provider.ts](file://packages/radar/src/default-map-geometry-provider.ts)
- [index.ts](file://packages/hud-config/src/index.ts)
- [types.ts](file://packages/hud-config/src/types.ts)
- [schemas.ts](file://packages/hud-config/src/schemas.ts)
- [document.ts](file://packages/hud-config/src/document.ts)
- [widget-descriptor.ts](file://packages/hud-config/src/widget-descriptor.ts)
- [widget-registry.ts](file://packages/hud-config/src/widget-registry.ts)
- [geometry.ts](file://packages/hud-config/src/geometry.ts)
- [theme-recipe.ts](file://packages/hud-config/src/theme-recipe.ts)
- [canonical-json.ts](file://packages/hud-config/src/canonical-json.ts)
- [variant-layout.ts](file://packages/hud-config/src/variant-layout.ts)
- [preset-pack.ts](file://packages/hud-config/src/preset-pack.ts)
- [resolver.ts](file://packages/hud-config/src/resolver.ts)
- [validation.ts](file://packages/hud-config/src/validation.ts)
- [index.ts](file://packages/hud-view/src/index.ts)
- [GameplayHud.tsx](file://packages/hud-view/src/GameplayHud.tsx)
- [BpPresentation.tsx](file://packages/hud-view/src/BpPresentation.tsx)
- [ProgramView.tsx](file://packages/hud-view/src/ProgramView.tsx)
- [ProgramCanvas.tsx](file://packages/hud-view/src/ProgramCanvas.tsx)
- [ProgramSceneView.tsx](file://packages/hud-view/src/ProgramSceneView.tsx)
- [BroadcastArc.tsx](file://packages/hud-view/src/BroadcastArc.tsx)
- [StatsInsert.tsx](file://packages/hud-view/src/StatsInsert.tsx)
- [hud-renderer-registry.tsx](file://packages/hud-view/src/hud-renderer-registry.tsx)
- [presentation-boundary.ts](file://packages/hud-view/src/presentation-boundary.ts)
- [observer-hotkey.ts](file://packages/hud-view/src/observer-hotkey.ts)
- [assets.tsx](file://packages/hud-view/src/assets.tsx)
- [package.json](file://packages/design-tokens/package.json)
- [tokens.mjs](file://packages/design-tokens/scripts/tokens.mjs)
- [tokens.css](file://packages/design-tokens/generated/tokens.css)
- [base.tokens.json](file://packages/design-tokens/src/base.tokens.json)
</cite>

## 目录

1. [文档目标与适用读者](#文档目标与适用读者)
2. [项目结构与职责划分](#项目结构与职责划分)
3. [@mizar/radar：雷达坐标、地图几何与只读帧](#@mizarradar雷达坐标地图几何与只读帧)
4. [@mizar/hud-config：配置建模、解析与变体](#@mizarhud-config配置建模解析与变体)
5. [@mizar/hud-view：React 渲染与注册入口](#@mizardash-viewreact-渲染与注册入口)
6. [@mizar/design-tokens：Token 到 CSS 变量构建管线](#@mizardesign-tokenstoken-到-css-变量构建管线)
7. [端到端最小使用流程](#端到端最小使用流程)
8. [组件与依赖关系图](#组件与依赖关系图)
9. [性能与正确性特性](#性能与正确性特性)
10. [故障排查指南](#故障排查指南)
11. [维护建议](#维护建议)

### 文档目标与适用读者

本文面向三类读者：

| 角色 | 关注点 |
|---|---|
| 主持人或数据接入工程师 | 如何把 `ProgramSnapshot` 和雷达投影传入 `@mizar/hud-view` |
| HUD 预设作者 | 如何理解 `layout / theme / preset` 的校验、布局与主题配方 |
| Mizar 贡献者 | 如何让新 Widget 通过 `widget-descriptor` 和 `HUD_RENDERER_REGISTRY` 生效 |

四个包按“协议数据 → 配置建模 → React 渲染 → 样式基线”的顺序协作：

```mermaid
flowchart LR
    Protocol["游戏与协议帧<br/>ProgramSnapshot、RadarFrame"] --> Radar["@mizar/radar"]
    Radar --> Public["只读雷达投影"]
    ConfigDocument["hud-config JSON"] --> HudConfig["@mizar/hud-config"]
    HudConfig --> Resolved["已验证且冻结的快照"]
    Presets["Widget 描述符"] --> HudConfig
    Tokens["@mizar/design-tokens"] --> Styles["CSS 变量与设计系统"]
    GamePlay["@mizar/hud-view"] --> Styles
    GamePlay --> Resolved
    GamePlay --> Public
```

本说明不展开未出现在仓库中的第三方实现；所有类型签名、参数含义和失败路径均来自实际导出。

### 项目结构与职责划分

| 包 | 主要职责 | 关键输出 |
|---|---|---|
| `@mizar/radar` | 把遥测向量转换为受校准约束的归一化雷达坐标，并生成对外只读投影 | `RadarFrame`、`RadarProjectionInput`、`MapGeometryProvider`、`projectPublicRadarFrame` |
| `@mizar/hud-config` | 用 Zod + 描述符建模 HUD 文档、布局、主题、预设、变体与序列化 | `parseHudConfigDocument`、`defineHudWidgetDescriptor`、`resolveActiveHudPreset` |
| `@mizar/hud-view` | 根据已验证快照渲染比赛画面、禁选场景、数据页与可插拔 Widget | `ProgramView`、`GameplayHud`、`HUD_RENDERER_REGISTRY` |
| `@mizar/design-tokens` | 把结构化 Token 编译为稳定的 CSS 变量，供设计系统和 HUD 使用 | `generated/tokens.css` |

**章节来源**
- [index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)
- [index.ts:1-37](file://packages/hud-view/src/index.ts#L1-L37)
- [package.json:1-16](file://packages/design-tokens/package.json#L1-L16)

### @mizar/radar：雷达坐标、地图几何与只读帧

#### RadarFrame 与输入帧语义

`RadarFrame` 不是原始遥测副本，而是经过身份状态、新鲜度和基础聚合清洗后的投影视图。它包含以下字段：

| 字段 | 语义 | 典型用途 |
|---|---|---|
| `cursor` | 当前节目游标 | 判断展示生命周期 |
| `telemetryFreshness` | `awaiting`、`fresh`、`stale` | 旧画面或数据丢失时停止刷新 |
| `identityState` | 玩家身份匹配结果 | 身份失配时拒绝向外发布 |
| `mapName` | 游戏内地图名 | 决定调用哪个地图几何 |
| `observedPlayerSourceId` | 当前观察位 ID | 选择顶层或底层层 |
| `coverage` | 选手、C4、道具覆盖状态 | 诊断是否出现空数据 |
| `players` | 排序后选手 | 层决策和只读投影 |
| `bomb` | C4 对象或空 | 投射位置但不方向 |
| `grenades` | 已排序且火焰索引稳定 | 投射位置和火焰轨迹 |

`RadarPlayer` 保存选手标识、阵营、存活状态、生命值和装备信息；`activeWeapon` 仅在活跃武器唯一时给出名称、弹匣和武器状态。`RadarBomb` 同时保留 `state`、位置和持有者。`RadarGrenade` 增加速度、寿命、作用时间和火焰阵列。

`projectRadarFrame` 的输入 `RadarProjectionInput` 明确声明数据来源边界：`runtime` 提供安全和时序可见的运行时数据，`identity` 负责主从视角及 canonical 映射能力，`context` 可选但会影响显示名和队伍归属计算，`nowMonotonicMs` 与 `continuityPolicy` 共同判定是否处于安全新鲜窗口。若身份不是投影身份或 canonical 映射不可用，`canonicalPlayerId` 会回退为 `null`。

**章节来源**
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)

#### 地图几何抽象

`MapGeometry` 是整个投影模块的标定契约：

```mermaid
classDiagram
    class MapGeometry {
        +string mapKey
        +string calibrationRevision
        +object originWorld
        +number scaleWorldUnitsPerPixel
        +object referenceSize
        +RadarLayerRule layerRule
    }

    class MapGeometryProvider {
        +resolve(mapName) MapGeometry
    }

    class RadarCoordinate {
        +number x
        +number y
        +boolean outOfBounds
    }

    class RadarProjectedPosition {
        +number x
        +number y
        +boolean outOfBounds
        +RadarLayer layer
    }

    class RadarDirection {
        +number x
        +number y
    }

    class RadarLayerRule {
        +string kind
        +number splitZ
    }

    RadarProjectedPosition --|> RadarCoordinate
    MapGeometryProvider ..> MapGeometry : "返回"
    MapGeometry --> RadarLayerRule : "拥有"
```

`originWorld` 表示归一化坐标 `(0, 0)` 对应世界坐标系左上角；`scaleWorldUnitsPerPixel` 表示每个参考像素的世界单位数；`referenceSize.width` 与 `referenceSize.height` 不是屏幕尺寸，而是校准图像的宽度与高度。

`classifyRadarLayer` 对缺失 Z 值的行为有明确约定：单图层地图永远返回 `single`；若 `splitZ` 不是有限数则返回 `unknown`；否则由上游游戏数据分类器把 `default` 重映射为 `upper`。

`projectWorldPosition` 只在坐标分量与校准数值全部有限时才继续计算。X 直接来自归一化 X；Y 会根据宽高比补偿矩形参考图。最终 `outOfBounds` 基于开区间外侧判断，因此 `0` 和 `1` 仍属于边界内。

`projectWorldDirection` 把三维前向向量投影到水平面并归一化；长度为 `0` 或非有限值返回 `null`。Y 轴被取反，以匹配图像坐标系向下增量的假设。

`projectWorldRadius` 把世界半径除以有效参考像素宽度，因此世界尺寸相同的情况下，不同地图的校准比例会直接缩放半径像素。

**图表来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)

**章节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

#### defaultMapGeometryProvider 与地图支持范围

`defaultMapGeometryProvider.resolve` 会先对传入的地图名做规范化，再与 `SUPPORTED_RADAR_MAP_KEYS` 比对。不在支持列表的地图名返回 `null`。初始化阶段会请求 `@cs2-toolkit/game-data` 快照，并在缺少校准数据时抛出错误。

该 provider 提供两个重要常量：

| 常量 | 作用 |
|---|---|
| `SUPPORTED_RADAR_MAP_KEYS` | 外部雷达消费方（例如 RivalHub radar-view）的稳定兼容键集合 |
| `RADAR_CALIBRATION_REVISION` | 审计可用的雷达标定快照版本字符串 |

`toMapGeometry` 会把地图校准转为 `single` 或 `z-threshold` 规则，并把对象冻结。因此同一地图键不会产生可变几何，有利于 React key 缓存和比较逻辑。

**章节来源**
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)

#### 层决策与 public 只读投影

`selectActiveRadarLayer` 是无状态的地面层选择函数。优先使用聚焦选手位置；如果聚焦选手不可用、越界或为 `unknown`，则在存活选手中统计顶层与底层数量，数量相等时返回 `unknown`。动画和历史回放不得进入该分支——这一限制在导出处有注释保障。

`projectPublicRadarFrame` 是面向消费者的稳定层，其边界行为包括：

1. `telemetryFreshness` 不为 `fresh` 或身份为 `mismatch` 时返回 `null`。
2. 地图几何解析失败返回 `null`。
3. 越界或 `unknown` 层的点位统一丢弃，而不是填充默认坐标。
4. 仅存活选手计算朝向。
5. C4 与道具火焰同样按相同 `project` 函数过滤。
6. `calibrationRevision` 随所选几何一起暴露，便于外部调试地图版本差异。

返回值不含点击框、预测圆、平滑或生命周期猜测，这使该输出适合作为跨进程广播的公共契约。

```mermaid
flowchart TD
    Start(["接收 RadarFrame"]) --> Fresh{"遥测是否 fresh？"}
    Fresh -->|否| ReturnNull(["返回 null"])
    Fresh -->|是| ResolveMap["解析地图几何"]
    ResolveMap --> GeometryOk{"是否存在？"}
    GeometryOk -->|否| ReturnNull
    GeometryOk -->|是| ProjectPlayers["将选手位置归一化"]
    ProjectPlayers --> FilterPositions["丢弃越界与 unknown 层"]
    FilterPositions --> Direction{"选手存活？"}
    Direction -->|是| ComputeFacing["计算二维朝向"]
    Direction -->|否| SkipFacing["朝向为 null"]
    ComputeFacing --> Active["selectActiveRadarLayer 计算 activeLayer"]
    SkipFacing --> Active
    Active --> Output(["输出只读 radar 帧"])
    ReturnNull --> End(["结束"])
    Output --> End
```

**图表来源**
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [map-geometry.ts:100-143](file://packages/radar/src/map-geometry.ts#L100-L143)

**章节来源**
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

### @mizar/hud-config：配置建模、解析与变体

#### constants + types + schemas 的基线类型

`constants.ts` 定义画布 `1920 × 1080`、网格步长、Widget 标识、锚点、缩放策略、面板样式、圆角样式、内置预设、广播风格以及主题配方枚举。类型文件把 Zod 推断类型转换为对外稳定 API，同时补充 `HudResolvedTheme`、`HudResolvedPreset`、`HudEditorControl`、`HudWidgetDescriptor` 等运行期概念。

`schemas.ts` 采用逐层校验模式：

| Schema | 职责 | 失败时特征 |
|---|---|---|
| `hudLayoutSchema` | 固定 `schemaVersion`、ID、名称和 widgets 记录 | 新增未知字段会被 strict 拒绝 |
| `hudThemeSchema` | 颜色、面板、圆角、主题配方 | 非 `#RRGGBB` 颜色会标准化失败 |
| `hudWidgetSettingsSchema` | variant 与设置记录的最小信封 | 不允许多余字段 |
| `hudPresetSchema` | 预设在 layout 与 theme 上建立引用 | 引用不存在时会进一步校验 |
| `hudResolvedThemeSchema` | 已解析主题的语义闭包 | 已激活快照不接受旧版或残缺结构 |
| `hudResolvedPresetSchema` | 发布兼容性边界 | 旧版本拒绝且不重新计算主题 |
| `hudConfigDocumentSchema` | 文档总入口 | 支持 `builtin` 或 `custom` activePreset |

**章节来源**
- [constants.ts:1-51](file://packages/hud-config/src/constants.ts#L1-L51)
- [types.ts:1-158](file://packages/hud-config/src/types.ts#L1-L158)
- [schemas.ts:1-167](file://packages/hud-config/src/schemas.ts#L1-L167)

#### document.ts：配置文件解析顺序

`parseHudConfigDocument` 的解析顺序如下：

1. 校验整个文档结构。
2. 检查自定义布局、外观、预设中的重复 ID，并拒绝以 `builtin:` 开头的外部 ID。
3. 合并内置与自定义布局、主题。
4. 逐个解析自定义预设，然后断言它们引用的 layout 与 theme 存在。
5. 对 `custom` activePreset，再次校验 sourceId 与已解析快照中的 `preset.id` 一致。
6. 返回去掉 `builtin:` 资源前的自定义数组，并把解析后的 activePreset 替换进文档。

`createDefaultHudConfigDocument` 返回指向内置预设的基础文档。

**章节来源**
- [document.ts:1-68](file://packages/hud-config/src/document.ts#L1-L68)

#### widget-descriptor 与 widget-registry：Widget 声明机制

`defineHudWidgetDescriptor` 把开发者提供的精简定义封装为带 `validateSettings` 的完整描述符。构造阶段检查：

- `supportedVariants` 不得重复。
- `defaultVariant` 必须属于支持集合。
- 每个 variant 必须有独立 schema、默认值、标签和尺寸。
- 每个变体的尺寸必须在 `HUD_CANVAS_WIDTH / HUD_CANVAS_HEIGHT` 范围内，且宽高有限。
- `defaults` 经 `canonicalJson` 比较后不得引入默认值漂移。
- `editorControls` 的 path、类型、选项值与默认值必须与 schema 保持一致。

`widget-registry.ts` 不仅集中导出各类 Widget 设置的 Zod schema，还维护 `HUD_WIDGET_LABELS`、`getHudRendererEntry` 所需的契约关系以及广播风格的变体组合。`focusedPlayerPresentationSettings` 会根据 variant 把默认信息与精简信息拆成不同的结构类型。

**章节来源**
- [widget-descriptor.ts:1-112](file://packages/hud-config/src/widget-descriptor.ts#L1-L112)
- [widget-registry.ts:1-200](file://packages/hud-config/src/widget-registry.ts#L201-L268)

#### geometry 布局单位

`geometry.ts` 把锚点、偏移量、尺寸和 1920×1080 画布边界串起来：

| 函数 | 语义 |
|---|---|
| `DEFAULT_PLACEMENTS` | 各组件的首版初始定位 |
| `getWidgetDimensions` | size 显式时取 placement，否则取注册表尺寸 |
| `placementToBox` | 锚点对齐后裁切进画布 |
| `validatePlacementWithinCanvas` | 超出画布时抛错 |
| `placementFromBox` | 反算 offset 与可选 size |
| `clampWidgetBox` | 宽高中止于画布尺寸，左上部夹入 `[0, width]` |
| `snapToGrid` | 十像素网格对齐 |
| `moveWidgetPlacement` | 可选择网格对齐的移动 |
| `resizeRadarPlacement` | 强制等边正方形并按网格缩放 |

需要注意：布局函数内部只做数学和裁剪；真正的“第一版必须完全兼容”的检查位于 `validation.ts`。

**章节来源**
- [geometry.ts:1-175](file://packages/hud-config/src/geometry.ts#L1-L175)

#### theme-recipe：主题配方

`resolveHudThemeRecipe` 查找主题配方；找不到时使用默认配方。它把面板样式对应的 surface 和圆角样式对应的 radius 合入 `semantic`，并复制 `brandColor`、`panelStyle` 等原字段。

类型上的 `HudThemeRecipe` 与 `HudResolvedTheme` 是两条链路：前者是配方蓝图，后者是已经确定语义值的运行时快照。

**章节来源**
- [theme-recipe.ts:1-24](file://packages/hud-config/src/theme-recipe.ts#L1-L24)
- [types.ts:24-94](file://packages/hud-config/src/types.ts#L24-L94)

#### canonical-json：可复现序列化

`canonicalJson` 递归地序列化为：

1. 非对象直接 `JSON.stringify`。
2. 数组逐项递归。
3. 对象按键排序后再拼接。

它用于两个关键决策：Widget descriptor 校验 defaults 是否完整，以及已解析快照的 settings 不得被当前 defaults 归一化。这意味着生产环境不会因为 schema 新增默认值而悄悄改变已激活快照的内容。

**章节来源**
- [canonical-json.ts:1-9](file://packages/hud-config/src/canonical-json.ts#L1-L9)
- [widget-descriptor.ts:74-99](file://packages/hud-config/src/widget-descriptor.ts#L74-L99)
- [validation.ts:62-80](file://packages/hud-config/src/validation.ts#L62-L80)

#### variant-layout：多尺寸变体

`resolveHudVariantLayout` 在保留原始 anchor 和 offset 的前提下，把 `resizePolicy !== 'none'` 的组件调整为当前 variant 的尺寸，并再做一次画布规范化。

`validateHudVariantLayout` 承担向后兼容职责：如果某个组件的快照仍是当前版本的 `default` 尺寸，则允许保持原样；否则当前布局尺寸必须匹配该 variant 的预期尺寸。两者差异会导致校验失败，避免旧 UI 和新默认值发生静默错位。

**章节来源**
- [variant-layout.ts:1-43](file://packages/hud-config/src/variant-layout.ts#L1-L43)

#### preset-pack：预设打包

预设打包格式由 `format`、`formatVersion`、`preset`、`layout`、`theme` 组成，并限制文件大小不超过 `256 KiB`。`instantiateHudPresetPack` 会为导入的资源生成全新 ID，使作者资源可以无冲突写入宿主。

**章节来源**
- [preset-pack.ts:1-77](file://packages/hud-config/src/preset-pack.ts#L1-L77)

#### resolver 与 validation：错误诊断方式

`resolver.ts` 的导出层次清晰：

| 函数 | 作用 |
|---|---|
| `resolveHudTheme` | 解析主题配方 |
| `resolveHudPreset` | 校验 preset/layout/theme 引用并产出冻结快照 |
| `resolveActiveHudPreset` | 读取文档中的 activePreset 并返回最终可用快照 |
| `getBuiltinResolvedPreset` | 按 ID 解析内置预设 |
| `resetLayoutDraft` | 重置布局草稿为内置原型 |
| `resetThemeDraft` | 重置主题草稿为内置原型 |
| `resetPresetDraft` | 重置预设草稿为内置原型 |

`validation.ts` 负责“能否安全持久化”的检查：

- 布局必须包含 registry 中的全部 widget。
- 每个 Widget placement 都会被 `validatePlacementWithinCanvas` 验证。
- `resizePolicy === 'none'` 时禁止持久化 `scale` 和任意尺寸变化。
- `resizePolicy === 'square'` 时必须显式保存相等宽高。
- preset 的每个 widget 必须由 descriptor 完成 variant 与 schema 校验。
- resolved preset 的 layout 与 theme 引用必须与自身 snapshot 严格一致。
- 解析后的 settings 必须与持久化值等价，防止当前默认值重写历史。

**章节来源**
- [resolver.ts:1-92](file://packages/hud-config/src/resolver.ts#L1-L92)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)

### @mizar/hud-view：React 渲染与注册入口

#### ProgramView 分发与 AssetProvider

`ProgramViewProps` 是一个 discriminated union：`kind` 为 `hud` 时传入 `GameplayHudProps`，为 `scene` 时传入 `ProgramSceneViewProps`，为 `bp` 时传入 Bp 快照与紧凑模式标记。

无论哪种模式，`ProgramView` 都会包裹 `AssetProvider`。这是资产 URL 解析树的根：上层可以注入自定义 `resolve`，默认使用传入路径本身。随后根据 `kind` 转发到 `GameplayHud`、`ProgramSceneView` 或 `BpPresentation`。

**章节来源**
- [ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)
- [assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)

#### GameplayHud：主题变量、静止雷达与布局

`GameplayHudProps` 至少需要 `snapshot` 与 `resolvedPreset`；可选输入包括原生覆盖物、强调色事件、静态雷达帧、`presentationRevision`、`gg` 模式和广播品牌。

`themeStyle` 把 `HudResolvedTheme` 翻译为 `--mizar-hud-*` 系列 CSS 变量，并由 `GameplayHud` 挂载到根节点。 accent 取值优先级为：显式 `fixed`、事件源回退、预设 `brandColor`。

渲染过程分为以下几步：

1. 计算程序数据新鲜度。
2. 判断是否可提供雷达数据。
3. 如果没有节目新鲜数据也没有雷达可用，直接返回 `null`。
4. 计算紧凑雷达条件：当前设计且位于标准槽，并且节目尚未新鲜或未显示系列地图条。
5. 遍历 `HUD_WIDGET_REGISTRY`，按 placement 求 box、查找 renderer entry、应用设计变体。
6. pause 画面会优先接管渲染并忽略普通 Widget 树。

**章节来源**
- [GameplayHud.tsx:1-200](file://packages/hud-view/src/GameplayHud.tsx#L1-L200)

#### BpPresentation 与 CompactPresentation

`BpPresentation` 与 `BpCompactPresentation` 都基于 `ProgramCanvas`。紧凑版直接使用已揭示步数控制卡片状态，全屏版额外渲染赛事标识、对阵信息和 BroadcastArc 装饰。团队 Logo 和图片加载失败时会切换到内联占位。

**章节来源**
- [BpPresentation.tsx:1-200](file://packages/hud-view/src/BpPresentation.tsx#L1-L200)
- [ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)

#### ProgramSceneView：节目场景

`ProgramSceneView` 渲染节目层面的场景内容，包括赛事身份、地图条、半场比分与比赛结算。媒体图片采用宽高比判断决定是否标记为宽屏；地图封面失败时使用文本兜底。

它复用 `ProgramCanvas`、`GameplayHud` 与 `BroadcastArc`，但不承载单个 HUD Widget 的 placement 树。

**章节来源**
- [ProgramSceneView.tsx:1-200](file://packages/hud-view/src/ProgramSceneView.tsx#L1-L200)

#### BroadcastArc 与 StatsInsert

`BroadcastArc` 是一个纯视觉弧，不包含队伍或比赛状态。`hero` 属性切换主体弧与伴星形状。

`StatsInsert` 的数据模型 `StatsInsert` 接受标题、副标题、队伍、图标、行数据和多种布局。`StatsInsertView` 通过 `stats-insert.css` 和 `broadcast-material.css` 渲染，并委托给 `StatsInsertSupplement`。它不负责业务统计计算，由调用方提供行列与样本。

**章节来源**
- [BroadcastArc.tsx:1-39](file://packages/hud-view/src/BroadcastArc.tsx#L1-L39)
- [StatsInsert.tsx:1-200](file://packages/hud-view/src/StatsInsert.tsx#L1-L200)

#### HUD_RENDERER_REGISTRY 与注册入口

`HUD_RENDERER_REGISTRY` 由 `HUD_WIDGET_IDS` 推导生成，未注册的组件会得到 `unimplemented` 条目。`getHudRendererEntry` 在 registry 中找不到 ID 时会抛出错误，因此 `GameplayHud` 的遍历能立即暴露缺失。

`assertHudRendererRegistryConsistency` 在模块加载期比较 descriptor 与 Web renderer 的一致性，包括 availability、renderer 是否为空、source owner 是否一致。

```mermaid
sequenceDiagram
    participant Host as "宿主"
    participant View as "GameplayHud"
    participant Registry as "HUD_RENDERER_REGISTRY"
    participant Component as "具体 Widget 组件"

    Host->>View: 渲染 ProgramSnapshot 与 HudResolvedPreset
    View->>Registry: getHudRendererEntry(id)
    Registry-->>View: 返回 renderer 或 unimplemented
    View->>View: placementToBox 与布局裁剪
    View->>Component: 传入 design、box、settings、resolvedPreset
    Component-->>View: 渲染 HTML 片段
```

**图表来源**
- [hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)
- [GameplayHud.tsx:120-190](file://packages/hud-view/src/GameplayHud.tsx#L120-L190)

**章节来源**
- [hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

#### presentationBoundary：accepted 快照守卫

`hasAcceptedProgramSnapshot` 要求快照不为 `null`，`payload.status.telemetry` 为 `fresh`，并且连接状态为 `undefined` 或 `live`。

`presentationBoundaryKey` 使用 `producerInstanceId`、`liveSessionId`、`programSourceGeneration` 和 `mapEpoch` 生成稳定 key。当快照不被接受时返回固定 `fail-closed`。注释表明不应单独加入 reset 信号，否则会因光标变化导致不必要的二次卸载。

**章节来源**
- [presentation-boundary.ts:1-35](file://packages/hud-view/src/presentation-boundary.ts#L1-L35)

#### observerHotkeyLabel

`observerHotkeyLabel` 把观察者槽号映射为用户可读标签：空值、非整数或范围外返回 `—`，槽号 `9` 显示为 `0`，其余值加一。它是一个纯转换函数，没有副作用。

**章节来源**
- [observer-hotkey.ts:1-4](file://packages/hud-view/src/observer-hotkey.ts#L1-L4)

#### 雷达适配：withRadarViewFrame 与 toRadarViewFrame

`@mizar/hud-view` 在 `widgets/radar` 中提供 `Radar` 组件、适配器导出和 `RadarProps` 类型，并通过 `hasRadarViewFrame` 与 `toRadarViewFrame` 完成协议到视图帧的适配。

`GameplayHudProps` 上的 `radarSource` 与 `radarSnapshot` 是两个互斥但互补的来源：一个适合由外层订阅雷达流，另一个适合直接传入静态帧，便于测试或回放。

**章节来源**
- [index.ts:23-37](file://packages/hud-view/src/index.ts#L23-L37)
- [GameplayHud.tsx:46-96](file://packages/hud-view/src/GameplayHud.tsx#L46-L96)

#### 已导出 Widget 组件汇总

| 导出路径 | 导出 | 备注 |
|---|---|---|
| `./widgets/match-header/TopScoreBar.js` | `TopScoreBar` | 顶部分数栏 |
| `./widgets/match-header/presentation.js` | `buildMatchHeaderPresentation`、`hasSeriesMapStrip` | 对阵与系列条呈现 |
| `./widgets/player-rails/PlayerRail.js` | `PlayerRail` | 左右选手通道 |
| `./widgets/player-rails/PlayerCard.js` | `PlayerCard` | 单人卡片 |
| `./widgets/player-rails/presentation.js` | `buildPlayerRailsPresentation` | 两侧 rail 共享呈现 |
| `./widgets/focused-player/FocusedPlayer.js` | `FocusedPlayerCard` | 当前观察选手 |
| `./widgets/focused-player/presentation.js` | `buildFocusedPlayerPresentation` | 当前选手呈现 |
| `./widgets/broadcast-pause/BroadcastPause.js` | `BroadcastPause` | 暂停与超时覆盖画面 |

这些组件在 `HUD_RENDERER_REGISTRY` 中以程序侧 `source: program` 方式注册，并配合 `GameplayHud` 的布局求值与主题变量树工作。

**章节来源**
- [index.ts:26-36](file://packages/hud-view/src/index.ts#L26-L36)
- [hud-renderer-registry.tsx:53-76](file://packages/hud-view/src/hud-renderer-registry.tsx#L53-L76)

### @mizar/design-tokens：Token 到 CSS 变量构建管线

`scripts/tokens.mjs` 是唯一脚本。它读取 `base`、`semantic`、`product`、`broadcast`、`technical` 五个层，执行以下流程：

1. 禁止注释和非尾随逗号，得到 AST 后恢复 JSON 对象。
2. 检测重复 token 名称和非法 `$type`。
3. 校验 `color`、`dimension`、`duration`、`fontFamily`、`fontWeight`、`number`、`cubicBezier` 的值域。
4. 要求非 base 层 token 必须使用 `{}` 别名形式。
5. 阻止表面根层级写错 key。
6. 按路径生成 `--mizar-xxx` CSS 变量名。
7. 解析别名，检测环、类型不一致和非法层依赖。
8. 输出排序后的 `:root` 声明，长字体栈自动换行。
9. `RUNTIME_COLORS` 白名单用于后续运行时变量完整性检查。

`package.json` 把 `./dist/tokens.css` 暴露为主导出，并公开 `./tokens.css` 作为同一路径。构建命令为 `pnpm build`，类型检查命令为 `pnpm typecheck`。

这种结构的意义在于：TypeScript、样式语言和设计师共享同一套 JSON 契约，运行时变量不能由运行时自由拼出。

```mermaid
flowchart TD
    JsonFiles["base/semantic/product/broadcast/technical tokens.json"] --> Parse["解析 JSON 并构建 AST"]
    Parse --> Validate["校验类型、名称、别名与层"]
    Validate --> ResolveAlias["解析别名并检查环"]
    ResolveAlias --> CssNames["生成 --mizar-* 变量名"]
    CssNames --> Output["写入 generated/tokens.css"]
    Output --> Runtime["运行时通过 CSS 变量消费"]
```

**图表来源**
- [tokens.mjs:1-200](file://packages/design-tokens/scripts/tokens.mjs#L1-L200)
- [tokens.css:1-70](file://packages/design-tokens/generated/tokens.css#L1-L70)
- [base.tokens.json:1-40](file://packages/design-tokens/src/base.tokens.json#L1-L40)

**章节来源**
- [package.json:1-16](file://packages/design-tokens/package.json#L1-L16)
- [tokens.mjs:1-200](file://packages/design-tokens/scripts/tokens.mjs#L1-L200)
- [tokens.css:1-70](file://packages/design-tokens/generated/tokens.css#L1-L70)

### 端到端最小使用流程

下面按“hud-config 文档到 HUD React 渲染”的最小路径说明数据流转。

1. 编写 JSON 或代码对象，满足 `schemaVersion`、`customPresets`、`customLayouts`、`customThemes` 与 `activePreset`。
2. 调用 `parseHudConfigDocument` 获得一致性文档。
3. 调用 `resolveActiveHudPreset` 得到 `HudResolvedPreset`，其中包含冻结布局、已解析主题和已校验的 widgets。
4. 把 `resolvedPreset`、`ProgramSnapshot` 传给 `ProgramView`，并设置 `kind: 'hud'`。
5. `ProgramView` 创建 `AssetProvider` 后渲染 `GameplayHud`。
6. `GameplayHud` 注入 `--mizar-hud-*` 样式变量，并遍历 `HUD_WIDGET_REGISTRY`。
7. `getHudRendererEntry` 找到对应 renderer。
8. `placementToBox` 把 anchor、offset、size 和 1920×1080 画布边界转换为最终 box。
9. 具体 `TopScoreBar`、`PlayerRail`、`FocusedPlayerCard`、`BroadcastPause` 等组件消费 `design`、`box`、`resolvedPreset` 和各自 settings。

如需集成雷达，应先确认 `projectPublicRadarFrame` 成功返回；再把它提供给 `GameplayHud` 的 `radarSnapshot`，或由宿主持有 `radarSource` 传入 `Radar` 组件。

```mermaid
sequenceDiagram
    participant Author as "配置作者"
    participant Config as "@mizar/hud-config"
    participant Resolver as "resolveActiveHudPreset"
    participant View as "ProgramView"
    participant Hud as "GameplayHud"
    participant Widgets as "Widget Renderer"

    Author->>Config: parseHudConfigDocument(document)
    Config-->>Author: HudConfigDocument
    Author->>Resolver: resolveActiveHudPreset(document)
    Resolver->>Resolver: 校验引用与冻结快照
    Resolver-->>Author: HudResolvedPreset
    Author->>View: render({ kind: 'hud', snapshot, resolvedPreset })
    View->>Hud: 传递 AssetProvider 与 props
    Hud->>Widgets: 布局、主题与 settings
    Widgets-->>Hud: 渲染结果
```

**图表来源**
- [document.ts:27-66](file://packages/hud-config/src/document.ts#L27-L66)
- [resolver.ts:40-59](file://packages/hud-config/src/resolver.ts#L40-L59)
- [ProgramView.tsx:21-41](file://packages/hud-view/src/ProgramView.tsx#L21-L41)
- [GameplayHud.tsx:97-200](file://packages/hud-view/src/GameplayHud.tsx#L97-L200)

### 组件与依赖关系图

```mermaid
graph TB
    subgraph RadarPackage["@mizar/radar"]
        Frame["RadarFrame"]
        Project["projectRadarFrame"]
        Public["projectPublicRadarFrame"]
        Geometry["MapGeometryProvider"]
        DefaultProvider["defaultMapGeometryProvider"]
    end

    subgraph ConfigPackage["@mizar/hud-config"]
        Document["parseHudConfigDocument"]
        Descriptor["defineHudWidgetDescriptor"]
        Registry["HUD_WIDGET_REGISTRY"]
        GeometryUnit["geometry 布局函数"]
        Theme["resolveHudThemeRecipe"]
        Variant["resolveHudVariantLayout"]
        Validator["parseHudLayout / parseHudPreset"]
        Resolver["resolveActiveHudPreset"]
    end

    subgraph ViewPackage["@mizar/hud-view"]
        ProgramView["ProgramView"]
        Gameplay["GameplayHud"]
        Scene["ProgramSceneView"]
        Bp["BpPresentation"]
        Stats["StatsInsertView"]
        Renderer["HUD_RENDERER_REGISTRY"]
    end

    Frame --> Project
    Project --> Public
    Geometry --> Public
    DefaultProvider --> Geometry
    Document --> Resolver
    Descriptor --> Registry
    Variant --> Validator
    Validator --> Resolver
    Theme --> Resolver
    ProgramView --> Gameplay
    ProgramView --> Scene
    ProgramView --> Bp
    Gameplay --> Renderer
    Stats --> ProgramView
```

**图表来源**
- [index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [index.ts:1-14](file://packages/hud-config/src/index.ts#L1-L14)
- [index.ts:1-37](file://packages/hud-view/src/index.ts#L1-L37)

### 性能与正确性特性

| 层面 | 优化策略 |
|---|---|
| `defaultMapGeometryProvider` | 几何对象使用 `Object.freeze`，减少运行时变更开销 |
| `projectPublicRadarFrame` | 无 clamping、无历史、无预测，避免复杂内存结构 |
| `canonicalJson` | 在设置验证和冻结快照比较中使用快速深度等价检查 |
| `validateHudVariantLayout` | 已保存 snapshot 可容忍旧默认尺寸，避免每次重建布局 |
| `HUD_RENDERER_REGISTRY` | 由 `HUD_WIDGET_IDS` 一次性构建，避免 React 子树里重复查询 |
| `GameplayHud` | 通过 `useMemo` 缓存主题样式、资源样式、布局条目和紧凑雷达决策 |
| `resolution` | HUD 未 fresh 且无雷达时提前返回 `null`，跳过整棵树 |

此外，`validatePlacementWithinCanvas` 与 `validateHudVariantLayout` 都把常见错误前置到解析期而非渲染期，这对高频 frame 刷新尤其重要。

[本节为通用指导，不直接分析具体源码片段，故不提供章节来源]

### 故障排查指南

#### HUD 无法加载

可能原因与定位方式：

| 现象 | 检查点 | 相关逻辑 |
|---|---|---|
| 画面完全不渲染 | 查看 `snapshot.payload.status.telemetry` 是否为 `fresh` | `hasAcceptedProgramSnapshot`、`GameplayHud` 早退出 |
| 已有样式但内容空白 | 检查 `resolvedPreset.layout.widgets` 是否包含该 widget，且 `visible` 为真 | `placementToBox` |
| 某组件消失 | 检查 `getHudRendererEntry` 是否抛出 | `HUD_RENDERER_REGISTRY` |
| 布局偏移异常 | 检查 anchor、offset、size 是否超过 1920×1080 | `validatePlacementWithinCanvas` |
| 资产不可见 | 确认 `resolveAssetUrl` 是否能访问品牌资源 | `assetStyle`、`AssetFonts` |

#### 雷达比例异常

请按顺序检查：

1. `projectPublicRadarFrame` 是否返回 `null`。`null` 可能来自 `telemetryFreshness`、身份 mismatch 或地图几何缺失。
2. `mapName` 是否在 `SUPPORTED_RADAR_MAP_KEYS` 中。不在时会返回 `null` 而不崩溃。
3. `projectWorldPosition` 的 `originWorld`、`scaleWorldUnitsPerPixel`、`referenceSize` 是否全部有限且比例为正。
4. `layerRule.kind` 是否是 `single`；若是，`projectWorldPosition.layer` 始终为 `single`。
5. 方向异常时，确认三维前向向量的平面长度是否大于 `0`。
6. 半高矩形参考图下 Y 是否按宽高比进行了补偿。
7. 如果使用 `projectWorldRadius`，确认 `worldRadius` 为非负有限数，并注意其分母含 `scaleWorldUnitsPerPixel × referenceSize.width`。

#### 主题未应用

主题相关问题通常发生在三处：

1. `hudThemeSchema.recipe` 未匹配 `HUD_THEME_RECIPES`。
2. `panelStyle` 对应的 surface 未解析到 `HudSemanticSurface`。
3. `cornerStyle` 对应的 radius 未解析到 `HudSemanticRadius`。

`resolveHudThemeRecipe` 在未找到配方时会退回 `DEFAULT_THEME_RECIPE`，但这不会掩盖其他语义字段缺失；真正完整的结构在 `hudResolvedThemeSchema`。

#### Widget 注册缺失

若日志中出现“缺少 Web HUD renderer registry entry”，说明该 widget id 没有在 `IMPLEMENTED_RENDERERS` 中注册。解决步骤：

1. 确认 `HUD_WIDGET_ID` 与 descriptor id 一致。
2. 在 `IMPLEMENTED_RENDERERS` 添加 renderer。
3. 确保 `descriptor.rendererAvailability` 与 entry 的 `availability` 同步。
4. 如 source 声明为 `radar`，务必使用 `RadarHudWidgetRendererProps`，不要强制要求 `ProgramSnapshot`。
5. 若构建期或加载期抛出 `assertHudRendererRegistryConsistency`，按 message 修正 availability、空 renderer 或 source owner。

#### 预设或布局校验失败

| 错误信息模式 | 含义 |
|---|---|
| “布局必须完整包含第一版组件 Registry” | widgets 记录缺少某个 id |
| “HudLayout 缺少组件” | 布局中未列出某个已注册 widget |
| “组件不允许持久化 scale” | resizePolicy 不允许残留 scale |
| “不允许调整尺寸” | 冻结组件不得改动尺寸 |
| “必须显式保存正方形尺寸” | square 模式缺少 size |
| “预设引用不存在的布局/外观” | preset 引用解析失败 |
| “Resolved settings 必须完整” | persisted settings 被当前 defaults 污染 |
| “组件尺寸与 variant 不一致” | 已保存快照尺寸与当前预期不同，且不是历史默认 |

**章节来源**
- [presentation-boundary.ts:1-35](file://packages/hud-view/src/presentation-boundary.ts#L1-L35)
- [GameplayHud.tsx:97-200](file://packages/hud-view/src/GameplayHud.tsx#L97-L200)
- [map-geometry.ts:92-143](file://packages/radar/src/map-geometry.ts#L92-L143)
- [default-map-geometry-provider.ts:26-77](file://packages/radar/src/default-map-geometry-provider.ts#L26-L77)
- [resolver.ts:40-59](file://packages/hud-config/src/resolver.ts#L40-L59)
- [validation.ts:1-80](file://packages/hud-config/src/validation.ts#L1-L80)
- [hud-renderer-registry.tsx:78-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L78-L118)

### 维护建议

1. 修改 `HudWidgetId`、`HUD_ANCHORS`、`HUD_PANEL_STYLES`、`HUD_CORNER_STYLES` 或广播风格时，同步更新 `schemas.ts`、`types.ts`、`widget-registry.ts`、`geometry.ts`、`themes` 和 `HUD_RENDERER_REGISTRY`。
2. 新增布局或主题时，不要在 `parseHudConfigDocument` 之外直接改写 `builtin:` ID，因为文档解析会主动过滤并报错。
3. 新增 Widget 时应先提交 `defineHudWidgetDescriptor` 的单元测试，重点覆盖 `supportedVariants`、`variantLabels`、`dimensionsByVariant`、`settingsSchemaByVariant` 和 `editorControls`。
4. 修改 `HUD_RESOLVED_SNAPSHOT_SCHEMA_VERSION` 时必须确保现有 resolved preset 仍能通过 `hudResolvedPresetSchema`，否则线上激活态会被拒绝。
5. 雷达校准变更后应更新 `RADAR_CALIBRATION_REVISION`，并确保 `SUPPORTED_RADAR_MAP_KEYS` 与实际 game-data 校准一致。
6. 新增 CSS 变量时应列入 `tokens.mjs` 的 `RUNTIME_COLORS`，让构建期能够发现未声明的运行时变量。
7. 不要把运动曲线、历史回退或预测圆放进 `projectPublicRadarFrame`；它应是稳定的公共广播契约。
8. 若扩展 `GameplayHud` 的 compact 行为，注意 `compactRadar` 仅在标准 anchor 且偏移与默认一致时才生效。

[本节为通用维护指导，不直接分析特定源码片段，故不提供章节来源]