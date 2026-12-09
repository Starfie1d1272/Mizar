# Radar 投影管线、地图几何与公开帧导出

<cite>
**本文引用的文件**
- [map-geometry.ts](file://packages/radar/src/map-geometry.ts)
- [default-map-geometry-provider.ts](file://packages/radar/src/default-map-geometry-provider.ts)
- [public-projection.ts](file://packages/radar/src/public-projection.ts)
- [frame.ts](file://packages/radar/src/frame.ts)
- [project-frame.ts](file://packages/radar/src/project-frame.ts)
- [index.ts](file://packages/radar/src/index.ts)
- [radar-game-data.test.ts](file://packages/radar/test/radar-game-data.test.ts)
- [map-name.ts](file://packages/core/src/map-name.ts)
- [radar.ts](file://packages/protocol/src/radar.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心类型与组件](#核心类型与组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：函数契约与示例](#附录函数契约与示例)

## 引言

@miscellaneous/mizar/radar 包承担从《反恐精英 2》观测雷达原始坐标到可视化可用坐标的转换职责。其工作分为三个层次：

第一层是地图几何抽象。`MapGeometry` 通过地图键、校准版本、世界坐标系原点、像素与世界单位比例以及参考尺寸，声明某一地图雷达图像的几何意义。`RadarLayerRule` 描述“单层地图”或“分层地图”的分类规则。

第二层是世界坐标归一化与层分类。`projectWorldPosition`、`projectWorldDirection` 和 `projectWorldRadius` 把游戏世界坐标或方向转换为归一化的雷达图像坐标、方向向量或半径；`classifyRadarLayer` 根据 Z 轴值与地图规则确定上层、下层或未知层。

第三层是公开雷达帧导出。`selectActiveRadarLayer` 在高层视角选择当前活跃层；`projectPublicRadarFrame` 对外输出稳定的图层名、活跃层、已过滤的玩家位置、炸弹信息以及弹药轨迹，同时剔除越界或无法解释的数据。

这些函数的设计目标不是替渲染器做平滑或猜测生命周期，而是提供确定性、可审计、可复现的基础投影能力。

## 项目结构

`@mizar/radar` 源码位于 `packages/radar/src`，其中：

- `frame.ts` 定义雷达帧输入及玩家、手雷、炸弹的只读数据结构。
- `map-geometry.ts` 定义地图几何、提供者协议、坐标、方向与半径投影主逻辑。
- `default-map-geometry-provider.ts` 使用 `@cs2-toolkit/game-data` 为支持的十张地图构建冻结地图几何，并实现地图名规范化。
- `public-projection.ts` 组合地图几何、位置投影和层选择策略，生成程序端可用的公开雷达帧。
- `project-frame.ts` 将底层遥测数据转换为 `RadarFrame`，供更高层消费。
- `index.ts` 统一暴露公共接口、类型与默认提供者常量。

```mermaid
graph TB
    GameData["@cs2-toolkit/game-data<br/>地图定义与校准"] --> GeometryProvider["defaultMapGeometryProvider"]
    MapName["canonicalizeCs2MapName<br/>@mizar/core"] --> GeometryProvider
    GeometryProvider --> PublicProjection["projectPublicRadarFrame"]
    GeometryProvider --> SelectLayer["selectActiveRadarLayer"]
    GeometryProvider --> PositionProject["projectWorldPosition"]
    GeometryProvider --> DirectionProject["projectWorldDirection"]
    GeometryProvider --> RadiusProject["projectWorldRadius"]
    FrameInput["RadarFrame<br/>telemetry + identity"] --> PublicProjection
    GeometryProvider --> Output["公开雷达帧"]
```

**图表来源**
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

**小节来源**
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)

## 核心类型与组件

### MapGeometry 字段含义

| 字段 | 类型 | 含义 |
|---|---|---|
| `mapKey` | `string` | 提供者规范使用的地图标识，例如 `de_mirage`。 |
| `calibrationRevision` | `string` | 可审计的校准快照修订号，当前固定为 `cs2-overview/2026-09-16`。 |
| `originWorld.x` | `number` | 雷达左上角 `(0, 0)` 对应的 X 世界坐标。 |
| `originWorld.y` | `number` | 雷达左上角 `(0, 0)` 对应的 Y 世界坐标。 |
| `scaleWorldUnitsPerPixel` | `number` | Valve 观测比例尺：每参考雷达像素对应多少世界单位。 |
| `referenceSize.width` | `number` | 校准参考栅格宽度。 |
| `referenceSize.height` | `number` | 校准参考栅格高度。 |
| `layerRule` | `RadarLayerRule` | 单层规则或 Z 阈值分层规则。 |

`MapGeometryProvider.resolve(mapName)` 接受字符串或 `null`。若地图键不能解析为支持地图，则返回 `null`，而不是抛出错误。这个失败路径让调用方无需逐行捕获异常，只需检查返回值是否为 `null`。

`RadarCoordinate.outOfBounds` 表示归一化坐标 `x` 或 `y` 不在闭区间 `[0, 1]` 内。也就是说，只要 `x < 0 || x > 1 || y < 0 || y > 1`，该点就被认为落在雷达可见区域之外。

### 配置与常量

| 名称 | 来源 | 说明 |
|---|---|---|
| `SUPPORTED_RADAR_MAP_KEYS` | `default-map-geometry-provider.ts` | 十张受支持地图的枚举列表。 |
| `SupportedRadarMapKey` | `default-map-geometry-provider.ts` | 从上述数组推导出的联合类型。 |
| `RADAR_CALIBRATION_REVISION` | `default-map-geometry-provider.ts` | 外部兼容的校准修订，值为 `cs2-overview/2026-09-16`。 |
| `RadarLayer` | `map-geometry.ts` | `'single' \| 'upper' \| 'lower' \| 'unknown'`。 |
| `RadarLayerRule` | `map-geometry.ts` | `{ kind: 'single' }` 或 `{ kind: 'z-threshold', splitZ: number }`。 |

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)

## 架构总览

下图展示世界坐标进入包后的主要决策路径。

```mermaid
flowchart TD
    Start["world position or direction or radius"] --> CheckFinite["检查有限性"]
    CheckFinite --> HasCalibration{"hasUsableCalibration"}
    HasCalibration -->|否| ReturnNull["返回 null"]
    HasCalibration -->|是| ToNormalized["调用 worldToNormalized"]
    ToNormalized --> AspectFix["横向等比校正"]
    AspectFix --> BoundsCheck{"outOfBounds"}
    BoundsCheck --> LayerClassify["按 layerRule 分类层"]
    LayerClassify --> Result["返回投影坐标、边界标志与层"]
```

**图表来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

## 详细组件分析

### 地图几何与投影工厂

`defaultMapGeometryProvider` 在模块加载时完成一次地图几何初始化：

1. 使用 `resolveSnapshot({ mode: 'realtime', allowRealtimeFallback: true })` 获取游戏数据快照。
2. 若快照为 `null`，直接抛出 `Failed to resolve @cs2-toolkit/game-data snapshot for radar`。
3. 对 `SUPPORTED_RADAR_MAP_KEYS` 中的每张地图调用 `getMap(gameDataSnapshot, mapKey)`。
4. 若某地图校准缺失，抛出 `Missing @cs2-toolkit/game-data calibration for ${mapKey}`。
5. 用 `Object.freeze` 冻结最终几何对象，包括 `originWorld`、`referenceSize` 与 `layerRule`。这意味着运行时不应改写返回值。
6. `toMapGeometry` 中，`splitZ === null` 映射为 `{ kind: 'single' }`；否则构造 `{ kind: 'z-threshold', splitZ }`。
7. 模块级初始化还会冻结 `MAP_GEOMETRIES` 字典。

`canonicalMapKey` 先调用 `canonicalizeCs2MapName`，再用 `SUPPORTED_RADAR_MAP_KEYS` 校验白名单。因此：

- `canonicalizeCs2MapName('de_inferno')` 返回 `de_inferno`。
- `canonicalizeCs2MapName('Mirage')` 经 `@cs2-toolkit/game-data` 规范化后得到 `de_mirage`。
- `canonicalizeCs2MapName(' ')` 返回 `null`。
- `resolve(null)` 直接返回 `null`。
- `resolve('de_cbble')` 不在白名单中，同样返回 `null`。

```mermaid
flowchart TD
    ResolveCall["resolve(mapName)"] --> NullCheck{"mapName === null?"}
    NullCheck -->|是| ReturnNull["返回 null"]
    NullCheck -->|否| Canonical["canonicalizeCs2MapName(mapName)"]
    Canonical --> WhiteList{"在白名单内?"}
    WhiteList -->|否| ReturnNull2["返回 null"]
    WhiteList -->|是| Lookup["查找冻结的 MAP_GEOMETRIES"]
    Lookup --> ReturnGeometry["返回地图几何"]
```

**图表来源**
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

**小节来源**
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [radar-game-data.test.ts:1-51](file://packages/radar/test/radar-game-data.test.ts#L1-L51)

### classifyRadarLayer

`classifyRadarLayer(z, geometry)` 的职责是把 Z 值和地图规则映射为单一层。

判定顺序如下：

1. 若 `layerRule.kind === 'single'`，恒返回 `'single'`，即使 `z` 为 `null`。
2. 若 `layerRule.splitZ` 不是有限数值，返回 `'unknown'`。
3. 调用 `@cs2-toolkit/game-data` 中的 `classifyMapLayer(z, { splitZ })`。
4. 若返回值是 `'default'`，重映射为 `'upper'`；其他返回值保持原值。
5. 合法情况下，`z` 低于 `splitZ` 通常判为上层的概念空间，`z` 高于 `splitZ` 判为下层；具体行为由下游 `classifyMapLayer` 决定。测试用例把 `-400` 判为上层、把 `-600` 判为下层。

最小示例要素如下：

| 要素 | 值 |
|---|---|
| 输入 | `z = -400`，`geometry` 来自 `resolve('de_nuke')` |
| 规则 | `{ kind: 'z-threshold', splitZ }` |
| 预期 | 返回 `'upper'` |
| 失败 | `z` 非有限时返回 `'unknown'` |

注意：此函数只负责层分类，不访问 `position.z` 边界；边界判断由 `projectWorldPosition` 单独处理。

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [radar-game-data.test.ts:1-51](file://packages/radar/test/radar-game-data.test.ts#L1-L51)

### projectWorldPosition

`projectWorldPosition(position, geometry)` 将世界坐标转换为雷达归一化坐标。

失败路径包括：

1. `position` 为 `null`。
2. `position.x`、`position.y` 或 `position.z` 中存在非有限值。
3. `hasUsableCalibration(geometry)` 失败。该校验要求 `originWorld.x`、`originWorld.y`、`scaleWorldUnitsPerPixel`、`referenceSize.width`、`referenceSize.height` 均为有限值，且 `scaleWorldUnitsPerPixel` 大于零，两个参考尺寸也大于零。

成功时执行以下步骤：

1. 将 `{ x, y }` 与 `posX`、`posY`、`scale`、`referenceSize.width` 传入 `worldToNormalized`，得到 `{ x, y }` 标准化坐标。
2. `normalized.x` 直接作为 `x`。
3. `normalized.y` 进行横向等比校正：只有当 `referenceSize.height` 等于 `referenceSize.width` 时才保持原值；否则乘以 `referenceSize.width / referenceSize.height`。这样可以把基于正方形采样导出的纵向坐标重新对齐到宽高比不同的参考栅格。
4. `outOfBounds` 为 `x < 0 || x > 1 || y < 0 || y > 1`。
5. `layer` 由 `classifyRadarLayer(position.z, geometry)` 计算。

返回值是 `RadarProjectedPosition | null`，包含 `x`、`y`、`outOfBounds` 与 `layer`。

```mermaid
flowchart TD
    Entry["position + geometry"] --> NullFiniteCheck{"position 为 null<br/>或 xyz 非有限?"}
    NullFiniteCheck -->|是| FailNull["返回 null"]
    NullFiniteCheck -->|否| CalibCheck{"hasUsableCalibration"}
    CalibCheck -->|是| WorldToNorm["worldToNormalized"]
    CalibCheck -->|否| FailNull
    WorldToNorm --> Aspect{"height === width?"}
    Aspect -->|是| UseY["直接使用 normalized.y"]
    Aspect -->|否| FixY["normalized.y * width / height"]
    UseY --> OutOfBounds["x < 0 || x > 1 || y < 0 || y > 1"]
    FixY --> OutOfBounds
    OutOfBounds --> Layer["classifyRadarLayer(position.z, geometry)"]
    Layer --> Result["{ x, y, outOfBounds, layer }"]
```

**图表来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [radar-game-data.test.ts:1-51](file://packages/radar/test/radar-game-data.test.ts#L1-L51)

### projectWorldDirection

`projectWorldDirection(forward)` 返回雷达图像坐标轴上的单位方向向量。

判定规则如下：

1. `forward` 为 `null`，返回 `null`。
2. 计算平面长度 `planarLength = Math.hypot(forward.x, forward.y)`。
3. 若 `planarLength` 非有限或为 `0`，返回 `null`。
4. 否则返回 `{ x: forward.x / planarLength, y: -forward.y / planarLength }`。

这里 `y` 取负的原因是与 CS2 overview 的 Y 轴假设一致：CS2 的观测视图 Y 轴向下增长，因此需要将世界正向 Y 反射到归一化径向上。

返回值是 `RadarDirection | null`，即单位向量。它没有 `z` 分量，也不包含任何平滑或生命状态假设。

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

### projectWorldRadius

`projectWorldRadius(worldRadius, geometry)` 将世界半径归一化为雷达图像半径。

失败条件是：

1. `worldRadius` 非有限。
2. `worldRadius < 0`。
3. `hasUsableCalibration(geometry)` 失败。

成功时按以下公式计算：

```
normalizedRadius = worldRadius / (scaleWorldUnitsPerPixel × referenceSize.width)
```

即世界半径除以每帧横向覆盖的世界宽度，从而得到相对于整幅雷达图宽度的归一化半径。

返回值为 `number | null`。

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

### selectActiveRadarLayer

`selectActiveRadarLayer(frame.players | observedPlayerSourceId, geometry)` 决定当前应显示的活跃层。

判定顺序如下：

1. 若地图是单层规则，直接返回 `'single'`。
2. 尝试找到 `sourcePlayerId === observedPlayerSourceId` 的玩家。
3. 若焦点玩家存在、位置可投影、未越界且层不为 `'unknown'`，则返回该玩家所在层。
4. 否则遍历所有存活玩家，统计可投影且未越界玩家的 `upper` 和 `lower` 计数。
5. 若两者相等，返回 `'unknown'`；否则返回多数的层。

存活判定使用 `player.lifeState !== 'alive'`；未投影出结果或 `outOfBounds` 的玩家不计入票数。

返回值是 `RadarLayer`。

```mermaid
flowchart TD
    Start["players + observedPlayerSourceId"] --> SingleCheck{"layerRule.kind === 'single'?"}
    SingleCheck -->|是| ReturnSingle["返回 'single'"]
    SingleCheck -->|否| FindFocus["查找焦点玩家"]
    FindFocus --> FocusValid{"位置可投影<br/>未越界且层已知?"}
    FocusValid -->|是| ReturnFocus["返回焦点玩家层"]
    FocusValid -->|否| CountUpperLower["统计存活且有效 player"]
    CountUpperLower --> Compare{"upper === lower?"}
    Compare -->|是| ReturnUnknown["返回 'unknown'"]
    Compare -->|否| ReturnMajority["返回多数层"]
```

**图表来源**
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

**小节来源**
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)

### projectPublicRadarFrame

`projectPublicRadarFrame(frame)` 输出面向程序的稳定雷达帧。

前置校验包括：

1. `frame.telemetryFreshness !== 'fresh'`，返回 `null`。
2. `frame.identityState === 'mismatch'`，返回 `null`。
3. `defaultMapGeometryProvider.resolve(frame.mapName)` 为 `null`，返回 `null`。

内部投影器 `project(world)` 的行为是：

- 调用 `projectWorldPosition(world, geometry)`。
- 若结果为 `null`、`outOfBounds` 或 `layer === 'unknown'`，返回 `null`。
- 否则返回 `{ x, y, layer }`。

活跃层由 `selectActiveRadarLayer(frame, geometry)` 决定；若结果仍为 `'unknown'`，输出中将其替换为 `null`。

各字段规则如下：

| 输出字段 | 类型 | 规则 |
|---|---|---|
| `mapName` | `string` | 取自 `geometry.mapKey`。 |
| `calibrationRevision` | `string` | 取自 `geometry.calibrationRevision`。 |
| `layers` | `KnownLayer[]` | 单层地图为 `['single']`，否则为 `['upper', 'lower']`。 |
| `activeLayer` | `KnownLayer \| null` | `'unknown'` 被归一化为 `null`。 |
| `players` | 数组 | `position` 由投影器计算；`facing` 仅在 `lifeState === 'alive'` 时调用 `projectWorldDirection`，否则为 `null`。 |
| `bomb.position` | 位置对象或 `null` | 由投影器过滤无效值。 |
| `utility` | 数组 | 保留来源实体 ID、种类、拥有者、位置、生命周期和效果时间；`flames` 中的空位置会被丢弃。 |

`facing` 与 `position` 的分离很重要：一个已经死亡的玩家可以有历史位置，但方向字段必须显式为空，避免调用方误认为其朝向有效。

`utility.flames` 使用 `flatMap`，仅当 `project(flame.position)` 返回非 `null` 时才加入 `{ sourceFlameId, position }`；空位置火焰整个子条目被丢弃。

**小节来源**
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)

### 输入帧结构与协议约定

内部 `RadarFrame` 包含遥测新鲜度、身份状态、地图名、观察玩家 ID、覆盖率、玩家、炸弹与手雷。`projectRadarFrame` 负责从 `ProgramSafeRuntimeView`、身份解析和上下文推导出该结构；它会排序玩家与手雷实体，确保输出相对稳定。

外部协议使用 Zod 模式约束 `radarPayload`，规定新鲜度、身份状态、地图名、玩家位置、生命值、手雷与炸弹字段的形式。这一层保证跨进程或广播场景下数据结构的一致性，但不参与地理投影计算。

**小节来源**
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

## 依赖关系分析

下图展示模块间的静态依赖与主要数据流向。

```mermaid
graph LR
    Index["packages/radar/src/index.ts"] --> MapGeometry["map-geometry.ts"]
    Index --> DefaultProvider["default-map-geometry-provider.ts"]
    Index --> PublicProj["public-projection.ts"]
    Index --> ProjectFrame["project-frame.ts"]
    ProjectFrame --> FrameTypes["frame.ts"]
    PublicProj --> MapGeometry
    PublicProj --> DefaultProvider
    DefaultProvider --> GameData["@cs2-toolkit/game-data"]
    DefaultProvider --> MapNameCore["@mizar/core/map-name"]
    MapGeometry --> GameData
    ProjectFrame --> CoreMatchContext["@mizar/core/match-context"]
    ProjectFrame --> CoreIdentity["@mizar/core/identity"]
    Protocol["packages/protocol/src/radar.ts"] --> RadarTypes["radar payload types"]
```

**图表来源**
- [index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)

包的主要外部依赖如下：

| 依赖 | 用途 |
|---|---|
| `@cs2-toolkit/game-data` | 获取地图校准、`classifyMapLayer` 与 `worldToNormalized`。 |
| `@mizar/core/map-name` | 规范化 CS2 地图名。 |
| `@mizar/core/telemetry` | 观测向量、手雷火焰、边阵营等基础观测类型。 |
| `@mizar/core/projection` | 投影阶段的新鲜度、身份、武器与玩家显示逻辑。 |
| `@mizar/core/identity` | 身份解析状态。 |
| `@mizar/core/match-context` | 队伍阵容与会话上下文。 |

需要注意的是：`MapGeometry` 的 `referenceSize.width` 与 `referenceSize.height` 来自校准对象，而 `toMapGeometry` 把二者都设为同一个 `referenceSize` 数值。因此横向等比分支在实际十张地图集合上可能较少命中，但该分支保证了未来出现矩形校准时的正确性。

**小节来源**
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)

## 性能考量

- **不要每帧重复 `defaultMapGeometryProvider.resolve(...)`**。`resolve` 只做一次字符串规范化与字典查找，成本通常较低，但若同一帧需要为多个玩家或子弹多次解析同一地图，可在每帧开始时缓存 `geometry`，并把该几何传给后续 `projectWorldPosition`、`classifyRadarLayer`、`projectWorldDirection` 和 `projectWorldRadius` 调用。
- **`projectWorldPosition` 被多次调用的优化点**：`selectActiveRadarLayer` 会调用一次焦点玩家投影，再遍历存活玩家调用一次。如果外层还需要再次投影同一玩家，应缓存该 `RadarProjectedPosition`，避免重复 `worldToNormalized` 与层分类。
- **`classifyRadarLayer` 可复用**：同一 `position.z` 在同一帧不会改变，适合随位置结果一起缓存。
- **`projectPublicRadarFrame` 本身是无副作用投影**：不保存历史、不做插值，这有利于每次完整重算而不引入状态竞争问题。
- **`Object.freeze` 只在模块加载期执行**：调用路径中不再执行深拷贝，但也不能假定所有嵌套对象都可安全修改，应保持只读语义。
- **手雷火焰的 `flatMap` 在火焰较多时有 O(n) 开销**，这是按实际数据来源进行的线性筛选，整体与帧数据规模成正比。

[本节为通用性能建议，不直接分析特定代码段]

## 故障排查指南

### 常见返回值与原因对照

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| `resolve('xxx')` 返回 `null` | 地图名为 `null`、未在支持白名单、或规范化后无法匹配。 | 打印输入地图名；确认是否属于 `SUPPORTED_RADAR_MAP_KEYS`。 |
| 模块启动抛错 `Failed to resolve @cs2-toolkit/game-data snapshot for radar` | `resolveSnapshot` 返回 `null`。 | 检查 `@cs2-toolkit/game-data` 是否可用及运行环境是否允许实时回退。 |
| 模块启动抛错 `Missing @cs2-toolkit/game-data calibration for de_xxx` | `getMap` 返回 `null`。 | 检查该地图是否仍在支持列表中，以及游戏数据快照是否包含校准。 |
| `projectWorldPosition` 返回 `null` | `position` 为 `null`，`x/y/z` 非有限，或 `hasUsableCalibration` 失败。 | 记录输入向量与几何字段；验证 `scale` 为正、`referenceSize` 为正。 |
| `projectWorldDirection` 返回 `null` | `forward` 为 `null`，或平面长度为 `0`、非有限。 | 检查角色静止或旋转数据；必要时在调用前跳过。 |
| `projectWorldRadius` 返回 `null` | 半径为负、非有限或几何不可用。 | 调用前裁剪为 `Math.max(0, value)` 前先明确失败语义。 |
| `projectPublicRadarFrame` 返回 `null` | 新鲜度不是 `fresh`，或身份状态为 `mismatch`，或地图几何未解析。 | 优先检查 `telemetryFreshness` 与 `identityState`。 |
| 玩家位置出现在层外 | `outOfBounds` 为真。 | 由 `projectPublicRadarFrame` 自动剔除；若自行使用需显式判断。 |
| `activeLayer` 为 `null` | 无可靠焦点玩家，或存活玩家 `upper` 与 `lower` 平票。 | 可视作“未知”，不强制动画。 |
| `players[i].facing` 为 `null` | `lifeState !== 'alive'`。 | 死亡玩家不应绘制方向线。 |

### NaN、null 与负半径的最小修复思路

| 场景 | 最小处理 |
|---|---|
| 输入可能是 `NaN` | 对任意数值使用 `Number.isFinite` 后再进入投影函数。 |
| 输入是 `null` | 对 `projectWorldPosition`、`projectWorldDirection` 保持现有 `null` 语义，调用方据此跳过渲染。 |
| 半径可能为负 | 在 `projectWorldRadius` 之前拒绝负数；也可在业务层统一为 `0` 并打诊断日志。 |
| `splitZ` 非有限 | `classifyRadarLayer` 返回 `'unknown'`；`projectPublicRadarFrame` 会把层为 `'unknown'` 的位置排除。 |
| 几何不可用 | 立即返回 `null`，不要再继续执行 `worldToNormalized`。 |
| 地图未知 | `resolve` 返回 `null`，`projectPublicRadarFrame` 整体返回 `null`。 |
| `identityState === 'mismatch'` | 阻止生成公开雷达帧，避免将失配身份下的渲染输出给下游。 |

### 越界与层未知的综合行为

`projectPublicRadarFrame` 的隐式规则如下：

- `project` 会丢弃 `outOfBounds` 或 `layer === 'unknown'` 的位置。
- `selectActiveRadarLayer` 在焦点玩家越界或层未知时退化到投票策略。
- 若投票结果仍是 `'unknown'`，`activeLayer` 变为 `null`。
- `layers` 仍然保持 `['single']` 或 `['upper', 'lower']`，以便下游知道预期图层集合。

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)

## 结论

@miscellaneous/mizar/radar 包的几何抽象把地图校准从渲染逻辑中分离出来，形成一条清晰的数据链：地图提供者 → 世界坐标归一化 → 层分类 → 活跃层选择 → 公开帧导出。

它的健壮性主要来自三类失败快速返回：

1. 输入非有限或为 `null`。
2. 几何校准不满足正尺度与正分辨率约束。
3. 外部地图定义不可用、身份失配或遥测尚未达到 `fresh`。

它对上层只暴露确定性投影与布尔型边界标志，不负责平滑、历史或猜测。渲染侧可以在此基础上追加淡入、延迟或插值，但不应覆盖 `outOfBounds`、`null` 与 `facing` 为空的约定。

## 附录：函数契约与示例

### MapGeometry 与 MapGeometryProvider

| 名称 | 参数 | 返回值 | 失败结果 |
|---|---|---|---|
| `MapGeometry` | 只读类型 | — | — |
| `MapGeometryProvider.resolve` | `string \| null` | `MapGeometry \| null` | 地图名无效或不在白名单时返回 `null`。 |

示例要点：

- `defaultMapGeometryProvider.resolve(null)` 返回 `null`。
- `defaultMapGeometryProvider.resolve('de_cbble')` 返回 `null`。
- `defaultMapGeometryProvider.resolve('Mirage').mapKey` 应为 `de_mirage`。

### classifyRadarLayer

| 名称 | 参数 | 返回值 |
|---|---|---|
| `classifyRadarLayer` | `z: number \| null`，`geometry: MapGeometry` | `RadarLayer` |

最小示例要点：

- 单层地图：`z = null` 返回 `'single'`。
- `de_nuke`：`z = -400` 返回 `'upper'`，`z = -600` 返回 `'lower'`。
- 非有限 `splitZ`：返回 `'unknown'`。

### projectWorldPosition

| 名称 | 参数 | 返回值 |
|---|---|---|
| `projectWorldPosition` | `position: ObservedVector3 \| null`，`geometry: MapGeometry` | `RadarProjectedPosition \| null` |

输入与计算要点：

- `worldToNormalized` 接收 `{ x, y }`、`posX`、`posY`、`scale`、`referenceSize.width`。
- 横向等比校正只在宽高不相等时调整 `y`。
- 失败条件包括 `position` 为 `null`、xyz 非有限或 `hasUsableCalibration` 失败。
- 返回包含 `x`、`y`、`outOfBounds` 与 `layer`。

### projectWorldDirection

| 名称 | 参数 | 返回值 |
|---|---|---|
| `projectWorldDirection` | `forward: ObservedVector3 \| null` | `RadarDirection \| null` |

要点：

- 平面长度为零或非有限返回 `null`。
- 返回单位向量。
- `y` 取负以适配 CS2 overview 的 Y 轴向下语义。

### projectWorldRadius

| 名称 | 参数 | 返回值 |
|---|---|---|
| `projectWorldRadius` | `worldRadius: number`，`geometry: MapGeometry` | `number \| null` |

要点：

- 非有限或负半径返回 `null`。
- 几何不可用时返回 `null`。
- 归一化半径为世界半径除以世界宽度。

### selectActiveRadarLayer

| 名称 | 参数 | 返回值 |
|---|---|---|
| `selectActiveRadarLayer` | `Pick<RadarFrame, 'players' \| 'observedPlayerSourceId'>`，`geometry: MapGeometry` | `RadarLayer` |

要点：

- 单层地图直接返回 `'single'`。
- 优先使用焦点玩家层。
- 存活玩家计票相等的返回 `'unknown'`。

### projectPublicRadarFrame

| 名称 | 参数 | 返回值 |
|---|---|---|
| `projectPublicRadarFrame` | `frame: RadarFrame` | 公开帧对象或 `null` |

失败快速返回条件：

1. `telemetryFreshness !== 'fresh'`。
2. `identityState === 'mismatch'`。
3. `defaultMapGeometryProvider.resolve(frame.mapName)` 返回 `null`。

过滤规则：

- 位置为 `null`、`outOfBounds` 或 `layer === 'unknown'` 的玩家位置被丢弃。
- `activeLayer === 'unknown'` 被归一化为 `null`。
- `lifeState !== 'alive'` 的玩家 `facing` 为 `null`。
- `utility` 中位置无效的火焰被丢弃。
- `layers` 为 `['single']` 或 `['upper', 'lower']`。

最小使用流程如下：

1. 调用 `projectRadarFrame` 创建内部帧。
2. 检查 `telemetryFreshness` 与 `identityState`。
3. 调用 `projectPublicRadarFrame(frame)`。
4. 若返回 `null`，跳过渲染。
5. 若返回非 `null`，读取 `layers`、`activeLayer`、`players`、`bomb` 与 `utility`。
6. 渲染 `players[i].position` 前仍应容忍 `null`，并在 `facing` 非 `null` 时才绘制方向线。

**小节来源**
- [map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [radar-game-data.test.ts:1-51](file://packages/radar/test/radar-game-data.test.ts#L1-L51)
- [map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)