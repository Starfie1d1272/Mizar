# Radar 地图投影与帧数据

<cite>
**本文引用的文件**
- [packages/radar/src/index.ts](file://packages/radar/src/index.ts)
- [packages/radar/src/frame.ts](file://packages/radar/src/frame.ts)
- [packages/radar/src/project-frame.ts](file://packages/radar/src/project-frame.ts)
- [packages/radar/src/public-projection.ts](file://packages/radar/src/public-projection.ts)
- [packages/radar/src/map-geometry.ts](file://packages/radar/src/map-geometry.ts)
- [packages/radar/src/default-map-geometry-provider.ts](file://packages/radar/src/default-map-geometry-provider.ts)
- [packages/protocol/src/radar.ts](file://packages/protocol/src/radar.ts)
- [packages/core/src/map-name.ts](file://packages/core/src/map-name.ts)
- [packages/core/src/projection/identity.ts](file://packages/core/src/projection/identity.ts)
- [packages/core/src/runtime/freshness.ts](file://packages/core/src/runtime/freshness.ts)
- [packages/radar/test/radar-game-data.test.ts](file://packages/radar/test/radar-game-data.test.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能注意事项](#性能注意事项)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

`@mizar/radar` 是 Mizar 产品中的“雷达”子包，负责把底层 CS2 遥测、程序运行时与身份解析结果，转换成面向上层渲染层使用的雷达坐标投影数据。该包对外暴露三类能力：

1. **帧构造**：`projectRadarFrame` 从 `@mizar/core` 的遥测对象（玩家、手雷、炸弹）和运行时视图构造内部帧 `RadarFrame`，同时完成排序、名称决议、队伍名推导与武器筛选。
2. **坐标体系与投影**：通过 `MapGeometry` / `MapGeometryProvider`、`classifyRadarLayer`、`projectWorldPosition`、`projectWorldDirection`、`projectWorldRadius` 建立世界坐标系到归一化雷达图像坐标系的映射。
3. **公开帧导出**：`selectActiveRadarLayer` 与 `projectPublicRadarFrame` 基于当前地图几何与策略选出活跃图层，并把位置/朝向转换为仅包含字段与校验后的公共输出结构。

文档目标聚焦三部分：**雷达坐标体系**、**观测帧构造**、**公开帧导出**。每个导出都给出 import path、函数签名要点、配置含义、返回值类型、失败结果与最小使用示例，并覆盖常见错误路径。

## 项目结构

包内按职责划分为四个源文件与一个测试：

```mermaid
graph TB
    index_ts["index.ts<br/>统一导出"] --> frame_ts["frame.ts<br/>类型定义 RadarFrame / RadarPlayer / RadarBomb / RadarGrenade"]
    index_ts --> project_frame_ts["project-frame.ts<br/>projectRadarFrame + RadarProjectionInput"]
    index_ts --> map_geometry_ts["map-geometry.ts<br/>坐标体系 classifyRadarLayer / projectWorld*"]
    index_ts --> default_map_provider_ts["default-map-geometry-provider.ts<br/>默认地图提供者"]
    index_ts --> public_projection_ts["public-projection.ts<br/>selectActiveRadarLayer / projectPublicRadarFrame"]

    project_frame_ts --> core_identity["@mizar/core Identity"]
    project_frame_ts --> core_runtime["@mizar/core Runtime 连续性策略"]
    project_frame_ts --> core_telemetry["@mizar/core 遥测 Observed*"]
    project_frame_ts --> core_projection["@mizar/core Projection"]
    map_geometry_ts --> cs2_game_data["@cs2-toolkit/game-data"]
    default_map_provider_ts --> cs2_game_data
    default_map_provider_ts --> core_map_name["core/map-name"]
    public_projection_ts --> map_geometry_ts
    public_projection_ts --> default_map_provider_ts
    protocol_radar_ts["protocol/radar.ts<br/>Zod schema"] -.-> frame_ts
```

**图示来源**
- [packages/radar/src/index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/radar/src/map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [packages/radar/src/default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [packages/protocol/src/radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

关键导入关系见下图。

```mermaid
graph LR
    subgraph "本包"
        PFR["projectRadarFrame"]
        SPRL["selectActiveRadarLayer"]
        PPFR["projectPublicRadarFrame"]
        MW["map-geometry.*"]
        DMP["defaultMapGeometryProvider"]
    end
    subgraph "@mizar/core"
        CORE_ID["identity"]
        CORE_RT["runtime/freshness"]
        CORE_TEL["telemetry/*"]
        CORE_PRJ["projection/*"]
        CORE_MAP["map-name"]
    end
    subgraph "外部"
        GD["@cs2-toolkit/game-data"]
    end
    PFR --> CORE_ID
    PFR --> CORE_RT
    PFR --> CORE_TEL
    PFR --> CORE_PRJ
    PPFR --> DMP
    PPFR --> MW
    SPRL --> MW
    DMP --> GD
    DMP --> CORE_MAP
    MW --> GD
```

**图示来源**
- [packages/radar/src/project-frame.ts:1-20](file://packages/radar/src/project-frame.ts#L1-L20)
- [packages/radar/src/public-projection.ts:1-10](file://packages/radar/src/public-projection.ts#L1-L10)
- [packages/radar/src/default-map-geometry-provider.ts:1-6](file://packages/radar/src/default-map-geometry-provider.ts#L1-L6)
- [packages/radar/src/map-geometry.ts:1-2](file://packages/radar/src/map-geometry.ts#L1-L2)

**章节来源**
- [packages/radar/src/index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [packages/radar/package.json:1-25](file://packages/radar/package.json#L1-L25)

## 核心组件

| 模块 | 主要导出 | 职责 |
| --- | --- | --- |
| `./frame.js` | `RadarPlayer`、`RadarBomb`、`RadarGrenade`、`RadarFrame` | 定义雷达内部数据结构的 Type-only 契约，与协议层的 Zod schema 保持对齐 |
| `./project-frame.js` | `RadarProjectionInput`、`projectRadarFrame` | 将运行时与遥测合并为可排序、可稳定比较的 `RadarFrame` |
| `./map-geometry.js` | `classifyRadarLayer`、`projectWorldPosition`、`projectWorldDirection`、`projectWorldRadius` | 世界坐标→归一化雷达坐标转换、图层判定与半径换算 |
| `./default-map-geometry-provider.js` | `SUPPORTED_RADAR_MAP_KEYS`、`RADAR_CALIBRATION_REVISION`、`defaultMapGeometryProvider` | 提供支持的 10 张地图的标定快照 |
| `./public-projection.js` | `selectActiveRadarLayer`、`projectPublicRadarFrame` | 根据活跃图层规则产出供外部（如 RivalHub radar-view）消费的无裁剪公开帧 |

**章节来源**
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/radar/src/map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)
- [packages/radar/src/default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

## 架构总览

整体流程分为三段：**遥测→内部帧**、**内部帧→公开帧**、**世界坐标→雷达像素坐标**。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant PFR as "projectRadarFrame"
    participant CORE as "@mizar/core 运行时/身份/遥测"
    participant DMP as "defaultMapGeometryProvider"
    participant PROJ as "projectPublicRadarFrame"
    participant MG as "map-geometry"

    Caller->>PFR: RadarProjectionInput
    PFR->>CORE: getProgramSafeRuntimeFreshness()
    PFR->>CORE: isProjectionIdentityCurrent()
    PFR->>CORE: derivePlayerLifeState()/livePlayerDisplayName()/matchPlayerDisplayName()
    PFR-->>Caller: RadarFrame

    Caller->>DMP: resolve(mapName)
    DMP-->>Caller: MapGeometry | null

    Caller->>PROJ: RadarFrame
    PROJ->>MG: projectWorldPosition() / projectWorldDirection()
    PROJ->>PROJ: selectActiveRadarLayer()
    PROJ-->>Caller: PublicRadarOutput | null
```

**图示来源**
- [packages/radar/src/project-frame.ts:125-146](file://packages/radar/src/project-frame.ts#L125-L146)
- [packages/radar/src/public-projection.ts:29-75](file://packages/radar/src/public-projection.ts#L29-L75)
- [packages/radar/src/map-geometry.ts:92-143](file://packages/radar/src/map-geometry.ts#L92-L143)

## 详细组件分析

### 第一部分：雷达帧结构与字段语义

#### RadarPlayer

`RadarPlayer` 描述一个玩家的观测状态，字段语义如下：

| 字段 | 类型 | 取值语义 |
| --- | --- | --- |
| `sourcePlayerId` | `string` | 遥测来源玩家 ID，用于排序与观察者定位匹配 |
| `canonicalPlayerId` | `string \| null` | 跨对局稳定的 canonical 玩家 ID；身份未就绪或分辨率不可用时为 `null` |
| `displayName` | `string \| null` | 最终显示名，由 `livePlayerDisplayName` 综合 display name、team entry name、side name 决定 |
| `side` | `SourceSide` | CT/T/unknown |
| `observerSlot` | `number \| null` | 观察员槽位 |
| `lifeState` | `'alive' \| 'dead' \| 'unknown'` | 来自 `derivePlayerLifeState(player.state?.health)` |
| `position` | `ObservedVector3 \| null` | 三维位置，可能为 `null` |
| `forward` | `ObservedVector3 \| null` | 前向单位向量，可能为 `null` |
| `health` | `number \| null` | 生命值 |
| `flashAmount` | `number \| null` | 致盲量 |
| `activeWeapon` | `{ name, ammoClip, state } \| null` | 处于 `active` 或 `reloading` 的唯一候选武器；否则为 `null` |

`activeWeapon.name/ammoClip/state` 中，`state` 合法取值为 `'active' | 'holstered' | 'reloading' | 'unknown'` 或 `null`，由候选武器原始字段保留并填充。

#### RadarBomb

| 字段 | 类型 | 取值语义 |
| --- | --- | --- |
| `state` | `BombState \| null` | carried/dropped/planting/planted/defusing/exploded/defused/unknown |
| `position` | `ObservedVector3 \| null` | 放置点位置 |
| `sourcePlayerId` | `string \| null` | 持有者来源 ID |

当遥测中不存在 `bomb` 时，整个字段为 `null`。

#### RadarGrenade

| 字段 | 类型 | 取值语义 |
| --- | --- | --- |
| `sourceEntityId` | `string` | 爆炸物实体标识，排序用键 |
| `kind` | `string \| null` | 烟雾、闪光、燃烧等类型 |
| `ownerSourceId` | `string \| null` | 所有者来源 ID |
| `position` | `ObservedVector3 \| null` | 中心位置 |
| `velocity` | `ObservedVector3 \| null` | 速度 |
| `lifetimeSeconds` | `number \| null` | 生命周期秒数 |
| `effectTimeSeconds` | `number \| null` | 生效持续时间 |
| `flames` | `readonly ObservedGrenadeFlame[]` | 经 `sourceFlameId` localeCompare 排序后的火焰列表 |

`flames` 被拷贝数组后以 `sourceFlameId.localeCompare` 升序排序，保证输出顺序稳定且可 diff。

#### RadarFrame 顶层字段

| 字段 | 类型 | 取值语义 |
| --- | --- | --- |
| `cursor` | `ProjectionCursor` | 当前 program cursor |
| `telemetryFreshness` | `'awaiting' \| 'fresh' \| 'stale'` | 来自 `getProgramSafeRuntimeFreshness` |
| `identityState` | `IdentityState` | 来自 `getProjectionIdentityState` |
| `mapName` | `string \| null` | 遥测 map name，缺省为 `null` |
| `observedPlayerSourceId` | `string \| null` | 当前观察玩家 sourcePlayerId |
| `coverage.allPlayers/bomb/grenades` | `TelemetryCoverageStatus` | 遥测覆盖率；遥测缺失时为 `'absent'` |
| `players` | `readonly RadarPlayer[]` | 已按 `sourcePlayerId` 排序 |
| `bomb` | `RadarBomb \| null` | 见上 |
| `grenades` | `readonly RadarGrenade[]` | 已按 `sourceEntityId` 排序 |

其中 `coverage` 的合法枚举在协议层定义为 `'present' | 'absent' | 'degraded'`，内部缺省时写回 `'absent'`。

#### 从 @mizar/core 到 RadarFrame 的一一对应

```mermaid
flowchart TD
    A["ObservedPlayer"] --> B["sourcePlayerId → RadarPlayer.sourcePlayerId"]
    A --> C["side → RadarPlayer.side ?? 'unknown'"]
    A --> D["observerSlot → RadarPlayer.observerSlot ?? null"]
    A --> E["state.health → derivePlayerLifeState → lifeState"]
    A --> F["position → RadarPlayer.position ?? null"]
    A --> G["forward → RadarPlayer.forward ?? null"]
    A --> H["state.health → health"]
    A --> I["state.flashed → flashAmount"]
    A --> J["weapons[active/reload] 候选 → activeWeapon"]
    K["ObservedGrenade"] --> L["flames.sort(sourceFlameId)"]
    M["BombState telemetry"] --> N["RadarBomb { state, position, sourcePlayerId }"]
    O["ProgramSafeRuntimeView"] --> P["cursor / coverage / freshness"]
```

**图示来源**
- [packages/radar/src/project-frame.ts:49-123](file://packages/radar/src/project-frame.ts#L49-L123)
- [packages/radar/src/project-frame.ts:125-146](file://packages/radar/src/project-frame.ts#L125-L146)

具体对应规则说明：

- `sourcePlayerId` 直接透传；`canonicalPlayerId` 由 `canonicalPlayerFor` 返回 `undefined` 时用 `null` 兜底。
- `displayName` 来自 `livePlayerDisplayName`，输入候选为 `(player.displayName?, matchPlayerDisplayName(context, sourcePlayerId)?, entrant?.name, sideName)`，并在 `preferCanonicalPlayerNames === true` 时优先匹配 canonical displayName。
- `side` 来自 `player.side ?? 'unknown'`；`sideName` 只在 `fresh && telemetry.coverage.map === 'present'` 时按 CT/T 分支取 `telemetry.telemetry.map.sides.ct/t.name`。
- `entrants` 仅在 `canonical !== undefined && context !== undefined` 时从 `[context.entrants.a, context.entrants.b]` 中按 `entryId` 查找。
- `weapon` 候选由 `player.weapons.filter(weapon.state === 'active' || weapon.state === 'reloading')` 得到，长度为 1 时才取，否则为 `null`。
- `bomb` 与 `grenades` 分别处理 `undefined` 与空数组两种边界。

**章节来源**
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/protocol/src/radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

### 第二部分：RadarProjectionInput → projectRadarFrame

#### 输入对象 RadarProjectionInput

| 字段 | 必填 | 含义 |
| --- | --- | --- |
| `preferCanonicalPlayerNames` | 否 | 为 `true` 时，display name 候选优先走 `matchPlayerDisplayName(context, sourcePlayerId)` 而非 canonical 映射 |
| `runtime` | 是 | `ProgramSafeRuntimeView`，提供 `telemetry` 与 `cursor` |
| `identity` | 是 | `IdentityResolution`，提供 `state`、`capabilities` 与 `players` 映射 |
| `context` | 否 | `MatchContext`，含 `entrants`，参与 displayName 推导与 canonical 入队判断 |
| `nowMonotonicMs` | 是 | 单调时钟，用于 `getProgramSafeRuntimeFreshness`，不能早于 program source receive monotonic time |
| `continuityPolicy` | 是 | `RuntimeContinuityPolicy`，含 `staleAfterMs`、`objectiveClockLeaseMs` |

#### 各输入如何影响中间计算

```mermaid
flowchart TD
    Start(["projectRadarFrame"]) --> Fresh["getProgramSafeRuntimeFreshness(runtime, nowMonotonicMs, continuityPolicy)"]
    Fresh --> IdCheck["isProjectionIdentityCurrent(runtime, identity)"]
    IdCheck --> Canon{"canon 可用？"}
    Canon -->|"否"| NoCanon["canonicalPlayerFor → undefined"]
    Canon -->|"是"| HasCanon["identity.players.find(...)"]
    HasCanon --> Side{"fresh && coverage.map present?"}
    Side -->|"是"| TeamName["取 sides.ct/t.name"]
    Side -->|"否"| NoSide["不注入 team name"]
    TeamName --> DisplayName["livePlayerDisplayName(displayName, matchPlayerDisplayName / canonical, teams)"]
    NoSide --> DisplayName
    DisplayName --> Weapon["过滤 active/reload 候选 = 1 则取"]
    Weapon --> Sort["按 sourcePlayerId localeCompare 排序"]
    Sort --> GrenSort["按 sourceEntityId localeCompare 排序并复制 flames"]
    GrenSort --> End(["RadarFrame"])
```

**图示来源**
- [packages/radar/src/project-frame.ts:22-47](file://packages/radar/src/project-frame.ts#L22-L47)
- [packages/radar/src/project-frame.ts:49-123](file://packages/radar/src/project-frame.ts#L49-L123)
- [packages/radar/src/project-frame.ts:125-146](file://packages/radar/src/project-frame.ts#L125-L146)

逐项解释如下：

1. **preferCanonicalPlayerNames** 只改变 `displayName` 候选优先级与 `preferCanonical` 终参，不影响 `canonicalPlayerFor` 是否可用——后者由 `identityIsCurrent`、`capabilities.canonicalPlayerMapping` 与 `identity.state === 'mismatch'` 决定。
2. **runtime(ProgramSafeRuntimeView)** 传入 `getProgramSafeRuntimeFreshness` 与 `getProjectionIdentityState`，并提供 `telemetry.cursor` 作为帧 `cursor`。
3. **identity(IdentityResolution)** 决定 `isProjectionIdentityCurrent` 的源代/图 epoch 是否匹配。当不匹配时，`canonicalPlayerFor` 返回 `undefined`，导致 `canonicalPlayerId` 为空、`displayName` 不采用 canonical mapping、`sideName` 也无法可靠注入。
4. **context(MatchContext)** 非必需；缺失时 `entrant` 为 `undefined`，此时 displayName 只能依赖 player 自身的 display name。此外只有上下文存在才尝试匹配 entrants。
5. **nowMonotonicMs** 与 `continuityPolicy` 共同决定 freshness。若 `nowMonotonicMs` 非有限值，或由 `getProgramSourceFreshness` 的断言抛出 `RangeError`；若早于 `cursor.receivedMonotonicMs`，同样抛出异常。
6. **continuityPolicy(RuntimeContinuityPolicy)** 中 `staleAfterMs` 必须为非负有限数，`objectiveClockLeaseMs` 必须在 `1 .. MAX_OBJECTIVE_CLOCK_LEASE_MS` 之间，否则抛 `RangeError`。

#### 排序与归一化

- `players`：先展开为普通数组再按 `left.sourcePlayerId.localeCompare(right.sourcePlayerId)` 排序，然后逐个投影。
- `grenades`：同样展开后按 `left.sourceEntityId.localeCompare(right.sourceEntityId)` 排序；`flames` 在每个 grenade 内再按 `left.sourceFlameId.localeCompare(right.sourceFlameId)` 排序。

**章节来源**
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/core/src/runtime/freshness.ts:1-55](file://packages/core/src/runtime/freshness.ts#L1-L55)
- [packages/core/src/projection/identity.ts:1-45](file://packages/core/src/projection/identity.ts#L1-L45)

### 第三部分：坐标体系与 worldToNormalized 假设

#### MapGeometry

| 属性 | 类型 | 语义 |
| --- | --- | --- |
| `mapKey` | `string` | 提供方规范 map id，如 `de_mirage` |
| `calibrationRevision` | `string` | 审计可追踪的标定快照版本 |
| `originWorld` | `{ x, y }` | 雷达左上角对应的世界坐标 |
| `scaleWorldUnitsPerPixel` | `number` | Valve overview 标度：每参考像素对应的世界单位数 |
| `referenceSize` | `{ width, height }` | 标定参考栅格尺寸，不是渲染器/CSS 尺寸 |
| `layerRule` | `RadarLayerRule` | `single` 或 `z-threshold` |

#### MapGeometryProvider

`resolve(mapName)` 返回 `MapGeometry | null`。返回 `null` 表示地图未被此提供者支持，是正常失败分支，不属于异常。

#### RadarLayerRule 与 classifyRadarLayer

| kind | 语义 |
| --- | --- |
| `'single'` | 单层地图，始终返回 `'single'`，即使 Z 为 `null` |
| `'z-threshold'` | 以 `splitZ` 划高低层 |

`classifyRadarLayer(z, geometry)` 的行为：

- `kind === 'single'` 直接返回 `'single'`；
- 否则若 `!Number.isFinite(geometry.layerRule.splitZ)` 返回 `'unknown'`；
- 否则调用 `classifyMapLayer(z, { splitZ })`，并将返回值 `'default'` 归一化为 `'upper'`。

这是“单位圆方向归一化 y 取反假设”之外的重要语义假设：CS2 侧 `classifyMapLayer` 的高层标记为 `'default'`，Mizar 在 `classifviateRadarLayer` 处统一转为 `'upper'`。

#### projectWorldPosition 的坐标计算

1. 若 position 为 `null`，或 `x/y/z` 不有限，或 `hasUsableCalibration` 不通过，返回 `null`。
2. 调用 `worldToNormalized({ x, y }, { posX, posY, scale, referenceSize: width })` 获得 `normalized`。
3. 做横向等比校正：

   - 当 `referenceSize.height === referenceSize.width` 时，`y = normalized.y`。
   - 否则 `y = (normalized.y * width) / height`。

   注意：**宽度参与除法**，而高度只出现在分子中，因此这是一个固定比例缩放，并非双轴归一化。
4. `outOfBounds = x < 0 || x > 1 || y < 0 || y > 1` 使用半开区间外的判定。
5. `layer = classifyRadarLayer(position.z, geometry)`。

#### projectWorldDirection

当 forward 为 `null` 时返回 `null`；平面长度非有限或为零时返回 `null`；否则返回 `(forward.x / len, -forward.y / len)`，即 Y 轴**取反**。这保证了雷达图上 “上” 在 CSS/Y 下正的方向与实际前向一致。

#### projectWorldRadius

参数必须为有限非负数且 calibration 有效，否则返回 `null`；返回值等于 `worldRadius / (scaleWorldUnitsPerPixel * referenceSize.width)`。

#### NaN、null、负半径、非有限 splitZ、未通过 hasUsableCalibration 的失败路径

| 触发条件 | 函数 | 返回 |
| --- | --- | --- |
| position === `null` | `projectWorldPosition` | `null` |
| position.x/y 非有限 | `projectWorldPosition` | `null` |
| `hasUsableCalibration` 不通过 | `projectWorldPosition`、`projectWorldRadius` | `null` |
| `radius < 0` 或非有限 | `projectWorldRadius` | `null` |
| forward === `null` | `projectWorldDirection` | `null` |
| planarLength === 0 或非有限 | `projectWorldDirection` | `null` |
| `splitZ` 非有限 | `classifyRadarLayer` | `'unknown'` |
| `splitZ` 非有限 | `projectWorldPosition` 间接 | 经由 `classifyRadarLayer` 得 `'unknown'` |

`hasUsableCalibration` 要求 `originWorld.x/y`、`scaleWorldUnitsPerPixel`、`referenceSize.width/height` 均为有限正值。任一为 `NaN`、`Infinity` 或零都会使所有 `projectWorld*` 调用返回 `null`，进而导致公开帧中的 position/facing 全为空。

**章节来源**
- [packages/radar/src/map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

### 第四部分：defaultMapGeometryProvider 与 public-projection

#### SUPPORTED_RADAR_MAP_KEYS 与 RADAR_CALIBRATION_REVISION

- `SUPPORTED_RADAR_MAP_KEYS` 为 10 张地图常量数组，包加载时立即遍历 `getMap` 构建静态表，任一地图缺失标定会**立即抛错**：`Missing @cs2-toolkit/game-data calibration for ${mapKey}`。
- `RADAR_CALIBRATION_REVISION = 'cs2-overview/2026-09-16'` 是对外兼容修订号，随 `MapGeometry.calibrationRevision` 透出。
- 包级初始化 `resolveSnapshot({ mode: 'realtime', allowRealtimeFallback: true })`，若 snapshot 为 `null` 抛错 `Failed to resolve @cs2-toolkit/game-data snapshot for radar`。

#### defaultMapGeometryProvider.resolve

- 入参为 `null` 时直接返回 `null`。
- 经 `canonicalMapKey`：先用 `canonicalizeCs2MapName` 归一化，再检查是否在 `SUPPORTED_RADAR_MAP_KEYS` 中；不在则返回 `null`。
- `canonicalizeCs2MapName` 会 trim、转小写、压缩空白，再通过 `@cs2-toolkit/game-data` 的 `resolveMapId` 解析；解析失败则原样返回去空白字符串，空串返回 `null`。

行为验证见测试用例：`Mirage` 被规范化为 `de_mirage`，`de_cbble` 返回 `null`。

#### selectActiveRadarLayer

| 阶段 | 决策 |
| --- | --- |
| 1 | 若 `layerRule.kind === 'single'` 直接返回 `'single'` |
| 2 | 找到观察玩家 `focused`；若能投影且不越界且 layer 非 `'unknown'`，返回该层 |
| 3 | 统计存活玩家的 `upper` 与 `lower` 计数，`upper === lower` 返回 `'unknown'` |

注意：焦点玩家定位为 `find` 首个匹配项，若有重复 sourcePlayerId 只取第一个；投影失败或被剔除的玩家不参与计票。

#### projectPublicRadarFrame

返回类型为对象（未显式声明为联合类型），当满足前置守卫失败时返回 `null`：

1. `frame.telemetryFreshness !== 'fresh'` 或 `identityState === 'mismatch'` → 返回 `null`。
2. `defaultMapGeometryProvider.resolve(frame.mapName)` 返回 `null`（未知地图）→ 返回 `null`。

随后按以下规则构建输出：

- `mapName` 取自 `geometry.mapKey`，`calibrationRevision` 取自 `geometry.calibrationRevision`。
- `layers`：`single` 规则时恒为 `['single']`，否则为 `['upper', 'lower']`。
- `activeLayer`：`'unknown'` 归一化为 `null`。
- `players`：对每个玩家执行 `project` 投影；`outOfBounds` 或 `layer === 'unknown'` 时返回 `null`，剔除该位置。`facing` 仅在 `lifeState === 'alive'` 时由 `projectWorldDirection(player.forward)` 投影；存活但方向无效则回到上层 `null`，再由 `project` 剔除。
- `bomb`：原始为 `null` 时输出 `null`，否则仅携带 `position`。
- `utility`：`frame.grenades.map(...)`；`project(grenade.position)` 为 `null` 则丢弃整条记录。`flames` 内部使用 `flatMap`：单条火焰位置无效时返回空数组（丢弃该火焰）。

```mermaid
flowchart TD
    In(["projectPublicRadarFrame(RadarFrame)"]) --> CheckFresh{"freshness==='fresh'<br/>且 identityState !== 'mismatch'?"}
    CheckFresh -->|"否"| ReturnNull(["返回 null"])
    CheckFresh -->|"是"| Resolve["defaultMapGeometryProvider.resolve(mapName)"]
    Resolve --> ResolveOk{"geometry === null?"}
    ResolveOk -->|"是"| ReturnNull
    ResolveOk -->|"否"| ProjectAll["逐玩家/炸弹/手雷执行 project()"]
    ProjectAll --> Filter["剔除 outOfBounds 或 layer==='unknown'"]
    Filter --> ActiveLayer["selectActiveRadarLayer(frame, geometry)"]
    ActiveLayer --> Normalize{"activeLayer === 'unknown'?"}
    Normalize -->|"是"| OutNull(["activeLayer = null"])
    Normalize -->|"否"| OutLayer(["activeLayer = 实际层"])
    OutNull --> Result(["PublicRadarOutput"])
    OutLayer --> Result
```

**图示来源**
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

**章节来源**
- [packages/radar/src/default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [packages/radar/test/radar-game-data.test.ts:1-51](file://packages/radar/test/radar-game-data.test.ts#L1-L51)

## 依赖关系分析

`@mizar/radar` 仅依赖两个外部库：`@mizar/core` 与 `@cs2-toolkit/game-data`。内部耦合集中在三个维度：帧类型契约、运行时新鲜度与身份、世界坐标标定。

```mermaid
graph TB
    FRAME["frame.ts"] --> TELEM["@mizar/core telemetry 类型"]
    FRAME --> PROJ_TYPE["@mizar/core projection 类型"]
    PROJECT_FRAME["project-frame.ts"] --> IDENTITY["@mizar/core identity"]
    PROJECT_FRAME --> FRESHNESS["@mizar/core runtime freshness"]
    PROJECT_FRAME --> DISPLAY_NAME["@mizar/core projection/display-name"]
    MAP_GEOMETRY["map-geometry.ts"] --> GAME_DATA["@cs2-toolkit/game-data"]
    DEFAULT_PROVIDER["default-map-geometry-provider.ts"] --> GAME_DATA
    DEFAULT_PROVIDER --> MAP_NAME["core/map-name"]
    PUBLIC_PROJ["public-projection.ts"] --> MAP_GEOMETRY
    PUBLIC_PROJ --> DEFAULT_PROVIDER
    PROTOCOL["protocol/radar.ts"] --> FRAME
```

**图示来源**
- [packages/radar/src/frame.ts:1-5](file://packages/radar/src/frame.ts#L1-L5)
- [packages/radar/src/project-frame.ts:1-13](file://packages/radar/src/project-frame.ts#L1-L13)
- [packages/radar/src/map-geometry.ts:1-2](file://packages/radar/src/map-geometry.ts#L1-L2)
- [packages/radar/src/default-map-geometry-provider.ts:1-6](file://packages/radar/src/default-map-geometry-provider.ts#L1-L6)
- [packages/radar/src/public-projection.ts:1-7](file://packages/radar/src/public-projection.ts#L1-L7)
- [packages/protocol/src/radar.ts:1-8](file://packages/protocol/src/radar.ts#L1-L8)

## 性能注意事项

- **避免在热路径重复构造 Geometry**：`defaultMapGeometryProvider` 的 `MAP_GEOMETRIES` 是全局冻结对象，单次解析即可缓存；不要在每次 `projectPublicRadarFrame` 调用里重新解析。
- **sort 的复杂度**：`projectRadarFrame` 中对 players 与 grenades 各做一次 `Array.prototype.sort`，复杂度 `O(n log n)`，`n` 为玩家数量，通常小于 10，开销极低。
- **投影短路优先**：`projectWorldPosition` 在极早期对 null 与非有限数值做短路，减少不必要的 `worldToNormalized` 调用。
- **flames 平铺成本**：`projectPublicRadarFrame` 中对每条手雷做 `flatMap`，若火焰数量极大应考虑在消费端节流。
- **freshness 检查放在最早**：`projectPublicRadarFrame` 的第一个分支即为 `freshness` 与 `identityState` 检查，可在 `mapName` 解析前快速失败。
- **避免不必要的 `localeCompare` 多轮**：`flames` 已在 `projectRadarGrenade` 时排序一次，后续不再排序。

[本节为通用指导，无需特定文件引用]

## 故障排查指南

| 现象 | 可能原因 | 处置建议 |
| --- | --- | --- |
| 调 `projectRadarFrame` 抛 `RangeError: nowMonotonicMs must be a finite number` | `nowMonotonicMs` 非有限值 | 调用前加 `Number.isFinite(nowMonotonicMs)` 守卫；日志输出 `nowMonotonicMs` |
| 抛 `RangeError: staleAfterMs must be a finite non-negative number` | `continuityPolicy.staleAfterMs` 非法 | 校验策略，必要时用 `assertRuntimeContinuityPolicy` |
| 抛 `RangeError: objectiveClockLeaseMs must be a finite number between...` | `objectiveClockLeaseMs` 超出允许范围 | 调整到 1..MAX_OBJECTIVE_CLOCK_LEASE_MS |
| `projectPublicRadarFrame` 返回 `null` 且 `telemetryFreshness !== 'fresh'` | 遥测未到达或超时 | 排查上游数据链路；记录 `coverage.allPlayers/bomb/grenades` |
| 返回 `null` 且 `identityState === 'mismatch'` | 身份分辨率与当前 source 不同代 | 等待新 identity proof；不要在此刻信任 canonical branding |
| 返回 `null` 且 `mapName` 不为已知 | `canonicalizeCs2MapName` 解析失败或不在 `SUPPORTED_RADAR_MAP_KEYS` | 打印原始 `mapName`，确认是否为 10 张受支持地图之一 |
| `defaultMapGeometryProvider` 启动就抛 `Failed to resolve @cs2-toolkit/game-data snapshot for radar` | 初始化时 game-data snapshot 为 `null` | 检查 `mode: 'realtime'` 与 `allowRealtimeFallback` 是否正确启用 |
| 启动抛 `Missing @cs2-toolkit/game-data calibration for X` | 某张地图标定缺失 | 补齐 game-data 标定快照后再部署 |
| 玩家在屏幕上不可见 | 投影结果为 `null` | 检查 position 是否 null 或非有限；检查 `hasUsableCalibration` |
| 投影点可见但 `layer === 'unknown'` | `splitZ` 非有限或 z 无法落入 upper/lower | 确认 `layerRule.splitZ` 为有限数 |
| `facing` 为 `null` | forward 为 null 或平面长度为 0 | 仅对 `lifeState === 'alive'` 且 forward 有效时投影 |
| 手雷/火焰在输出中被丢弃 | `project(grenade.position)` 为 `null` 或单个火焰位置为 `null` | 检查手雷位置与火焰位置有效性 |

**章节来源**
- [packages/core/src/runtime/freshness.ts:1-55](file://packages/core/src/runtime/freshness.ts#L1-L55)
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [packages/radar/src/default-map-geometry-provider.ts:1-77](file://packages/radar/src/default-map-geometry-provider.ts#L1-L77)
- [packages/radar/src/map-geometry.ts:92-143](file://packages/radar/src/map-geometry.ts#L92-L143)

## 结论

`@mizar/radar` 的三块职责划分清晰：**帧构造**关注类型对齐与排序稳定性，**坐标体系**承担可审计的标定映射与图层语义归一化，**公开帧导出**则在 freshness 与 identity 双重守卫之后，产出无裁剪、字段精简、失败可判定的数据结构。关键设计特征包括：

- 以 `canonicalPlayerFor` + `isProjectionIdentityCurrent` 实现可失效的 canonical 映射，失败路径全部退化为 `null` 而非降级数据。
- 坐标体系使用 `hasUsableCalibration` 集中保护，任何标定异常都不会污染下游，只传播 `null`。
- 公开帧在 freshness 非 `fresh` 或身份不一致时直接返回 `null`，明确表达“当前画面不可信”。
- 测试覆盖了 10 张地图范围、标定版本号、地图归一化以及 `de_nuke` 的 upper/lower 判定与坐标居中预期，可作为集成基线。

[本节总结性内容，无需特定文件引用]