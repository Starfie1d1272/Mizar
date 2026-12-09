# HUD 渲染组件与设计令牌

<cite>
**本文档引用的文件**   
- [packages/hud-view/src/index.ts](file://packages/hud-view/src/index.ts)
- [packages/hud-view/src/ProgramCanvas.tsx](file://packages/hud-view/src/ProgramCanvas.tsx)
- [packages/hud-view/src/ProgramView.tsx](file://packages/hud-view/src/ProgramView.tsx)
- [packages/hud-view/src/ProgramSceneView.tsx](file://packages/hud-view/src/ProgramSceneView.tsx)
- [packages/hud-view/src/GameplayHud.tsx](file://packages/hud-view/src/GameplayHud.tsx)
- [packages/hud-view/src/hud-design.ts](file://packages/hud-view/src/hud-design.ts)
- [packages/hud-view/src/assets.tsx](file://packages/hud-view/src/assets.tsx)
- [packages/hud-view/src/broadcast-material.css](file://packages/hud-view/src/broadcast-material.css)
- [packages/hud-view/src/gameplay-hud.css](file://packages/hud-view/src/gameplay-hud.css)
- [packages/hud-view/src/hud-renderer-registry.tsx](file://packages/hud-view/src/hud-renderer-registry.tsx)
- [packages/hud-view/src/presentation-boundary.ts](file://packages/hud-view/src/presentation-boundary.ts)
- [packages/hud-view/src/BpPresentation.tsx](file://packages/hud-view/src/BpPresentation.tsx)
- [packages/hud-view/src/widgets/radar/Radar.tsx](file://packages/hud-view/src/widgets/radar/Radar.tsx)
- [packages/hud-view/src/widgets/radar/adapter.ts](file://packages/hud-view/src/widgets/radar/adapter.ts)
- [packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx](file://packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件与属性契约](#核心组件与属性契约)
4. [架构总览](#架构总览)
5. [关键组件深度分析](#关键组件深度分析)
6. [依赖关系分析](#依赖关系分析)
7. [设计令牌与资产注入](#设计令牌与资产注入)
8. [雷达适配数据模型](#雷达适配数据模型)
9. [性能与呈现边界](#性能与呈现边界)
10. [故障排查清单](#故障排查清单)
11. [结论](#结论)

## 简介

`@mizar/hud-view` 提供 Mizar 的 Web HUD 装配层，把广播配置、程序快照、雷达源和资产解析器统一为可嵌入 Canvas、场景视图或 `ProgramView` 三个入口的 UI。它不创建本地网络连接，而是由调用方提供投影数据：

- `ProgramCanvas` 定义标准输出尺寸并提供字体与品牌资源根上下文。
- `GameplayHud` 负责游戏内 HUD、聊天位置切换、紧凑雷达与静态帧处理。
- `ProgramSceneView` 用于过场与节目场景，挂载系列地图条、比分带与团队信息。
- `ProgramView` 按 `kind` 分派到游戏内 HUD、节目场景或广播暂停画面。
- `BpPresentation` / `BpCompactPresentation` 消费 `BpSnapshot`，实现全屏禁选与紧凑卡牌形态。

本文以“谁输入什么、如何产出 CSS 变量、何时跳过未注册渲染器、何时显示广播暂停画面”为主线，给出 API、渲染流程和调试依据。

## 项目结构

```mermaid
graph TB
    ProgramCanvas["ProgramCanvas<br/>固定输出容器"] --> AssetProvider["AssetProvider<br/>资产 URL 注入"]
    ProgramView["ProgramView<br/>kind 分派"] --> GameplayHud["GameplayHud<br/>游戏内 HUD"]
    ProgramView --> ProgramSceneView["ProgramSceneView<br/>节目场景"]
    ProgramView --> BpPresentation["BpPresentation<br/>广播暂停全尺寸"]
    BpPresentation --> BpCompactPresentation["BpCompactPresentation<br/>广播暂停紧凑"]
    GameplayHud --> WidgetLayout["widgetLayouts<br/>遍历 HUD_WIDGET_REGISTRY"]
    WidgetLayout --> RendererRegistry["HUD_RENDERER_REGISTRY<br/>获取渲染条目"]
    RendererRegistry --> ProgramRenderer["program 类型渲染器"]
    RendererRegistry --> RadarRenderer["radar 类型渲染器"]
    RadarRenderer --> Adapter["toRadarViewFrame<br/>本地适配器"]
```

**图源**  
- [packages/hud-view/src/ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)  
- [packages/hud-view/src/GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)  
- [packages/hud-view/src/widgets/radar/adapter.ts:1-111](file://packages/hud-view/src/widgets/radar/adapter.ts#L1-L111)

**本节引用来源**  
- [packages/hud-view/src/index.ts:1-37](file://packages/hud-view/src/index.ts#L1-L37)  
- [packages/hud-view/src/ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)

## 核心组件与属性契约

### ProgramCanvas

| 属性 | 类型 | 语义 |
|---|---|---|
| `children` | `ReactNode` | 由外部挂载 HUD 或场景内容。 |
| `className` | `string \| undefined` | 默认附加 `program-canvas`；传入时追加而非替换。 |

实现要点：

- 通过常量暴露宽高：`PROGRAM_CANVAS_WIDTH = 1920`、`PROGRAM_CANVAS_HEIGHT = 1080`。
- 读取 `useAssetUrl()` 生成 `--mizar-asset-*` 基础样式，并通过 `<AssetFonts />` 注入字体。
- 根元素包含 `data-program-canvas="true"`，便于上层选中或定位。

**本节引用来源**  
- [packages/hud-view/src/ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)  
- [packages/hud-view/src/assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)

### ProgramView

`ProgramViewProps` 是三重联合：

| `kind` | 合并的属性 | 实际呈现 |
|---|---|---|
| `'hud'` | `GameplayHudProps` | `GameplayHud` |
| `'scene'` | `ProgramSceneViewProps` | `ProgramSceneView` |
| `'bp'` | `snapshot`、`animate`、`compact` | compact 为 `true` 时使用紧凑面板，否则使用完整面板 |

额外可选：

- `resolveAssetUrl?: AssetUrlResolver`：测试或宿主可用它包装默认解析。
- `sceneStyle?: CSSProperties`：包裹在最外层 `div` 上，`display` 为 `contents`。

**本节引用来源**  
- [packages/hud-view/src/ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)

### ProgramSceneView

该组件承载节目级内容，如赛事标志、队伍 Logo、系列地图条、半场比分及比赛结果汇总。它与 `ProgramCanvas` 共同提供 `broadcast-material.css` 所需的脉冲背景和底部身份条布局。

- 内部媒体元素支持 `onLoad` 自动标记宽幅或方形，并在 `onError` 回退到文本占位。
- 系列地图条使用 `getMapThumbnail(map.mapName)` 解析封面，再经由 `useAssetUrl()` 转换为最终 URL；未知地图仅显示标题。
- 顶部标识区域固定渲染 `/brand/mizar-mark-mono.svg` 品牌水印。

**本节引用来源**  
- [packages/hud-view/src/ProgramSceneView.tsx:1-728](file://packages/hud-view/src/ProgramSceneView.tsx#L1-L728)  
- [packages/hud-view/src/broadcast-material.css:1-101](file://packages/hud-view/src/broadcast-material.css#L1-L101)

### GamePlayHud 与 GameplayHudProps

`GameplayHud` 是 HUD 的主装配器。属性契约如下：

| 属性 | 类型 | 含义 |
|---|---|---|
| `overlays` | `NativeHud.overlays \| undefined` | 原生 overlay 配置，含 `chat.enabled`、`chat.placement`、`pause.visual` 等。 |
| `accent` | `NativeHud['accent']` | 支持 `fixed`、`event` 或直接 theme brandColor 兼容值。 |
| `eventAccent` | `string \| null \| undefined` | `accent.source === 'event'` 时的覆盖色；缺失则回退到 theme。 |
| `staticFrame` | `boolean \| undefined` | 雷达静态帧分支向 `radar` 渲染器传递。 |
| `radarSource` | `RadarProps['source']` | 雷达空间事实来源。 |
| `radarSnapshot` | `RadarProps['snapshot']` | 雷达快照来源。 |
| `snapshot` | `ProgramSnapshot \| null` | 必需的程序快照。 |
| `presentationRevision` | `number` | 传递给 widget 的呈现版本。 |
| `gg` | `boolean` | `true` 时抑制普通暂停画面。 |
| `resolvedPreset` | `HudResolvedPreset` | 必须存在；用于主题、layout 和 widget variant。 |
| `broadcastBranding` | `BroadcastBranding \| undefined` | 广播品牌内容。 |
| `rendererRegistry` | `HudRendererRegistry` | 生产默认使用 `HUD_RENDERER_REGISTRY`；仅用于测试注入。 |

`accent` 优先级：

1. `source === 'fixed'`：使用 `value`。
2. `source === 'event'`：使用 `eventAccent`，不存在则用 `accent.fallback`。
3. 其他情况：回到 `resolvedPreset.theme.brandColor`。

若程序快照非 fresh 且没有雷达源或快照，组件返回 `null`，避免绘制旧帧。

**本节引用来源**  
- [packages/hud-view/src/GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)

## 架构总览

```mermaid
sequenceDiagram
    participant Host as "宿主"
    participant PV as "ProgramView"
    participant GH as "GameplayHud"
    participant Reg as "HUD_RENDERER_REGISTRY"
    participant Entry as "getHudRendererEntry"
    participant Renderer as "Widget 渲染器"

    Host->>PV: 传入 kind 与属性
    PV->>GH: kind === 'hud' 时转发 GameplayHudProps
    GH->>GH: 计算 programFresh、accent、compactRadar
    GH->>Reg: 遍历 HUD_WIDGET_REGISTRY
    Reg->>Entry: getHudRendererEntry(id, registry)
    Entry-->>Reg: implemented / unimplemented 条目
    GH->>GH: placementToBox + hudDesignForVariant
    GH->>Renderer: 注入 snapshot 或 radar 相关属性
    Renderer-->>Host: 生成绝对定位 widget 节点
```

**图源**  
- [packages/hud-view/src/ProgramView.tsx:1-42](file://packages/hud-view/src/ProgramView.tsx#L1-L42)  
- [packages/hud-view/src/GameplayHud.tsx:120-316](file://packages/hud-view/src/GameplayHud.tsx#L120-L316)  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

## 关键组件深度分析

### GameplayHud：widget 装配与 Compact Radar 条件

#### 布局计算流程

```mermaid
flowchart TD
    Start(["开始"]) --> Fresh["读取 programFresh"]
    Fresh --> Iterate["遍历 HUD_WIDGET_REGISTRY"]
    Iterate --> Visible{"placement.visible"}
    Visible -->|否| Skip["跳过并返回 null"]
    Visible -->|是| GetEntry["getHudRendererEntry(descriptor.id)"]
    GetEntry --> NullCheck{"renderer 为 null"}
    NullCheck -->|是| Skip
    NullCheck -->|否| Box["placementToBox 计算 left/top/width/height"]
    Box --> RadarCheck{"是否 radar 且 compact"}
    RadarCheck -->|是| AdjustTop["使用 series-strip 锚点 top"]
    RadarCheck -->|否| KeepBox["保持默认 box"]
    AdjustTop --> Design["hudDesignForVariant(variant)"]
    KeepBox --> Design
    Design --> ReturnEntry["写入 rendererEntry、design、boxStyle"]
    ReturnEntry --> End(["完成"])
```

**图源**  
- [packages/hud-view/src/GameplayHud.tsx:150-215](file://packages/hud-view/src/GameplayHud.tsx#L150-L215)  
- [packages/hud-view/src/hud-design.ts:1-8](file://packages/hud-view/src/hud-design.ts#L1-L8)

#### Compact Radar 判定

紧凑模式生效必须同时满足以下逻辑：

1. `radar.variant` 解析为当前样式。
2. radar anchor、offsetX、offsetY 与 `DEFAULT_PLACEMENTS.radar` 完全一致。
3. 非 fresh 或未收到 snapshot，或 `series-strip` 不可见，或 `hasSeriesMapStrip(snapshot.payload)` 为假。

此时，标准 radar slot 会被重新计算为 `series-strip.offsetY`；编辑器显式放置的位置不被覆盖。

#### 两种 Chat 呈现

- **自动聊天**：`chat.enabled === true && chat.placement === 'auto'`。当 `team-t-rail` 隐藏时，在右侧渲染固定位置的 `AutoChat`。
- **固定聊天**：`chat.enabled` 开启且 `chat.placement` 不是 `auto`，并且 `placement.visible` 为真时渲染 `FixedChat`。
- 关闭或不可见时都不输出聊天 widget。

#### BroadcastPause 渲染时机

当以下条件全部成立时，`GameplayHud` 直接返回暂停画面：

- `programFresh` 为真。
- `snapshot` 非空。
- `overlays?.pause.enabled` 为真，或顶部比分条可见且 `topScoreBarSettingsSchema.parse(settings).showTimeout` 为真。
- `gg` 为假。
- 时钟阶段为 `paused`、`timeout_ct` 或 `timeout_t`。

暂停画面内部还会：

- 根据 `series-strip` 的 `placement` 独立布局。
- 在聊天可用且 telemetry fresh 时输出 `AllChat`。
- 在 round-history 可见且有历史时渲染轮次历史面板。
- 左右两侧分别按 `team-ct-rail` 与 `team-t-rail` 的配置展示阵容与队标。
- `failedSrc` 使图片失效后回退到占位。

**本节引用来源**  
- [packages/hud-view/src/GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)  
- [packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx:1-116](file://packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx#L1-L116)

### BroadcastPause 渲染时序

```mermaid
flowchart TD
    Enter(["进入 GameplayHud"]) --> PhaseCheck{"phase 属于 paused / timeout_ct / timeout_t"}
    PhaseCheck -->|否| Normal["渲染正常 HUD"]
    PhaseCheck -->|是| PauseEnabled{"pause.enabled 或 showTimeout"}
    PauseEnabled -->|否| Normal
    PauseEnabled -->|是| GgCheck{"gg 是否为真"}
    GgCheck -->|是| Normal
    GgCheck -->|否| RenderPause["渲染 BroadcastPause"]
    RenderPause --> StripCheck{"series-strip 可见"}
    StripCheck -->|是| RenderStrip["按 strip placement 绘制"]
    StripCheck -->|否| ChatSide["决定聊天侧与 visible"]
    RenderStrip --> ChatSide
    ChatSide --> FinalDock["渲染比分条、阵营阵容、战队徽标"]
```

**图源**  
- [packages/hud-view/src/GameplayHud.tsx:170-255](file://packages/hud-view/src/GameplayHud.tsx#L170-L255)  
- [packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx:1-116](file://packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx#L1-L116)

### 广播暂停画面组件族

| 组件 | 职责 |
|---|---|
| `BroadcastPause` | 综合布局：暂停提示、系列条、聊天、历史面板、比分条、两边阵容和品牌区。 |
| `BpPresentation` | 接收 `BpSnapshot` 与 `animate`，全屏渲染赛事名称、对阵和禁选卡片。 |
| `BpCompactPresentation` | 接收 `BpSnapshot` 与 `animate`，使用 `projection.steps.slice(0, revealedCount)` 显示紧凑卡牌、待揭示占位、队标与地图缩略图。 |
| `TeamLogo` | 失败时用 `A`/`B` 字母占位；加载后用透明像素检测避免空透明图片；跨域 drawImage 被 try/catch 包裹。 |
| `CompactMapArt` | 使用 `getMapThumbnail(mapName)` 映射封面，失败后显示“地图图片不可用”。 |

**本节引用来源**  
- [packages/hud-view/src/BpPresentation.tsx:1-303](file://packages/hud-view/src/BpPresentation.tsx#L1-L303)  
- [packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx:1-116](file://packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx#L1-L116)

### Widget 注册与一致性断言

`IMPLEMENTED_RENDERERS` 明确绑定七个渲染器：

| Widget ID | source | renderer |
|---|---|---|
| `radar` | `radar` | `RadarWidget` |
| `focused-player` | `program` | `FocusedPlayer` |
| `top-score-bar` | `program` | `TopScoreBar` |
| `team-ct-rail` | `program` | `PlayerRail` |
| `team-t-rail` | `program` | `PlayerRail` |
| `series-overview` | `program` | `SeriesOverview` |
| `series-strip` | `program` | `SeriesStrip` |
| `round-history` | `program` | `RoundHistory` |

注册规则：

- `HUD_WIDGET_IDS` 枚举所有描述符 id。
- 找不到实现时填充 `UNIMPLEMENTED_RENDERER_ENTRY`。
- `getHudRendererEntry` 找不到 id 时抛出错误，而不是静默跳过。
- 启动时执行 `assertHudRendererRegistryConsistency()`，校验：
  - `entry.availability` 与 `descriptor.rendererAvailability` 相同。
  - `entry.renderer === null` 与 `availability === 'unimplemented'` 成对出现。
  - renderer 不为 null 时，`entry.source` 等于 `descriptor.sourceOwner`。

```mermaid
classDiagram
    class HudRendererEntry {
        +availability
        +source
        +renderer
    }

    class ImplementedProgram {
        +availability = "implemented"
        +source = "program"
        +renderer(ComponentType)
    }

    class ImplementedRadar {
        +availability = "implemented"
        +source = "radar"
        +renderer(ComponentType)
    }

    class Unimplemented {
        +availability = "unimplemented"
        +source = null
        +renderer = null
    }

    HudRendererEntry <|.. ImplementedProgram : "program 渲染器"
    HudRendererEntry <|.. ImplementedRadar : "radar 渲染器"
    HudRendererEntry <|.. Unimplemented : "未实现容错"
```

**图源**  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

**本节引用来源**  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

## 依赖关系分析

```mermaid
graph LR
    index["index.ts 公开 API"] --> ProgramCanvas["ProgramCanvas.tsx"]
    index --> ProgramView["ProgramView.tsx"]
    index --> ProgramSceneView["ProgramSceneView.tsx"]
    index --> GameplayHud["GameplayHud.tsx"]
    index --> Registry["hud-renderer-registry.tsx"]
    index --> Boundary["presentation-boundary.ts"]
    index --> Assets["assets.tsx"]
    GameplayHud --> Registry
    GameplayHud --> Design["hud-design.ts"]
    GameplayHud --> Pause["widgets/broadcast-pause/BroadcastPause.tsx"]
    Registry --> RadarWidget["widgets/radar/Radar.tsx"]
    RadarWidget --> Adapter["widgets/radar/adapter.ts"]
    Assets --> ProgramCanvas
    Assets --> GameplayHud
    Boundary --> GameplayHud
```

**图源**  
- [packages/hud-view/src/index.ts:1-37](file://packages/hud-view/src/index.ts#L1-L37)  
- [packages/hud-view/src/GameplayHud.tsx:1-316](file://packages/hud-view/src/GameplayHud.tsx#L1-L316)  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)  
- [packages/hud-view/src/widgets/radar/Radar.tsx:1-289](file://packages/hud-view/src/widgets/radar/Radar.tsx#L1-L289)  
- [packages/hud-view/src/widgets/radar/adapter.ts:1-111](file://packages/hud-view/src/widgets/radar/adapter.ts#L1-L111)

**本节引用来源**  
- [packages/hud-view/src/index.ts:1-37](file://packages/hud-view/src/index.ts#L1-L37)

## 设计令牌与资产注入

### themeStyle 输出的 CSS 变量

`themeStyle(theme, accent)` 将语义颜色、surface 透明度、圆角与字体家族写进根节点的 CSS 自定义属性：

| 变量 | 来源 | 用途 |
|---|---|---|
| `--mizar-hud-accent` | `accent` 参数 | 强调色与边框高亮。 |
| `--mizar-hud-text-primary` | `theme.semantic.colors.textPrimary` | 主文本。 |
| `--mizar-hud-text-muted` | `theme.semantic.colors.textMuted` | 次要文本。 |
| `--mizar-side-ct` | `theme.semantic.colors.sideCt` | CT 侧色。 |
| `--mizar-side-t` | `theme.semantic.colors.sideT` | T 侧色。 |
| `--mizar-hud-state-danger` | `stateDanger` | 危险状态。 |
| `--mizar-hud-state-warning` | `stateWarning` | 警告状态。 |
| `--mizar-hud-state-success` | `stateSuccess` | 成功状态。 |
| `--mizar-hud-state-unknown` | `stateUnknown` | 未知状态。 |
| `--mizar-hud-objective-bomb` | `objectiveBomb` | 炸弹目标色。 |
| `--mizar-hud-objective-defuse` | `objectiveDefuse` | 拆弹目标色。 |
| `--mizar-hud-surface-primary` | `surface.primary` | 主表面背景。 |
| `--mizar-hud-surface-strong` | `surface.strong` | 强对比表面。 |
| `--mizar-hud-surface-opacity` | `surface.opacity` | surface 透明通道。 |
| `--mizar-hud-border-opacity` | `surface.borderOpacity` | 边框透明通道。 |
| `--mizar-hud-radius-sm/md/lg` | `semantic.radius` | 圆角三级阶梯。 |
| `--mizar-hud-font-family` | `semantic.fontFamily` | 主字体族。 |

运行时 `GameplayHud` 合并 `rootThemeStyle` 与 `rootAssetStyle`，保证品牌字体与 asset URL 变量同时存在。CSS 中通过 `color-mix(... var(--mizar-hud-surface-opacity) * 100%, transparent)` 表达 surface 透明度。

### useAssetUrl / assetStyle / AssetFonts 顺序

- `AssetProvider` 默认使用恒等解析器 `(path) => path`。
- `useAssetUrl()` 从上下文取出解析函数。
- `assetStyle(resolve)` 写入两个品牌资产变量：
  - `--mizar-asset-ewc-contour`
  - `--mizar-asset-esl-texture`
- `AssetFonts` 生成内联 `@font-face`，按 Barlow Condensed 加粗、ESLLegend 多权重、SourceHanSans 常规的顺序注入。
- `ProgramCanvas` 在最外层引入 `ProgramCanvas` 样式与 `data-program-canvas="true"`，`GameplayHud` 再次引入字体，确保各容器都能复用同一份字体声明。

| 注入层 | 责任 |
|---|---|
| `AssetProvider` | 提供 URL 解析策略。 |
| `assetStyle` | 注入品牌 SVG 资源引用。 |
| `AssetFonts` | 注入字体的 `@font-face` 声明。 |
| `themeStyle` | 注入语义色彩、透明度、圆角与字体族。 |

**本节引用来源**  
- [packages/hud-view/src/assets.tsx:1-49](file://packages/hud-view/src/assets.tsx#L1-L49)  
- [packages/hud-view/src/GameplayHud.tsx:70-135](file://packages/hud-view/src/GameplayHud.tsx#L70-L135)  
- [packages/hud-view/src/gameplay-hud.css:1-112](file://packages/hud-view/src/gameplay-hud.css#L1-L112)  
- [packages/hud-view/src/ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)

## 雷达适配数据模型

`Radar.tsx` 对外暴露 `RadarProps`：

| 属性 | 类型 | 说明 |
|---|---|---|
| `appearance` | `'default' \| 'shanghai' \| 'esl'` | 外观主题。 |
| `source` | `RadarViewSource \| undefined` | 可选的外部雷达实时源。 |
| `snapshot` | `RadarSnapshot \| null \| undefined` | 可选的本地雷达快照。 |
| `staticFrame` | `boolean \| undefined` | 静态帧标记。 |
| `zoomMode` | `'full-map' \| 'auto' \| undefined` | 缩放模式。 |
| `presentationRevision` | `number \| undefined` | 触发重绘的版本。 |

适配器承担协议隔离：

- `hasRadarViewFrame(snapshot)` 只检查几何、地图定义与校准可用性，不做逐玩家投影。
- `toRadarViewFrame(snapshot)` 将 `@mizar/protocol/radar` 中的 `RadarSnapshot` 转换为 `@cs2-toolkit/radar` 需要的 `RadarViewFrame`。
- 若 `projectWorldPosition` 返回 `null`，对应玩家、手雷、燃烧瓶或 C4 位置会变为空项，避免空指针向下传递。
- `calibrationRevision` 来自 geometry，与 `mapKey` 一起构成坐标基准，不匹配会导致位置或图层计算异常。
- `observeHotkeyLabel(player.observerSlot)` 生成快捷键辅助标签，供观战角色标注。

`Radar.tsx` 还根据 computed style 读取 CT/T 与 bomb carrier 颜色，并订阅 DOM mutation 或动画帧更新，使雷达随 design token 变化重绘。

**本节引用来源**  
- [packages/hud-view/src/widgets/radar/Radar.tsx:1-289](file://packages/hud-view/src/widgets/radar/Radar.tsx#L1-L289)  
- [packages/hud-view/src/widgets/radar/adapter.ts:1-111](file://packages/hud-view/src/widgets/radar/adapter.ts#L1-L111)

## 性能与呈现边界

### Presentation Boundary

`hasAcceptedProgramSnapshot` 要求：

- snapshot 非空。
- `payload.status.telemetry === 'fresh'`。
- 连接状态为 `undefined` 或 `live`。

`presentationBoundaryKey` 在通过验收时用以下片段拼接键：

1. `'accepted'`
2. `cursor.producerInstanceId`
3. `cursor.liveSessionId` 或 `'unbound'`
4. `cursor.programSourceGeneration`
5. `cursor.mapEpoch`

若未通过验收，键为固定字符串 `'fail-closed'`，避免每次重置都造成二次 remount。

### Key 选择

- widget key 中 `radar` 使用稳定键，因为它的源是独立的 radar 合约。
- program 类型 widget 使用 `id:presentationBoundaryKey(snapshot, undefined)` 作为 key，从而在 accepted session、producer、generation 或 map epoch 变化时受控重建。

**本节引用来源**  
- [packages/hud-view/src/presentation-boundary.ts:1-35](file://packages/hud-view/src/presentation-boundary.ts#L1-L35)  
- [packages/hud-view/src/GameplayHud.tsx:230-316](file://packages/hud-view/src/GameplayHud.tsx#L230-L316)

## 故障排查清单

### HUD 无法加载

| 现象 | 排查方向 | 代码依据 |
|---|---|---|
| 页面空白但无 JS 报错 | 检查 `program.css`、`gameplay-hud.css`、`bp.css` 是否被宿主引入。 | [packages/hud-view/src/ProgramCanvas.tsx:1-25](file://packages/hud-view/src/ProgramCanvas.tsx#L1-L25)、[packages/hud-view/src/gameplay-hud.css:1-112](file://packages/hud-view/src/gameplay-hud.css#L1-L112) |
| 背景为纯色 | 确认 `broadcast-material.css` 的 `.program-scene` 与 `.bp-scene` 未被覆盖。 | [packages/hud-view/src/broadcast-material.css:1-101](file://packages/hud-view/src/broadcast-material.css#L1-L101) |
| 队标为空 | 检查 `TeamLogo` 的 `src` 是否有效，以及 `onError` 是否进入 `failedSrc`。 | [packages/hud-view/src/BpPresentation.tsx:1-85](file://packages/hud-view/src/BpPresentation.tsx#L1-L85) |
| 字体缺失 | 确认 `AssetFonts` 已执行且 `@font-face` 生效。 | [packages/hud-view/src/assets.tsx:30-49](file://packages/hud-view/src/assets.tsx#L30-L49) |

### 雷达比例异常

| 现象 | 可能原因 | 处置 |
|---|---|---|
| 位置完全偏移 | `geometry.mapKey` 不在运行时游戏数据中，或 `resolveRadarGeometryAndMap` 返回 null。 | 检查 `getMap` 能否取到地图定义。 |
| 单位半径异常 | `projectWorldRadius` 或 `projectWorldPosition` 返回空值，Z 轴单位半径未正确推导。 | 验证 calibrationRevision 与 game-data 版本一致。 |
| 玩家不出现 | `playersComplete`、`coverage.allPlayers` 或投影点无效。 | 查看 snapshot payload coverage 与 `projectWorldDirection`。 |

**本节引用来源**  
- [packages/hud-view/src/widgets/radar/adapter.ts:1-111](file://packages/hud-view/src/widgets/radar/adapter.ts#L1-L111)

### 主题未应用

| 现象 | 原因 | 依据 |
|---|---|---|
| accent 不变 | `accent` 未传入，或 `event` 模式缺少 `eventAccent`，也未走 fallback。 | [packages/hud-view/src/GameplayHud.tsx:88-135](file://packages/hud-view/src/GameplayHud.tsx#L88-L135) |
| surface 不透明 | 缺少 `--mizar-hud-surface-opacity` 或父级样式覆盖了 root style。 | [packages/hud-view/src/GameplayHud.tsx:104-114](file://packages/hud-view/src/GameplayHud.tsx#L104-L114) |
| 字体未生效 | `--mizar-hud-font-family` 未设置或上游覆盖。 | [packages/hud-view/src/gameplay-hud.css:1-20](file://packages/hud-view/src/gameplay-hud.css#L1-L20) |
| widget 变体样式错乱 | `hudDesignForVariant(variant)` 找不到保存风格，回退为 `current`。 | [packages/hud-view/src/hud-design.ts:1-8](file://packages/hud-view/src/hud-design.ts#L1-L8) |

### Widget 注册缺失

如果某 widget ID 未出现在 `IMPLEMENTED_RENDERERS`：

- `getHudRendererEntry` 抛错，会在模块初始化阶段提前暴露问题。
- 即使使用自定义 registry，渲染器为 null 时也会跳过，导致对应框不出现。
- 新增 widget 必须在描述符与 Web renderer 同步注册，并通过 `assertHudRendererRegistryConsistency()`。

**本节引用来源**  
- [packages/hud-view/src/hud-renderer-registry.tsx:1-118](file://packages/hud-view/src/hud-renderer-registry.tsx#L1-L118)

### 广播暂停画面不显示

| 条件 | 说明 |
|---|---|
| `programFresh` | telemetry 必须为 fresh。 |
| phase | 必须是 `paused`、`timeout_ct` 或 `timeout_t`。 |
| 顶部比分条 | `overlays?.pause.enabled` 为真，或 `top-score-bar.visible` 且 `showTimeout` 为真。 |
| `gg` | 必须为假才显示暂停画面。 |
| `series-strip` | `visible` 时才会显示；`series-strip` 不可见不会影响暂停画面主体。 |
| Chat | `chatEnabled` 为真且 telemetry fresh 时才显示暂停聊天。 |

**本节引用来源**  
- [packages/hud-view/src/GameplayHud.tsx:170-255](file://packages/hud-view/src/GameplayHud.tsx#L170-L255)  
- [packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx:1-116](file://packages/hud-view/src/widgets/broadcast-pause/BroadcastPause.tsx#L1-L116)

## 结论

`@mizar/hud-view` 的关键在于四个契约的稳定：

1. 输入契约：`ProgramView` 的 `kind`、`GameplayHudProps` 的主题与 overlays、`BpSnapshot`。
2. 数据契约：program snapshot 必须 fresh 并通过 `hasAcceptedProgramSnapshot`；radar snapshot 必须通过 `hasRadarViewFrame`，并由 `toRadarViewFrame` 转换为 toolkit frame。
3. 呈现契约：`HUD_WIDGET_REGISTRY`、`HUD_RENDERER_REGISTRY`、`placementToBox`、`hudDesignForVariant` 必须保持一致。
4. 样式契约：`themeStyle`、`assetStyle` 与 `AssetFonts` 共同提供 `--mizar-hud-*` 变量。

新增 widget 时应同步修改 widget 描述符与 renderer registry；调整主题时应优先修改 resolved preset 与语义 token，而不是直接改写 widget 内部的硬编码值；调试渲染问题时，先确认 program freshness、connection state、css 注入顺序与 registry 一致性，再进入具体 widget 或 radar adapter 的数据流。