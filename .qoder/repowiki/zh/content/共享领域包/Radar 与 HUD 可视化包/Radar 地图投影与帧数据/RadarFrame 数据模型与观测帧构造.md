# RadarFrame 数据模型与观测帧构造

<cite>
**本文档引用的文件**
- [packages/radar/src/index.ts](file://packages/radar/src/index.ts)
- [packages/radar/src/frame.ts](file://packages/radar/src/frame.ts)
- [packages/radar/src/project-frame.ts](file://packages/radar/src/project-frame.ts)
- [packages/radar/src/public-projection.ts](file://packages/radar/src/public-projection.ts)
- [packages/radar/src/map-geometry.ts](file://packages/radar/src/map-geometry.ts)
- [packages/core/src/telemetry/index.ts](file://packages/core/src/telemetry/index.ts)
- [packages/core/src/telemetry/player.ts](file://packages/core/src/telemetry/player.ts)
- [packages/core/src/telemetry/bomb.ts](file://packages/core/src/telemetry/bomb.ts)
- [packages/core/src/telemetry/grenade.ts](file://packages/core/src/telemetry/grenade.ts)
- [packages/core/src/telemetry/observation.ts](file://packages/core/src/telemetry/observation.ts)
- [packages/core/src/projection/index.ts](file://packages/core/src/projection/index.ts)
- [packages/core/src/projection/player-life-state.ts](file://packages/core/src/projection/player-life-state.ts)
- [packages/core/src/identity/index.ts](file://packages/core/src/identity/index.ts)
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

`@mizar/radar` 包负责把底层游戏遥测数据投影为面向雷达图渲染的稳定观测帧。它对外暴露 `projectRadarFrame`、`RadarProjectionInput`，以及 `RadarFrame`、`RadarPlayer`、`RadarBomb`、`RadarGrenade` 等数据模型。这些数据模型把 `@mizar/core/telemetry` 中的可变源观测对象规范化为只读输出结构，同时整合身份解析结果、地图坐标几何与遥测新鲜度语义。

文档重点包含四个方面：

1. 逐字段说明 `RadarPlayer`、`RadarBomb`、`RadarGrenade`，并解释 `RadarFrame` 的上下文字段与遥测覆盖语义。
2. 逐项说明输入参数如何影响名称选择、玩家生命值状态、武器候选和投影新鲜度。
3. 明确 canonical player mapping 不满足条件时的回退行为，以及多武器候选的过滤规则。
4. 给出最小使用示例、消费方式与常见错误处理建议。

该实现由三个主要阶段组成：从遥测读取原始数据、按确定性键排序、按投影规则生成新的只读对象。所有公开接口返回的是全新对象集合，不会修改调用方传入的遥测数组。

## 项目结构

雷达模块位于 `packages/radar`，其公开导出集中在入口文件中；模型定义与投影逻辑分文件组织；地图投影逻辑独立于投影管线。

```mermaid
graph TB
    IndexFile["packages/radar/src/index.ts<br/>公开 API 与类型转发"] --> FrameFile["packages/radar/src/frame.ts<br/>RadarFrame 与玩家、炸弹、手榴弹模型"]
    IndexFile --> ProjectFile["packages/radar/src/project-frame.ts<br/>projectRadarFrame 构造管线"]
    IndexFile --> PublicProjectionFile["packages/radar/src/public-projection.ts<br/>公开投影层"]
    ProjectFile --> PlayerTelemetry["packages/core/src/telemetry/player.ts<br/>ObservedPlayer"]
    ProjectFile --> BombTelemetry["packages/core/src/telemetry/bomb.ts<br/>BombState"]
    ProjectFile --> GrenadeTelemetry["packages/core/src/telemetry/grenade.ts<br/>ObservedGrenade"]
    ProjectFile --> ObservationTelemetry["packages/core/src/telemetry/observation.ts<br/>TelemetryCoverageStatus"]
    ProjectFile --> ProjectionAPI["packages/core/src/projection/index.ts<br/>freshness、身份与名称工具"]
    ProjectFile --> LifeState["packages/core/src/projection/player-life-state.ts<br/>derivePlayerLifeState"]
    ProjectFile --> IdentityAPI["packages/core/src/identity/index.ts<br/>IdentityResolution 相关类型"]
    PublicProjectionFile --> MapGeometry["packages/radar/src/map-geometry.ts<br/>地图坐标与层级投影"]
```

**图表来源**
- [packages/radar/src/index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/core/src/telemetry/player.ts:1-57](file://packages/core/src/telemetry/player.ts#L1-L57)
- [packages/core/src/telemetry/bomb.ts:1-11](file://packages/core/src/telemetry/bomb.ts#L1-L11)
- [packages/core/src/telemetry/grenade.ts:1-17](file://packages/core/src/telemetry/grenade.ts#L1-L17)
- [packages/core/src/telemetry/observation.ts:1-40](file://packages/core/src/telemetry/observation.ts#L1-L40)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)
- [packages/core/src/projection/player-life-state.ts:1-6](file://packages/core/src/projection/player-life-state.ts#L1-L6)
- [packages/core/src/identity/index.ts:1-33](file://packages/core/src/identity/index.ts#L1-L33)
- [packages/radar/src/map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

**小节来源**
- [packages/radar/src/index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)

## 核心组件

`RadarFrame` 是本次构造管线的最终产物，它不保存原始遥测数据，而是汇总投影所需的全部可见信息，并把覆盖语义显式暴露给上层。

| 字段 | 类型 | 语义 |
|---|---|---|
| `cursor` | `ProjectionCursor` | 来自运行时游标，表示当前投影上下文位置。 |
| `telemetryFreshness` | `'awaiting' \| 'fresh' \| 'stale'` | 结合 `nowMonotonicMs` 与 `RuntimeContinuityPolicy` 得到的程序安全新鲜度。 |
| `identityState` | `IdentityState` | 描述投影身份是否完整、不一致或仍待匹配的状态。 |
| `mapName` | `string \| null` | 遥测中 `telemetry.map.name` 的空值安全读取结果。 |
| `observedPlayerSourceId` | `string \| null` | 观察者来源标识，优先使用 `telemetry.player.sourcePlayerId`。 |
| `coverage.allPlayers` | `TelemetryCoverageStatus` | 全部玩家列表的覆盖率。 |
| `coverage.bomb` | `TelemetryCoverageStatus` | 炸弹数据的覆盖率。 |
| `coverage.grenades` | `TelemetryCoverageStatus` | 投掷物列表的覆盖率。 |
| `players` | `readonly RadarPlayer[]` | 按来源玩家标识字典序排列后的投影玩家数组。 |
| `bomb` | `RadarBomb \| null` | 当存在 `telemetry.bomb` 时产出，否则为 `null`。 |
| `grenades` | `readonly RadarGrenade[]` | 按来源实体标识字典序排序后的投影投掷物数组。 |

`telemetryFreshness` 的三个取值具有递进式含义：

- `awaiting`：尚未建立足够时间基准，不能可靠判断数据是否过期。
- `fresh`：当前帧在连续性策略下被认为是有效的。
- `stale`：根据单调时间差超过容忍阈值后判定为过期的遥测数据。

`TelemetryCoverageStatus` 的实际取值是 `'present'`、`'absent'` 和 `'degraded'`。但 `RadarFrame.coverage` 的类型注解使用了更宽松的来源类型。由于 `coverage.*` 字段通过 `?? 'absent'` 提供默认值，缺失覆盖时会得到字符串常量 `'absent'`，因此消费者不应假设一定收到 `'degraded'`。

**小节来源**
- [packages/radar/src/frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [packages/core/src/telemetry/observation.ts:1-40](file://packages/core/src/telemetry/observation.ts#L1-L40)

## 架构总览

`projectRadarFrame` 是一个纯投影函数：它以只读的方式把多个输入合并成一个稳定排序、空值安全且不可变的观测帧。

```mermaid
flowchart TD
    StartNode["接收 RadarProjectionInput"] --> ReadTelemetry["从 runtime.telemetry 读取 allPlayers、grenades、bomb、map、player"]
    ReadTelemetry --> FreshnessNode["计算 getProgramSafeRuntimeFreshness"]
    FreshnessNode --> IdentityNode["计算 getProjectionIdentityState"]
    IdentityNode --> CoverageNode["计算 coverage 全玩家、炸弹、投掷物覆盖率"]
    CoverageNode --> SortPlayers["拷贝 players 并按 sourcePlayerId 字典序排序"]
    SortPlayers --> ProjectPlayers["逐玩家投影为 RadarPlayer"]
    ProjectPlayers --> SortGrenades["拷贝 grenades 并按 sourceEntityId 字典序排序"]
    SortGrenades --> ProjectGrenades["逐手榴弹投影为 RadarGrenade"]
    ProjectGrenades --> AssembleFrame["组装 RadarFrame"]
    AssembleFrame --> EndNode["返回只读投影帧"]
```

**图表来源**
- [packages/radar/src/project-frame.ts:108-146](file://packages/radar/src/project-frame.ts#L108-L146)

### 数据映射路径

| 目标字段 | 源对象 | 转换规则 |
|---|---|---|
| `RadarFrame.cursor` | `input.runtime.cursor` | 原样复用。 |
| `RadarFrame.telemetryFreshness` | 运行时新鲜度函数 | 由 `getProgramSafeRuntimeFreshness` 决定。 |
| `RadarFrame.identityState` | `input.runtime`、`input.identity` | 由 `getProjectionIdentityState` 推导。 |
| `RadarFrame.mapName` | `input.runtime.telemetry.telemetry.map.name` | 无值时取 `null`。 |
| `RadarFrame.observedPlayerSourceId` | `input.runtime.telemetry.telemetry.player.sourcePlayerId` | 无值时取 `null`。 |
| `RadarFrame.players` | `allPlayers` | 先拷贝，再排序，再逐个投影。 |
| `RadarFrame.bomb` | `allPlayers` 之外的 `bomb` 字段 | 不存在则返回 `null`。 |
| `RadarFrame.grenades` | `allPlayers` 之外的 `grenades` 字段 | 先拷贝，再排序，再逐个投影。 |

### 典型调用序列

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Project as "projectRadarFrame"
    participant Runtime as "ProgramSafeRuntimeView"
    participant Telemetry as "@mizar/core/telemetry"
    participant Projection as "@mizar/core/projection"

    Caller->>Project: "传入 identity、runtime、context、continuityPolicy、nowMonotonicMs、telemetry 数据"
    Project->>Runtime: "读取 cursor 与 telemetry"
    Project->>Projection: "getProgramSafeRuntimeFreshness(nowMonotonicMs, continuityPolicy)"
    Projection-->>Project: "awaiting | fresh | stale"
    Project->>Projection: "getProjectionIdentityState(identity)"
    Projection-->>Project: "IdentityState"
    Project->>Project: "拷贝并按 key 排序 players 与 grenades"
    Project->>Project: "projectRadarPlayer 与 projectRadarGrenade"
    Project-->>Caller: "RadarFrame"
```

**图表来源**
- [packages/radar/src/project-frame.ts:1-146](file://packages/radar/src/project-frame.ts#L1-L146)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)

## 详细组件分析

### RadarFrame 数据模型

`RadarFrame` 是整个管道的聚合根。它不再包含 `telemetry` 属性，也不再直接持有未排序或未归一化的原始数组。这样，消费方可以对 `players` 与 `grenades` 做自由遍历，而不会因为内部排序改变引用顺序或意外修改上游数据。

| 字段 | 用途 | 空值安全策略 |
|---|---|---|
| `telemetryFreshness` | 告诉上层是否可以信任当前帧参与实时投影。 | 始终有值，取值为 `awaiting`、`fresh` 或 `stale`。 |
| `identityState` | 描述玩家身份解析是否可用。 | 由身份投影函数返回确定值。 |
| `mapName` | 供地图几何提供者查找投影配置。 | 遥测缺失时返回 `null`。 |
| `observedPlayerSourceId` | 作为聚焦玩家标识。 | 遥测缺失时返回 `null`。 |
| `players` | 稳定的玩家投影数组。 | 始终为只读数组，即使为空。 |
| `bomb` | 可选炸弹信息。 | 遥测不含 `bomb` 时为 `null`。 |
| `grenades` | 稳定的投掷物投影数组。 | 始终为只读数组。 |

**小节来源**
- [packages/radar/src/frame.ts:35-59](file://packages/radar/src/frame.ts#L35-L59)
- [packages/radar/src/project-frame.ts:116-146](file://packages/radar/src/project-frame.ts#L116-L146)

### RadarPlayer 模型

`RadarPlayer` 代表雷达上单个玩家的静态与生命态投影。

| 字段 | 是否可选 | 实际类型 | 数据来源与语义 |
|---|---:|---|---|
| `sourcePlayerId` | 否 | `string` | 必填，来自 `ObservedPlayer.sourcePlayerId`。 |
| `canonicalPlayerId` | 否 | `string \| null` | 仅在身份能力允许且未标记为不匹配时从 `identity.players` 取得；否则为 `null`。 |
| `displayName` | 否 | `string \| null` | 由 `livePlayerDisplayName` 计算，可能为空。 |
| `side` | 否 | `SourceSide` | 取 `player.side`，不存在时使用 `'unknown'`。 |
| `observerSlot` | 否 | `number \| null` | 来自 `player.observerSlot`。 |
| `lifeState` | 否 | `'alive' \| 'dead' \| 'unknown'` | 由 `health` 计算。 |
| `position` | 否 | `ObservedVector3 \| null` | 来自 `player.position`。 |
| `forward` | 否 | `ObservedVector3 \| null` | 来自 `player.forward`。 |
| `health` | 否 | `number \| null` | 来自 `player.state.health`。 |
| `flashAmount` | 否 | `number \| null` | 来自 `player.state.flashed`。 |
| `activeWeapon` | 否 | 武器对象或 `null` | 仅当一个 active 或 reloading 候选时设置。 |

#### 玩家投影关键规则

1. **来源 ID 与显示名分离。** `sourcePlayerId` 永远保留源码来源，而 `canonicalPlayerId` 只在身份映射有效时才回填。
2. **方向与侧别来源于遥测。** `side` 若缺失则进入 `'unknown'`。
3. **生命值不是布尔值。** `health === undefined/null` 对应 `'unknown'`，大于零对应 `'alive'`，不大于零对应 `'dead'`。
4. **活动武器只能有一个。** 如果 `active` 与 `reloading` 的玩家武器多于一个，则 `activeWeapon` 置为 `null`；如果恰好只有一个，则取其 `name`、`ammoClip`、`state`。
5. **显示名组合优先级由 `preferCanonicalPlayerNames` 驱动。** 优先名称来自匹配上下文，其次来自 canonical display name，最后回退到 entrant 与侧别组合名称。
6. **团队名称需要新鲜遥测。** 只有在 `telemetryFreshness` 为 `fresh` 且地图覆盖为 `present` 时，才尝试用 `telemetry.telemetry.map.sides.ct/t` 的团队名称填充玩家显示名。

```mermaid
flowchart TD
    InputPlayer["ObservedPlayer"] --> CheckCanonical["canonicalPlayerFor"]
    CheckCanonical --> CanonicalFound{"身份映射可用？"}
    CanonicalFound -->|是| UseCanonical["从 identity.players 取 canonical 玩家"]
    CanonicalFound -->|否| NoCanonical["canonical = undefined"]
    UseCanonical --> ComputeName["livePlayerDisplayName"]
    NoCanonical --> ComputeName
    ComputeName --> FilterWeapons["筛选 active 或 reloading 武器"]
    FilterWeapons --> WeaponCount{"候选数量？"}
    WeaponCount -->|"等于 1"| SetActiveWeapon["设置 activeWeapon"]
    WeaponCount -->|"不等于 1"| NullWeapon["activeWeapon = null"]
    SetActiveWeapon --> BuildResult["构建 RadarPlayer"]
    NullWeapon --> BuildResult
```

**图表来源**
- [packages/radar/src/project-frame.ts:32-89](file://packages/radar/src/project-frame.ts#L32-L89)

**小节来源**
- [packages/radar/src/frame.ts:12-33](file://packages/radar/src/frame.ts#L12-L33)
- [packages/radar/src/project-frame.ts:32-89](file://packages/radar/src/project-frame.ts#L32-L89)
- [packages/core/src/telemetry/player.ts:1-57](file://packages/core/src/telemetry/player.ts#L1-L57)
- [packages/core/src/projection/player-life-state.ts:1-6](file://packages/core/src/projection/player-life-state.ts#L1-L6)

### RadarBomb 模型

`RadarBomb` 只记录炸弹状态、世界位置和携带来源。它的空值语义比 `ObservedBomb` 更严格：

| 字段 | 类型 | 说明 |
|---|---|---|
| `state` | `BombState \| null` | 对应 `ObservedBomb.state`，可为任何合法炸弹状态或 `null`。 |
| `position` | `ObservedVector3 \| null` | 对应 `ObservedBomb.position`，可为 `null`。 |
| `sourcePlayerId` | `string \| null` | 对应 `ObservedBomb.sourcePlayerId`，可为 `null`。 |

需要注意的是，`ObservedBomb.countdownSeconds` 没有投影进 `RadarBomb`。当前实现只映射 `state`、`position` 与 `sourcePlayerId`，这是精简输出契约的一部分，上层若要倒计时数据应使用 `@mizar/core` 中的其他节目投影接口。

**小节来源**
- [packages/radar/src/frame.ts:35-41](file://packages/radar/src/frame.ts#L35-L41)
- [packages/core/src/telemetry/bomb.ts:1-11](file://packages/core/src/telemetry/bomb.ts#L1-L11)
- [packages/radar/src/project-frame.ts:125-133](file://packages/radar/src/project-frame.ts#L125-L133)

### RadarGrenade 模型

`RadarGrenade` 是标准化后的投掷物投影，每个字段都进行空值安全处理，且火焰子数组经过稳定排序。

| 字段 | 是否必填 | 实际类型 | 数据来源 |
|---|---:|---|---|
| `sourceEntityId` | 否 | `string` | 来自 `ObservedGrenade.sourceEntityId`，没有默认回退。 |
| `kind` | 否 | `string \| null` | 来自 `grenade.kind`。 |
| `ownerSourceId` | 否 | `string \| null` | 来自 `grenade.ownerSourceId`。 |
| `position` | 否 | `ObservedVector3 \| null` | 来自 `grenade.position`。 |
| `velocity` | 否 | `ObservedVector3 \| null` | 来自 `grenade.velocity`。 |
| `lifetimeSeconds` | 否 | `number \| null` | 来自 `grenade.lifetimeSeconds`。 |
| `effectTimeSeconds` | 否 | `number \| null` | 来自 `grenade.effectTimeSeconds`。 |
| `flames` | 否 | `readonly ObservedGrenadeFlame[]` | 拷贝后按 `sourceFlameId` 字典序排序。 |

`flames` 的归一化方式是本项目保证渲染确定性的重要细节。即使原始遥测中火焰顺序不确定，投影结果也会固定为 `sourceFlameId.localeCompare` 顺序，从而避免同一份数据多次构造产生不同数组引用或随机渲染差异。

**小节来源**
- [packages/radar/src/frame.ts:43-53](file://packages/radar/src/frame.ts#L43-L53)
- [packages/radar/src/project-frame.ts:91-105](file://packages/radar/src/project-frame.ts#L91-L105)
- [packages/core/src/telemetry/grenade.ts:1-17](file://packages/core/src/telemetry/grenade.ts#L1-L17)

### 输入参数与投影控制

`RadarProjectionInput` 定义了投影所需的最小上下文集合。

| 输入 | 是否可选 | 作用 |
|---|---:|---|
| `preferCanonicalPlayerNames` | 是 | 决定是否使用匹配上下文中的玩家名字作为主展示名。 |
| `runtime` | 否 | 提供 `ProgramSafeRuntimeView`，包括游标、遥测数据和运行时上下文。 |
| `identity` | 否 | 提供 `IdentityResolution`，用于身份解析、能力和一致性检查。 |
| `context` | 是 | 可选的 `MatchContext`，用于获取参赛队伍与 entrant 信息。 |
| `nowMonotonicMs` | 否 | 单调时间戳，决定遥测是否已过期。 |
| `continuityPolicy` | 否 | 定义 freshness 判定中可接受的延迟边界。 |

各参数的具体影响如下：

| 输入参数 | 影响的方法 | 行为说明 |
|---|---|---|
| `preferCanonicalPlayerNames` | `projectRadarPlayer` | 为真时主候选名称使用 `matchPlayerDisplayName(context, sourcePlayerId)`。 |
| `runtime` | `isProjectionIdentityCurrent`、`getProgramSafeRuntimeFreshness`、`getProjectionIdentityState` | 提供身份、遥测与游标视图。 |
| `identity` | `canonicalPlayerFor`、`isProjectionIdentityCurrent` | 决定 canonical mapping 是否可用、身份是否不一致。 |
| `context` | `projectRadarPlayer` | 获取 entrants，以填充 entrant 名称。 |
| `nowMonotonicMs` | `getProgramSafeRuntimeFreshness` | 与连续性策略共同判定 `awaiting`、`fresh`、`stale`。 |
| `continuityPolicy` | `getProgramSafeRuntimeFreshness` | 决定延迟宽容度，从而影响 fresh 区间。 |

`canonicalPlayerFor` 会先检查投影身份是否最新。只要 `identity` 不再被视作当前身份，或者缺少 `canonicalPlayerMapping` 能力，或者身份状态已经是 `'mismatch'`，就不再查找 canonical 玩家。

### 名称与生命值推导流程

显示名不是简单拼接字符串，而是委托给 `livePlayerDisplayName`。它把以下候选项交给通用显示名算法：

1. 实时显示名：只有新鲜遥测且 `allPlayers` 覆盖存在时才传入。
2. canonical 显示名：由 `matchPlayerDisplayName` 或 `identity.players` 提供。
3. entrant 名称与侧别名称：仅在已有 entrant 且覆盖可用时加入候选。
4. 偏好标志决定是否强制采用 match-based 名称。

`derivePlayerLifeState` 非常简洁，但它对 UI 正确性很关键：未知血量必须渲染为 `unknown`，而不是误把 `0` 以外的健康值当作存活。

```mermaid
flowchart TD
    FreshCheck["检查 nowMonotonicMs 与连续性策略"] --> LiveName["传入实时 displayName"]
    FreshCheck --> MatchName["matchPlayerDisplayName"]
    LiveName --> DisplayName["livePlayerDisplayName"]
    MatchName --> DisplayName
    DisplayName --> EntrantFallback["entrant 名称与侧别名称"]
    EntrantFallback --> ResultName["最终 displayName"]
    HealthValue["玩家 health"] --> DeriveState["derivePlayerLifeState"]
    DeriveState --> ResultState["alive / dead / unknown"]
```

**图表来源**
- [packages/radar/src/project-frame.ts:32-89](file://packages/radar/src/project-frame.ts#L32-L89)
- [packages/core/src/projection/player-life-state.ts:1-6](file://packages/core/src/projection/player-life-state.ts#L1-L6)

**小节来源**
- [packages/radar/src/project-frame.ts:15-30](file://packages/radar/src/project-frame.ts#L15-L30)
- [packages/radar/src/project-frame.ts:32-89](file://packages/radar/src/project-frame.ts#L32-L89)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)

### 完整字段映射示例说明

下面给出从 `@mizar/core/telemetry` 到 `Radar*` 对象的完整映射说明。为避免泄露实现细节，这里以映射表形式呈现，调用处请参照上述实现文件。

| 遥测字段 | 中间模型 | 投影字段 | 默认或回退值 |
|---|---|---|---|
| `telemetry.allPlayers[i].sourcePlayerId` | `ObservedPlayer` | `RadarPlayer.sourcePlayerId` | 必填，无反向默认值。 |
| `identity.players` | `IdentityResolution.players` | `RadarPlayer.canonicalPlayerId` | 不符合条件时为 `null`。 |
| `identity.capabilities.canonicalPlayerMapping` | `IdentityCapabilities` | `canonicalPlayerId` 可用性 | 缺失时跳过 canonical。 |
| `identity.state` | `IdentityState` | `canonicalPlayerId` 可用性 | `'mismatch'` 时也跳过 canonical。 |
| `context.entrants.a/b.entryId` | `MatchContext` | `displayName` | 找不到 entrant 时为空。 |
| `telemetry.telemetry.map.sides.ct/t.name` | `ObservedMap` | `displayName` | 非 fresh 或非 present 时忽略。 |
| `telemetry.telemetry.allPlayers[i].side` | `ObservedPlayer` | `RadarPlayer.side` | `'unknown'`。 |
| `telemetry.telemetry.allPlayers[i].observerSlot` | `ObservedPlayer` | `RadarPlayer.observerSlot` | `null`。 |
| `telemetry.telemetry.allPlayers[i].state.health` | `ObservedPlayerState` | `RadarPlayer.health`、`lifeState` | `null` 时生命态为 `unknown`。 |
| `telemetry.telemetry.allPlayers[i].state.flashed` | `ObservedPlayerState` | `RadarPlayer.flashAmount` | `null`。 |
| `telemetry.telemetry.allPlayers[i].weapons[j]` | `ObservedWeapon` | `RadarPlayer.activeWeapon` | 仅 1 个候选时写入。 |
| `telemetry.telemetry.bomb.state` | `ObservedBomb` | `RadarBomb.state` | `null`。 |
| `telemetry.telemetry.bomb.position` | `ObservedBomb` | `RadarBomb.position` | `null`。 |
| `telemetry.telemetry.bomb.sourcePlayerId` | `ObservedBomb` | `RadarBomb.sourcePlayerId` | `null`。 |
| `telemetry.telemetry.grenades[k].sourceEntityId` | `ObservedGrenade` | `RadarGrenade.sourceEntityId` | 必填。 |
| `telemetry.telemetry.grenades[k].flames` | `ObservedGrenadeFlame[]` | `RadarGrenade.flames` | 始终为数组。 |
| `telemetry.coverage.allPlayers` | `TelemetryCoverage` | `RadarFrame.coverage.allPlayers` | 缺失时返回 `'absent'`。 |

**小节来源**
- [packages/radar/src/project-frame.ts:32-105](file://packages/radar/src/project-frame.ts#L32-L105)
- [packages/radar/src/project-frame.ts:116-143](file://packages/radar/src/project-frame.ts#L116-L143)
- [packages/core/src/telemetry/observation.ts:1-40](file://packages/core/src/telemetry/observation.ts#L1-L40)
- [packages/core/src/telemetry/player.ts:28-57](file://packages/core/src/telemetry/player.ts#L28-L57)
- [packages/core/src/telemetry/bomb.ts:1-11](file://packages/core/src/telemetry/bomb.ts#L1-L11)
- [packages/core/src/telemetry/grenade.ts:1-17](file://packages/core/src/telemetry/grenade.ts#L1-L17)

### 输入参数详解：命名、身份与新鲜度

#### preferCanonicalPlayerNames

该开关影响玩家显示名的主候选。当为 `true` 时，`matchPlayerDisplayName(input.context, player.sourcePlayerId)` 成为主要展示名来源，之后才考虑 canonical 名称、entrant 名称与侧别名称。当为 `false` 或 `undefined` 时，`identity.players` 中的 `displayName` 会优先参与名称决议。

需要注意，此参数并不单独决定 `canonicalPlayerId` 是否为 `null`。`canonicalPlayerId` 的控制权主要在 `canonicalPlayerFor` 中：即使 `preferCanonicalPlayerNames=true`，如果身份不新鲜或缺少 `canonicalPlayerMapping`，canonical 玩家仍然无法找到。

#### runtime

`ProgramSafeRuntimeView` 暴露 `cursor` 与 `telemetry`。它使 `projectRadarFrame` 无需直接耦合 `Runtime` 的具体实现，只依赖稳定视图接口。此外，新鲜度与身份一致性也从该视图中推导。

#### identity

`IdentityResolution` 提供三类关键信息：

| 身份信息 | 使用位置 | 影响 |
|---|---|---|
| `identity.isCurrent` | `identityIsCurrent` | 控制是否能访问 canonical 玩家。 |
| `identity.capabilities.canonicalPlayerMapping` | `canonicalPlayerFor` | 关闭时一律不填写 `canonicalPlayerId`。 |
| `identity.state` | `canonicalPlayerFor` | `'mismatch'` 一律视为不匹配。 |
| `identity.players` | `canonicalPlayerFor` | 按 `sourcePlayerId` 查找 canonical。 |
| `identityState` | `getProjectionIdentityState` | 成为 `RadarFrame.identityState`。 |

#### context

`MatchContext` 提供 `entrants.a` 与 `entrants.b`。投影时先根据 canonical 玩家的 `entryId` 匹配队伍成员，再传入 `entrant.name`。如果 `canonicalPlayerFor` 返回 `undefined`，则整个 entrant 查找都会短路。

#### nowMonotonicMs

单调时间戳不参与名称解析，但直接决定 `getProgramSafeRuntimeFreshness` 的结果。该返回值同时出现在两处：

1. `RadarFrame.telemetryFreshness`。
2. `livePlayerDisplayName` 的实时名称传入条件。

因此，过期的单调时间会使实时显示名被丢弃，并且 `coverage.allPlayers == 'present'` 的条件也可能因 fresh 校验变化而影响 team side name。

#### continuityPolicy

连续策略定义了允许的延迟范围。当遥测到达延迟较小时，结果为 `fresh`；超出宽容阈值后结果为 `stale`；尚未形成足够历史基准时为 `awaiting`。

**小节来源**
- [packages/radar/src/project-frame.ts:15-30](file://packages/radar/src/project-frame.ts#L15-L30)
- [packages/radar/src/project-frame.ts:32-89](file://packages/radar/src/project-frame.ts#L32-L89)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)

### 排序与稳定性语义

排序发生在两个地方：

1. `players` 按 `left.sourcePlayerId.localeCompare(right.sourcePlayerId)` 排序。
2. `grenades` 按 `left.sourceEntityId.localeCompare(right.sourceEntityId)` 排序。

这两个比较都是基于字符串字典序的比较器。它适合来源标识符为稳定字符串的情况，但要注意：

- 如果来源 ID 中存在数字前导差异，例如 `'P10'` 与 `'P2'`，字典序会把 `'P10'` 排在 `'P2'` 之前，这与数值大小无关。
- 默认排序不区分大小写，因此 ID 的编码风格应尽量保持一致。
- `flames` 在每次投影时都会被复制到新数组并按 `sourceFlameId` 排序，以保证火焰顺序稳定。
- `sort` 与 `map` 的组合发生在 `[]` 拷贝之后，所以不会产生原地修改上游遥测的副作用。
- 玩家与手榴弹各自维护独立的排序键，二者之间没有关系。

```mermaid
flowchart TD
    RawPlayers["telemetry.telemetry.allPlayers"] --> CopyPlayers["浅拷贝 players"]
    CopyPlayers --> SortPlayers["按 sourcePlayerId localeCompare"]
    SortPlayers --> MapPlayers["projectRadarPlayer"]
    RawGrenades["telemetry.telemetry.grenades"] --> CopyGrenades["浅拷贝 grenades"]
    CopyGrenades --> SortGrenades["按 sourceEntityId localeCompare"]
    SortGrenades --> MapGrenades["projectRadarGrenade 并排序 flames"]
    MapPlayers --> Result["stable players 数组"]
    MapGrenades --> Result
```

**图表来源**
- [packages/radar/src/project-frame.ts:120-143](file://packages/radar/src/project-frame.ts#L120-L143)

**小节来源**
- [packages/radar/src/project-frame.ts:120-143](file://packages/radar/src/project-frame.ts#L120-L143)

### 公开投影层的关系

`projectPublicRadarFrame` 是对 `RadarFrame` 的第二级投影，它只做“是否可安全投影”的守卫工作，不做额外猜测。

| 条件 | 结果 |
|---|---|
| `frame.telemetryFreshness !== 'fresh'` | 返回 `null`。 |
| `frame.identityState === 'mismatch'` | 返回 `null`。 |
| 地图几何解析失败 | 返回 `null`。 |
| 玩家位置越界或层级为 `unknown` | 该位置的二维点为 `null`。 |
| 火焰投影失败 | 丢弃该火焰，不影响同一条投掷物的其余火焰。 |

`selectActiveRadarLayer` 会根据观察玩家是否在场及其所在层级，统计 alive 玩家的上层与下层数量来选出活跃层。它属于渲染友好层，不参与 `RadarFrame` 构造。

**小节来源**
- [packages/radar/src/public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [packages/radar/src/map-geometry.ts:1-143](file://packages/radar/src/map-geometry.ts#L1-L143)

## 依赖关系分析

`projectRadarFrame` 的依赖集中在四个外部领域：基础遥测类型、身份投影、生命周期状态和运行时新鲜度。

```mermaid
graph LR
    TelemetryTypes["@mizar/core/telemetry"] --> RadarFrame["RadarFrame 类型"]
    TelemetryTypes --> RadarProject["projectRadarFrame"]
    ProjectionAPI["@mizar/core/projection"] --> RadarProject
    IdentityTypes["@mizar/core/identity"] --> RadarProject
    LifeState["derivePlayerLifeState"] --> RadarProject
    MapGeometry["map-geometry.ts"] --> PublicProjection["public-projection.ts"]
    RadarModel["frame.ts"] --> RadarIndex["index.ts"]
    RadarProject --> RadarIndex
    RadarModel --> RadarIndex
```

**图表来源**
- [packages/radar/src/index.ts:1-27](file://packages/radar/src/index.ts#L1-L27)
- [packages/radar/src/project-frame.ts:1-30](file://packages/radar/src/project-frame.ts#L1-L30)
- [packages/core/src/telemetry/index.ts:1-27](file://packages/core/src/telemetry/index.ts#L1-L27)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)

### 直接依赖

- 遥测层提供 `ObservedPlayer`、`ObservedGrenade`、`ObservedGrenadeFlame`、`BombState`、`TelemetryCoverageStatus`、`SourceSide`。
- 身份层提供 `IdentityResolution`、`IdentityState` 以及 `IdentityCapabilities` 的能力字段。
- 投影层提供 `ProgramSafeRuntimeView`、`ProgramSafeRuntimeFreshness`、`getProgramSafeRuntimeFreshness`、`isProjectionIdentityCurrent`、`getProjectionIdentityState`、`derivePlayerLifeState`、`livePlayerDisplayName`、`matchPlayerDisplayName`。
- 地图层提供坐标投影与层级分类。

### 潜在循环问题

当前代码未出现循环导入：雷达包只向外暴露类型和部分投影函数，不反向依赖 `@mistar/core/projection` 的实现细节，仅依赖类型和纯函数。

**小节来源**
- [packages/radar/src/project-frame.ts:1-30](file://packages/radar/src/project-frame.ts#L1-L30)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)
- [packages/core/src/identity/index.ts:1-33](file://packages/core/src/identity/index.ts#L1-L33)

## 性能注意事项

### 排序开销

`projectRadarFrame` 对 `players` 和 `grenades` 分别执行一次拷贝加排序再加 map。对于比赛内常见的几十名玩家和几十条投掷物，排序成本通常不高；但在高频刷新场景下仍需注意：

- 不要对同一个 `telemetry` 反复构造 `RadarFrame`，除非确实有新帧。
- 如果上游 already sorted 或稳定，可以考虑在缓存层保留排序结果。
- `localeCompare` 是 Unicode 比较，应避免在超大列表中频繁创建新排序键，当前实现使用字段直读，开销相对可控。

### flames 复制代价

每颗手榴弹都会执行 `[...(grenade.flames ?? [])].sort(...)`。这意味着：

- 即使 `flames` 为空，也会创建一个空数组拷贝。
- 即使已有稳定顺序，也会重新排序。
- 对于大量烟雾弹或燃烧弹场景，这个拷贝会成为分配热点。
- 若上层只需要投影坐标，可在 `projectPublicRadarFrame` 或更早链路决定是否跳过副本。

### 名称与 entral 查找成本

`projectRadarPlayer` 对每个玩家执行一次 `identity.players.find` 和一次 entrant 查找。这两次线性扫描可以被预建索引替换，但会增加内存与构造复杂度。当前设计优先考虑清晰性与小规模可读性。

### 防御性拷贝

`[...players]` 与 `[...grenades]` 保证了函数不会修改遥测数组。这种设计的代价是每个调用都会新建数组，但换来了可预测的引用语义和线程外使用的安全假设。

**小节来源**
- [packages/radar/src/project-frame.ts:120-143](file://packages/radar/src/project-frame.ts#L120-L143)
- [packages/radar/src/project-frame.ts:91-105](file://packages/radar/src/project-frame.ts#L91-L105)

## 故障排查指南

### telemetry 处于 stale 状态

**表现**：`RadarFrame.telemetryFreshness` 为 `stale`，公开投影直接返回 `null`。

**可能原因**

- `nowMonotonicMs` 远大于遥测接收时间。
- `continuityPolicy` 的宽容时间太短。
- 遥测长时间没有更新。
- 观察者切换后仍未获得新遥测。

**建议处理方式**

1. 确保每隔固定间隔调用 `projectRadarFrame`。
2. 在 UI 层使用 `awaiting` 显示加载态、`stale` 显示过期提示。
3. 不要让 `nowMonotonicMs` 在测试中使用 `Date.now()` 以外的不稳定时钟，除非有意模拟过期。
4. 检查遥测网络或 GSI 管道是否正确投递 `receive` 与 `providerTimestampSeconds`。

**相关文件位置参考**
- [packages/radar/src/project-frame.ts:112-118](file://packages/radar/src/project-frame.ts#L112-L118)
- [packages/radar/src/public-projection.ts:48-49](file://packages/radar/src/public-projection.ts#L48-L49)

### 地图未知

**表现**：地图名来自遥测，但地图几何提供者返回 `null`，公开投影返回 `null`。

**可能原因**

- 遥测 `map.name` 为空。
- 游戏内地图名拼写与已知键不匹配。
- 自定义地图尚未加入支持映射。
- `defaultMapGeometryProvider.resolve` 不支持该地图。

**建议处理方式**

1. 在渲染层检测公开投影是否为 `null`。
2. 对 `RadarFrame.mapName` 做日志记录。
3. 对不支持地图显示占位界面，而不是一旦 `null` 就静默隐藏所有内容。
4. 确认地图名称是否需要经 `canonicalizeCs2MapName` 之类的归一化后再查表。

**相关文件位置参考**
- [packages/radar/src/public-projection.ts:51-52](file://packages/radar/src/public-projection.ts#L51-L52)
- [packages/radar/src/default-map-geometry-provider.ts](file://packages/radar/src/default-map-geometry-provider.ts)

### 身份不一致

**表现**：`RadarFrame.identityState === 'mismatch'`，`canonicalPlayerId` 为 `null`。

**触发条件是**

- `isProjectionIdentityCurrent(runtime, identity)` 为假；或
- `identity.capabilities.canonicalPlayerMapping === false`；或
- `identity.state === 'mismatch'`。

在这三种情况下，`canonicalPlayerFor` 返回 `undefined`，导致：

- `RadarPlayer.canonicalPlayerId` 为 `null`。
- entrant 查找短路，`entrant.name` 不会被使用。
- 显示名将回退到 `matchPlayerDisplayName`、entrant 名称、侧别名称。

**建议处理方式**

1. 在 UI 层展示“身份未对齐”提示，不要展示错误或误导性的 canonical ID。
2. 等待 `identity` 更新后再重试公开投影。
3. 在回放场景中，确保身份重建发生在首次可解析之后。
4. 记录 `identity.capabilities.canonicalPlayerMapping` 与 `identity.state`，便于定位服务是否上报了完整身份映射。

**相关文件位置参考**
- [packages/radar/src/project-frame.ts:19-30](file://packages/radar/src/project-frame.ts#L19-L30)
- [packages/radar/src/project-frame.ts:33-39](file://packages/radar/src/project-frame.ts#L33-L39)
- [packages/core/src/projection/index.ts:1-82](file://packages/core/src/projection/index.ts#L1-L82)

### 只显示队名不显示玩家名

**可能原因**

- `telemetryFreshness` 不为 `fresh`，`coverage.allPlayers` 虽然为 `present`，但实时名称也不会传入。
- `context` 为 `undefined`，entrant 名称无法获取。
- `preferenceCanonicalPlayerNames=false`，但 canonical display name 也为空。

**建议处理方式**

1. 同时打印 `telemetryFreshness`、`coverage.allPlayers`、`identity.capabilities.canonicalPlayerMapping`。
2. 检查遥测的 `telemetry.telemetry.allPlayers[i].displayName` 是否为空。
3. 确认 `MatchContext` 是否在队伍锁定后才传入。

**相关文件位置参考**
- [packages/radar/src/project-frame.ts:40-71](file://packages/radar/src/project-frame.ts#L40-L71)

### 活动武器不显示

**可能原因**

- 所有 `ObservedWeapon.state` 都不是 `active` 或 `reloading`。
- 候选数不等于 1。如果同时存在 `active` 与 `reloading` 两种候选，实现会返回 `null`。
- `weapon.name`、`ammoClip`、`weapon.state` 本身为空，这些空值会投影为 `null`。

**建议处理方式**

1. 检查遥测武器的 `state` 是否为 `holstered`。
2. 检查是否出现多个候选。
3. 在 UI 层对 `activeWeapon.name === null` 做降级展示。

**相关文件位置参考**
- [packages/radar/src/project-frame.ts:68-77](file://packages/radar/src/project-frame.ts#L68-L77)

### 手榴弹火焰顺序抖动

**原因与现状**：项目已在 `projectRadarGrenade` 中对 `flames` 进行 `sourceFlameId` 排序。如果仍有视觉抖动，应检查：

- 是否在渲染时又打乱已排序的 `flames`。
- 是否在公开投影中把 `flames` 扁平展开后丢失了相同 `sourceFlameId` 的顺序。
- 下游是否在 `key` 中使用数组位置而非 `sourceFlameId`。

**相关文件位置参考**
- [packages/radar/src/project-frame.ts:96-101](file://packages/radar/src/project-frame.ts#L96-L101)
- [packages/radar/src/public-projection.ts:67-71](file://packages/radar/src/public-projection.ts#L67-L71)

## 结论

`projectRadarFrame` 的核心价值是把不稳定、可选、嵌套较深的遥测数据收敛为一个稳定、只读、字段完整的雷达观测帧。它的设计原则可以概括为：

1. 原始遥测不被修改。
2. 输入数组会被拷贝并按稳定键排序。
3. 所有遥测缺省字段都通过 `?? null` 转成明确的空值。
4. canonical 映射、团队名称、活动武器、display name 均由可组合的规则推导。
5. `telemetryFreshness` 与 `identityState` 共同控制公开投影是否可显示。
6. 地图未知或身份不一致时，公开投影安全地返回 `null`，而非抛出错误。

对于使用者而言，最重要的实践是：

- 始终传入单调、一致增长的 `nowMonotonicMs`。
- 在 `identity` 完成解析后再启用 `preferCanonicalPlayerNames=true`。
- 根据 `telemetryFreshness` 与 `identityState` 决定是否展示实时雷达图。
- 对 `canonicalPlayerId=null`、`displayName=null` 和 `activeWeapon=null` 提供合理的降级 UI。
- 在高刷新率场景中避免重复构造同一帧，并注意 `flames` 的副本代价。