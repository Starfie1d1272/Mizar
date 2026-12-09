# CS2 物品目录与资产解析

<cite>
**本文档引用的文件**   
- [packages/cs2-assets/src/types.ts](file://packages/cs2-assets/src/types.ts)
- [packages/cs2-assets/src/catalog.ts](file://packages/cs2-assets/src/catalog.ts)
- [packages/cs2-assets/src/manifest.ts](file://packages/cs2-assets/src/manifest.ts)
- [packages/cs2-assets/src/resolve.ts](file://packages/cs2-assets/src/resolve.ts)
- [packages/cs2-assets/src/broadcast-assets.ts](file://packages/cs2-assets/src/broadcast-assets.ts)
- [packages/cs2-assets/src/index.ts](file://packages/cs2-assets/src/index.ts)
- [packages/cs2-assets/package.json](file://packages/cs2-assets/package.json)
- [packages/cs2-assets/generated/manifest.json](file://packages/cs2-assets/generated/manifest.json)
- [packages/cs2-assets/catalog/items.json](file://packages/cs2-assets/catalog/items.json)
- [scripts/cs2-assets/common.mjs](file://scripts/cs2-assets/common.mjs)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心类型与版本常量](#核心类型与版本常量)
4. [资产目录构建逻辑](#资产目录构建逻辑)
5. [资产清单与输出路径语义](#资产清单与输出路径语义)
6. [CS2 资产解析接口](#cs2-资产解析接口)
7. [广播资产映射](#广播资产映射)
8. [依赖关系分析](#依赖关系分析)
9. [性能与缓存代价](#性能与缓存代价)
10. [常见问题与故障排查](#常见问题与故障排查)
11. [结论](#结论)
12. [附录：典型调用流程](#附录典型调用流程)

## 介绍

`@mizar/cs2-assets` 是 Mizar 工程中负责把 Counter-Strike 2 静态资产转化为可消费对象的包。它承担三类职责：

1. 定义 CS2 物品的结构化元数据，包括物品分类、子弹表现形式、着色模式、证据来源、资产 id 和数据来源。
2. 在启动时把 `catalog/items.json` 中的只读目录与 `@cs2-toolkit/game-data` 快照做交叉校验，并建立两个稳定的反向索引。
3. 把脚本阶段从 CS2 游戏资源中提取的 `generated/manifest.json` 转换为运行时可用的资产记录视图，提供基于 canonicalKey、assetId 和 GSI weapon name 的解析入口。

这套模块不是直接访问 Steam 或 VPK 文件的运行时工具；它的实际数据来自编译期产物：`catalog/items.json` 表示经过人工和维护者校验的物品目录，`generated/manifest.json` 表示由 scripts/cs2-assets 工具链根据选定 SteamBuildId 提取出的资产清单。因此，理解“输入源”“索引方式”和“失败分支”比记住具体函数名更重要。

## 项目结构

`packages/cs2-assets` 采用“一个领域包 + 三个职责文件 + JSON 数据层”的组织方式：

| 文件 | 职责 |
|---|---|
| [types.ts](file://packages/cs2-assets/src/types.ts) | 定义常量、枚举式字符串类型、目录项、清单、引用和解析结果类型。 |
| [catalog.ts](file://packages/cs2-assets/src/catalog.ts) | 加载 item catalog，校验 gameDataId，导出 `CS2_ITEMS_BY_CANONICAL_KEY` 与 `CS2_ITEMS_BY_GAME_DATA_ID`。 |
| [manifest.ts](file://packages/cs2-assets/src/manifest.ts) | 导入生成的 assets manifest，导出 `CS2_ASSET_MANIFEST` 和 `CS2_ASSETS_BY_ID`。 |
| [resolve.ts](file://packages/cs2-assets/src/resolve.ts) | 提供三种面向上层消费的查询和解析函数。 |
| [broadcast-assets.ts](file://packages/cs2-assets/src/broadcast-assets.ts) | 导入 broadcast 资源映射并提供 map、side 默认查询接口。 |
| [index.ts](file://packages/cs2-assets/src/index.ts) | 统一对外导出 API。 |
| [generated/manifest.json](file://packages/cs2-assets/generated/manifest.json) | 脚本生成，供运行时读取，不应手写。 |
| [catalog/items.json](file://packages/cs2-assets/catalog/items.json) | 维护性目录，声明 canonicalKey、gameDataId 和 assetId 等字段。 |

```mermaid
graph TB
    A["catalog/items.json"] --> B["@mizar/cs2-assets<br/>目录启动期载入"]
    C["games-data<br/>@cs2-toolkit/game-data"] --> B
    B --> D["CS2_ITEMS_BY_CANONICAL_KEY"]
    B --> E["CS2_ITEMS_BY_GAME_DATA_ID"]
    F["scripts/cs2-assets<br/>SteamBuildId + pak01_dir.vpk"] --> G["generated/manifest.json"]
    G --> H["CS2_ASSET_MANIFEST"]
    H --> I["CS2_ASSETS_BY_ID"]
    J["上层渲染或广播逻辑"] --> K["getCs2Item"]
    J --> L["getCs2Asset"]
    J --> M["resolveCs2ItemByGsiName"]
    J --> N["getMapThumbnail / getSideLogo"]
    K --> D
    L --> I
    M --> D
    M --> E
    M --> I
```

**图示来源**   
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

**章节来源**   
- [packages/cs2-assets/src/index.ts:1-23](file://packages/cs2-assets/src/index.ts#L1-L23)
- [packages/cs2-assets/package.json:1-24](file://packages/cs2-assets/package.json#L1-L24)

## 核心类型与版本常量

`types.ts` 不暴露构造函数，而是用 TypeScript 字符串字面量联合类型表达受控取值范围。这是这个包最重要的契约设计：错误输入越早被类型系统拒绝越好。

### 版本号常量

| 常量 | 语义 | 不匹配策略 |
|---|---|---|
| `CS2_ASSET_MANIFEST_SCHEMA_VERSION` | 资产清单 schema 版本。当前值为 `1`，用于标识 `Cs2AssetManifest` 的结构语义。 | 运行时不会自动降级。schemaVersion 应由构建验证器检查，否则说明 assets.manifest 来自不兼容的生成流程。 |
| `CS2_ITEM_CATALOG_SCHEMA_VERSION` | 物品目录 schema 版本。当前值为 `1`，用于标识 `Cs2ItemCatalogFile` 的结构语义。 | 若脚本层 `validateCatalog` 发现 `schemaVersion !== 1`，会立即抛出“catalog schemaVersion 必须为 1”。运行时如果手动替换 catalog 而不更新该常量，也会破坏类型推断和上游断言预期。 |

这两个常量使用 `as const` 断言为字面量类型，使目录和清单对象的 `schemaVersion` 字段也能获得精确字面量类型。

### 核心类型定义

| 类型 | 职责 | 取值范围 |
|---|---|---|
| `Cs2ItemKind` | 描述物品在游戏系统中的分类。 | `'firearm' \| 'melee' \| 'utility' \| 'equipment' \| 'objective'` |
| `Cs2AmmoPresentation` | 描述弹药或补充类物品的界面呈现方式。 | `'magazine' \| 'shells' \| 'reserve-rounds' \| 'charge' \| 'none' \| 'utility' \| 'objective'` |
| `Cs2AssetTintMode` | 描述渲染层是否应通过遮罩进行单色着色。 | `'mask' \| 'none'` |
| `Cs2EvidenceReference` | 记录某个元数据的可信来源。 | `kind` 为 `'live-gsi' \| 'official-game-data' \| 'official-release-note'` |
| `Cs2ItemMetadata` | 单个物品在目录中的一行描述。 | 见下表详细字段 |
| `Cs2ItemCatalogFile` | 目录顶层包装对象。 | `schemaVersion` 必须等于 `CS2_ITEM_CATALOG_SCHEMA_VERSION`，`items` 为 `Cs2ItemMetadata[]` |
| `Cs2AssetRecord` | assets.manifest 中单个资产的完整记录。 | 见下表详细字段 |
| `Cs2AssetManifest` | assets.manifest 顶层包装对象。 | `source.appId` 固定为 `730`，`container` 固定为 `game/csgo/pak01_dir.vpk` |
| `Cs2AssetResolution` | `resolveCs2ItemByGsiName` 的返回形态。 | `{ kind: 'known', item, asset }` 或 `{ kind: 'unknown', gsiWeaponName }` |

#### `Cs2ItemMetadata` 字段职责

| 字段 | 用途 |
|---|---|
| `canonicalKey` | 物品在 catalog 内的稳定键值，也是 `CS2_ITEMS_BY_CANONICAL_KEY` 的主键。通常等于 `assetId`，但属于“目录语义键”，不是 assets.manifest 的资源键。 |
| `gameDataId` | 可选地指向 `@cs2-toolkit/game-data` 中的武器或物品条目。可以是 `null`，例如纯 HUD 资源如弹药盒。 |
| `sourcePath` | VPK 中的相对来源路径，通常是 `.vsvg_c`。构建期会被 allowlist 限制到允许的 panorama 前缀。 |
| `kind` | 归类用途，参与脚本的输出路径路由。 |
| `family` | 更细的分类词，比如 `ammunition`、`grenade`、`bomb`。 |
| `displayCategory` | UI 展示类别。 |
| `assetId` | 与 assets.manifest 关联的逻辑键。`resolveCs2ItemByGsiName` 最终用它查找 `CS2_ASSETS_BY_ID`。 |
| `ammoPresentation` | 控制 HUD 弹药栏显示行为。 |
| `tintMode` | 传给渲染层的遮罩着色提示。 |
| `evidence` | 至少一条证据，说明数据从何而来。 |

#### `Cs2AssetRecord` 字段职责

| 字段 | 用途 |
|---|---|
| `sourcePath` | 游戏资源原始相对路径。 |
| `sourceSha256` | 输入资源的 SHA-256。 |
| `outputPath` | 发布路径，形如 `/assets/cs2/<category>/<slug>.<hash>.svg`。 |
| `outputSha256` | 输出内容的 SHA-256，也用于路径冲突检测。 |
| `mediaType` | 当前实现限定为 `image/svg+xml`。 |
| `tintMode` | 渲染层着色模式。 |

#### `Cs2AssetManifest.source` 固定字段

| 字段 | 值 |
|---|---|
| `appId` | `730` |
| `steamBuildId` | 由脚本从 appmanifest 或参数传入 |
| `gameVersion` | 可选 |
| `container` | `game/csgo/pak01_dir.vpk` |

#### `Cs2AssetResolution` 分支含义

`known` 表示 GSI 武器名成功归一化为 game-data id、catalog 找到对应物品、并且 assets.manifest 中存在对应的 assetId。

`unknown` 表示没有能匹配的 catalog 条目。它包含原始 `gsiWeaponName`，便于日志报告，不抛错。

**章节来源**   
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [scripts/cs2-assets/common.mjs:64-146](file://scripts/cs2-assets/common.mjs#L64-L146)

## 资产目录构建逻辑

[catalog.ts](file://packages/cs2-assets/src/catalog.ts) 是整个包的启动期边界。其执行顺序非常关键：`@cs2-toolkit/game-data` 快照先于 catalog 循环校验，catalog 循环校验又早于两个索引 Map 构造。任何一步失败都会在模块初始化期间抛出异常，而不是在首次查询时才失败。

### 启动期 snapshot 获取

代码使用 `resolveSnapshot({ mode: 'realtime', allowRealtimeFallback: true })` 构建 `CS2_ASSETS_GAME_DATA_SNAPSHOT`。如果 snapshot 解析结果为 `null`，模块立即抛出 `Failed to resolve @cs2-toolkit/game-data snapshot for cs2-assets`。

这意味着：

- `resolveItemId` 和 `getItem` 依赖的快照必须是可解析的。
- 如果未来移除或改名字依赖，模块加载阶段就会失败，这比“只在未知武器处静默返回 null”更安全。

### catalog 导入与导出

`CS2_ITEM_CATALOG_FILE` 是从 `catalog/items.json` 静态导入后断言为 `Cs2ItemCatalogFile` 的对象。`CS2_ITEM_CATALOG` 是其 `items` 数组的只读视图。

`catalog/items.json` 顶部声明 `schemaVersion: 1`，且 `items` 是一个已排序的数组。脚本端的 `validateCatalog` 要求 `canonicalKey` 稳定字典序排列，同时禁止 `canonicalKey`、`assetId` 和有效 `gameDataId` 重复。这些约束保证了运行时两 Map 主键唯一。

### 启动期 gameDataId 校验

目录加载完成后，代码遍历每一项：

1. 如果 `item.gameDataId` 不是 `null`，就用 `getItem(CS2_ASSETS_GAME_DATA_SNAPSHOT, item.gameDataId, 'valve')` 查询。
2. 如果查询结果为 `null`，就抛出 `@cs2-toolkit/game-data missing item "${item.gameDataId}" for ${item.canonicalKey}`。

这带来一个重要保障：运行时代码可以信任“已注册的 item 一定能在 game-data 中找到对应记录”。未出现在运行时 snapshot 中的武器不能继续进入正常流程，避免后续 `resolveItemId` 产生难以定位的漂移。

### 两个只读索引 Map

代码最后创建两个 Map：

| Map | 键来源 | 查找语义 |
|---|---|---|
| `CS2_ITEMS_BY_CANONICAL_KEY` | `item.canonicalKey` | 当上层已经拥有 catalog 元数据中的 canonicalKey 时使用。 |
| `CS2_ITEMS_BY_GAME_DATA_ID` | `item.gameDataId` | 当 `resolveItemId(gsiWeaponName)` 归一化成功后使用。`gameDataId === null` 的项目不会写入此 Map。 |

注意两者的代价差异：

- `CS2_ITEMS_BY_CANONICAL_KEY` 对每个 catalog 项都写一次。
- `CS2_ITEMS_BY_GAME_DATA_ID` 使用 `flatMap`，跳过 `gameDataId === null` 的记录。
- 两者都是 module scope 内一次性构建，不存在运行时反复构建或热重载。
- 查找本身是哈希表平均 O(1)，但空间复杂度是 O(n catalog items)。

由于目录维护性较高，而 runtime 查找频率可能很高，这种“启动期构建 Map、运行时只做查询”的模式符合预期。

```mermaid
flowchart TD
    Start(["模块初始化"]) --> Snapshot["解析 @cs2-toolkit/game-data snapshot"]
    Snapshot --> SnapshotOk{"snapshot 非 null ?"}
    SnapshotOk -->|否| ThrowSnapshot["抛出 snapshot 解析失败"]
    SnapshotOk -->|是| LoadCatalog["导入 catalog/items.json"]
    LoadCatalog --> ValidateItems["逐项断言 gameDataId 存在性"]
    ValidateItems --> ItemFound{"getItem 返回有效 ?"}
    ItemFound -->|否| ThrowMissingItem["抛出 game-data 缺失 item"]
    ItemFound -->|是| BuildCanonicalIndex["构建 CS2_ITEMS_BY_CANONICAL_KEY"]
    BuildCanonicalIndex --> BuildGameDataIndex["构建 CS2_ITEMS_BY_GAME_DATA_ID"]
    BuildGameDataIndex --> Ready(["模块可用"])
```

**图示来源**   
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)

**章节来源**   
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/catalog/items.json:1-20](file://packages/cs2-assets/catalog/items.json#L1-L20)
- [scripts/cs2-assets/common.mjs:64-146](file://scripts/cs2-assets/common.mjs#L64-L146)

## 资产清单与输出路径语义

[manifest.ts](file://packages/cs2-assets/src/manifest.ts) 只承担轻量职责：把生成的 JSON 转换为强类型对象，并用 `Object.entries` 构建 `CS2_ASSETS_BY_ID`。

### 两个导出

| 导出 | 类型 | 用法 |
|---|---|---|
| `CS2_ASSET_MANIFEST` | `Cs2AssetManifest` | 保留 schema 元数据、steamBuildId、extractor 信息和完整 assets 记录集合。适合调试与验证。 |
| `CS2_ASSETS_BY_ID` | `Map<string, Cs2AssetRecord>` | 用 assetId 快速查找单个记录。 |

### `CS2_ASSETS_BY_ID` 不是完整枚举视图

这个 Map 的键集合完全取决于 `CS2_ASSET_MANIFEST.assets` 的内容。也就是说：

- 它是 assets.manifest 键值的视图，但不代表所有可能的 CSS2 图标都会出现。
- 某些 catalog 项的 `assetId` 可能不在清单中。此时 `getCs2Asset(assetId)` 返回 `undefined`。
- `resolveCs2ItemByGsiName` 遇到这种情况会抛出 `CS2 asset manifest missing catalog asset: ${assetId}`。
- 因此，调用方不得假设“任意 assetId 都能命中”。

### assets.manifest 由脚本链产出

[schemas](file://scripts/cs2-assets/common.mjs) 暴露以下构建约定：

| 约定 | 内容 |
|---|---|
| 源容器 | `container` 固定为 `game/csgo/pak01_dir.vpk` |
| appId | 固定为 `730` |
| steamBuildId | 从 appmanifest_730.acf 提取或命令行传入 |
| 输出路径 | 以 `/assets/cs2/` 开头，格式为 `<category>/<slug>.<content-hash>.svg` |
| category 来源 | firearm/melee 映射为 `weapon`，其他 `kind` 作为自身分类 |
| slug 来源 | assetId 去掉第一个点号前的部分 |
| hash 长度 | 从 12 开始逐步扩展，最长 64 位十六进制 |

`allocateContentHashedOutputPath` 还会比较既有输出的 `outputSha256`，如果不同且 base route 相同，则抛出路径冲突错误。这说明 output path 不仅是 URL，更是内容完整性的一部分。

```mermaid
flowchart TD
    A["scripts/cs2-assets/import.mjs"] --> B["读取 catalog/items.json"]
    B --> C["Source2Viewer-CLI 解压 vsvgc"]
    C --> D["计算 sourceSha256 / outputSha256"]
    D --> E["按 assetId 分配 /assets/cs2/<category>/<slug>.hash.svg"]
    E --> F["写入 generated/manifest.json"]
    F --> G["manifest.ts 构造 CS2_ASSETS_BY_ID"]
```

**图示来源**   
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [scripts/cs2-assets/common.mjs:147-187](file://scripts/cs2-assets/common.mjs#L147-L187)

**章节来源**   
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/generated/manifest.json:1-40](file://packages/cs2-assets/generated/manifest.json#L1-L40)
- [scripts/cs2-assets/common.mjs:147-187](file://scripts/cs2-assets/common.mjs#L147-L187)

## CS2 资产解析接口

[resolve.ts](file://packages/cs2-assets/src/resolve.ts) 是上层主要消费入口。它把 three 个不同领域的 key 收敛成三种稳定的查询语义。

### 方法职责对照

| 方法 | 输入 | 返回值 | 失败行为 |
|---|---|---|---|
| `getCs2Item(canonicalKey)` | catalog 中的 canonicalKey | `Cs2ItemMetadata | undefined` | 不抛错，返回 `undefined` |
| `getCs2Asset(assetId)` | assets.manifest 的 key | `Cs2AssetRecord | undefined` | 不抛错，返回 `undefined` |
| `resolveCs2ItemByGsiName(gsiWeaponName)` | CS2 实时遥测中的武器名称 | `Cs2AssetResolution` | 找不到 catalog 条目时返回 `unknown`；catalog 有但清单没有对应 assetId 时抛错 |

### 为什么 `getCs2Item` 返回 `undefined`

`CS2_ITEMS_BY_CANONICAL_KEY.get(canonicalKey)` 本身就返回 `undefined`。API 不做额外包装，保持“已知返回项，未知返回 undefined”的统一风格。

### `getCs2Asset` 的行为

`CS2_ASSETS_BY_ID.get(assetId)` 同样只返回 `undefined`。这里的设计重点很明确：assetId 只是“目录到 manifest”之间的关联桥。缺少资源本身不应升级为全局错误，因为渲染层可以安全降级。

### `resolveCs2ItemByGsiName` 的三条分支

```mermaid
flowchart TD
    Start(["resolveCs2ItemByGsiName(gsiWeaponName)"]) --> ResolveId["用 resolveItemId 把 GSI name 转为 game-data id"]
    ResolveId --> FoundId{"gameDataId 非 null ?"}
    FoundId -->|否| Unknown["返回 unknown"]
    FoundId -->|是| FindItem["按 gameDataId 查 CS2_ITEMS_BY_GAME_DATA_ID"]
    FindItem --> FoundItem{"catalog 中有对应 item ?"}
    FoundItem -->|否| Unknown
    FoundItem -->|是| FindAsset["用 item.assetId 查 CS2_ASSETS_BY_ID"]
    FindAsset --> FoundAsset{"清单中有对应 asset ?"}
    FoundAsset -->|否| ThrowMissing["抛出 manifest 缺少 catalog asset 错误"]
    FoundAsset -->|是| Known["返回 known(item, asset)"]
```

**图示来源**   
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

### 三种 key 的来源差异

这是最容易混淆的地方：

| 键 | 来源 | 最佳使用者 |
|---|---|---|
| `canonicalKey` | `catalog/items.json` 中的 `canonicalKey` | catalog 管理、调试、按目录检索 |
| `assetId` | 同一目录行中的 `assetId` | assets.manifest 查询 |
| `gsiWeaponName` | CS2 Game State Integration 比赛流 | 从比赛数据反查物品和资源 |

### 混用常见错误

| 错误做法 | 后果 |
|---|---|
| 用 GSI name 直接查 `CS2_ASSETS_BY_ID` | 通常返回 `undefined`，因为 manifest 键是 `assetId`，不是 GSI 武器名。 |
| 把 canonicalKey 当作 assetId | 如果目录中 canonicalKey 与 assetId 一致则可以偶发命中，但这属于隐式契约，不应依赖。 |
| 直接调用 `CS2_ITEMS_BY_CANONICAL_KEY` 替代 `getCs2Item` | 内部数据结构可能随时间调整；应始终使用公开 API。 |
| 忽略 `schemaVersion` 向后兼容 | 新 game-data id 或新版 manifest 会导致启动期校验或清单校验失败。 |
| 假设所有 weapon name 都能解析出资源 | 未知武器只会得到 `unknown`；catalog 或缺失 asset 也可能触发抛错，需要显式处理。 |

**章节来源**   
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/catalog/items.json:1-60](file://packages/cs2-assets/catalog/items.json#L1-L60)
- [packages/cs2-assets/generated/manifest.json:1-20](file://packages/cs2-assets/generated/manifest.json#L1-L20)

## 广播资产映射

[broadcast-assets.ts](file://packages/cs2-assets/src/broadcast-assets.ts) 管理的是另一个独立资源集合：与地图缩略图、阵营 Logo 等相关的广播素材。它不从 CS2 游戏压缩包解析，而是直接导入 `generated/broadcast-assets.json`。

### `BroadcastAsset` 字段

| 字段 | 含义 |
|---|---|
| `sourceRepository` | 源码仓库信息 |
| `sourceCommit` | 源码提交 id |
| `sourcePath` | 源路径 |
| `sourceUrl` | 公开可访问地址 |
| `sourceSha256` | 源内容摘要 |
| `transformation` | 变换方式 |
| `outputPath` | 发布路径 |
| `outputSha256` | 输出内容摘要 |
| `mediaType` | `image/jpeg` 或 `image/svg+xml` |
| `owner` | 当前实现固定为 `Valve / Counter-Strike 2 game asset` |

### 命名前缀约定

| 查询方式 | 实际使用的键 |
|---|---|
| `BROADCAST_ASSETS[id]` | 直接使用 id |
| `getMapThumbnail(mapKey)` | `map.${mapKey}` |
| `getSideLogo(side)` | `side.ct` 或 `side.t` |

### 查询返回 null 的上层约定

三个查询函数的共同点是：找不到都返回 `null`，而不是 `undefined` 或抛错：

- `getBroadcastAsset` 使用 `?? null`。
- `getMapThumbnail` 委托给 `getBroadcastAsset`，因此找不到同样返回 `null`。
- `getSideLogo` 对 CT/T 先转小写再拼装 `side.*`，找不到仍返回 `null`。

上层的容错约定是：**返回 `null` 表示“未知资源”，调用方决定如何降级**。例如：

- HUD 可以省略地图缩略图。
- 赛事画面可以用占位符或团队颜色覆盖。
- 日志应该记录缺少了哪个 `map.{key}` 或 `side.{ct,t}`。

```mermaid
sequenceDiagram
    participant Caller as "上层组件"
    participant API as "getMapThumbnail / getSideLogo"
    participant Map as "BROADCAST_ASSETS"
    Note over API: 找不到时返回 null
    Caller->>API: "getMapThumbnail(mapKey)"
    API->>Map: "查找 map.mapKey"
    Map-->>API: "asset 或空值"
    API-->>Caller: "BroadcastAsset 或 null"
```

**图示来源**   
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)

**章节来源**   
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)

## 依赖关系分析

包依赖关系简单但分层清晰：

```mermaid
graph LR
    Types["types.ts"] --> Resolve["resolve.ts"]
    Types --> Manifest["manifest.ts"]
    Types --> Catalog["catalog.ts"]
    GameData["@cs2-toolkit/game-data"] --> Catalog
    GameData --> Resolve
    ItemsJson["catalog/items.json"] --> Catalog
    GeneratedManifest["generated/manifest.json"] --> Manifest
    BroadcastJson["generated/broadcast-assets.json"] --> Broadcast["broadcast-assets.ts"]
    Catalog --> Resolve
    Manifest --> Resolve
    Resolve --> Index["index.ts"]
    Catalog --> Index
    Manifest --> Index
    Broadcast --> Index
```

**图示来源**   
- [packages/cs2-assets/src/index.ts:1-23](file://packages/cs2-assets/src/index.ts#L1-L23)
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)

`package.json` 中 `@mizar/cs2-assets` 依赖 `@cs2-toolkit/game-data` 的 `0.2.2` 版本。该包是私有包，export 入口只开放 index 导出的 API。测试配置使用独立 tsconfig，build 仅执行 TypeScript 编译，不在此包内部运行 assets 提取脚本。

**章节来源**   
- [packages/cs2-assets/package.json:1-24](file://packages/cs2-assets/package.json#L1-L24)

## 性能与缓存代价

这个包的性能模型是“启动期一次性构建，运行时纯查找”。

| 操作 | 成本 |
|---|---|
| 构建 `CS2_ITEMS_BY_CANONICAL_KEY` | O(n)，其中 n 是 catalog items 数量 |
| 构建 `CS2_ITEMS_BY_GAME_DATA_ID` | O(k)，其中 k 是有 `gameDataId` 的非空项数 |
| 构建 `CS2_ASSETS_BY_ID` | O(m)，其中 m 是 assets.manifest 的 assets 数量 |
| `getCs2Item` | O(1) 哈希查找 |
| `getCs2Asset` | O(1) 哈希查找 |
| `resolveCs2ItemByGsiName` | 一次 `resolveItemId` + 最多两次 Map 查找 |
| 清单缺失时的抛错 | O(1) |

需要注意三个实际瓶颈：

1. **Module scope Map 不可丢弃。** 每次引入模块实例都会持有全部目录和清单内存。高频热加载场景应避免重复 import。
2. **`resolveItemId` 的代价不确定。** 它依赖 `@cs2-toolkit/game-data` snapshot，不应在每帧高延迟路径中无意义重试。若输入数据已经过上游归一化，应先查目录再考虑二次解析。
3. **未知分支不抛错，但抛错分支会中断调用栈。** `resolveCs2ItemByGsiName` 在 manifest 缺少 catalog asset 时会抛出 Error。调用方必须 try-catch，而不能把它当作普通 return value。

**章节来源**   
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

## 常见问题与故障排查

### 版本不一致时应采取的策略

如果 assets.manifest 或 catalog 来自新版本，请先区分两类情况：

1. **构建期失败**  
   检查 `schemaVersion` 是否为 1，以及 `validateCatalog` 是否报出排序、重复键、无效 kind、无效 ammoPresentation、证据数组为空等问题。这类问题应在重新运行脚本前解决。

2. **运行时 snapshot 缺失**  
   `getItem(CS2_ASSETS_GAME_DATA_SNAPSHOT, gameDataId, 'valve')` 返回 `null` 时，启动会抛出 `@cs2-toolkit/game-data missing item`。解决方案不是绕过报错，而是同步 catalog 与运行时 game-data。

### 迁移建议

| 场景 | 建议 |
|---|---|
| `CS2_ITEM_CATALOG_SCHEMA_VERSION` 变化 | 重新生成 catalog，确认 `validateCatalog` 通过，不要只改数字。 |
| `CS2_ASSET_MANIFEST_SCHEMA_VERSION` 变化 | 重建 `generated/manifest.json`，并确认 assets.manifest 消费者支持新结构。 |
| 新增 game-data 武器 | 同时更新 catalog 中的 `canonicalKey`、`gameDataId`、`assetId`，保证 manifest 也包含对应记录。 |
| 删除 catalog 项 | 清理 `canonicalKey`、`assetId`、`gameDataId` 三处引用，避免残留 dead mapping。 |
| 升级 `@cs2-toolkit/game-data` | 确认现有 `gameDataId` 仍然存在于新版本 snapshot。 |

### 实用调试步骤

1. 打印 `CS2_ASSETS_GAME_DATA_SNAPSHOT`，观察是否存在期望武器的 game-data id。
2. 对比 `catalog/items.json` 与 `generated/manifest.json` 的 `assetId` 集合，找出遗漏项。
3. 对于 GSI name 解析失败的情况，记录原始 `gsiWeaponName`，然后检查它是否能被 `resolveItemId(..., 'auto')` 归一化。
4. 如果看到 `CS2 asset manifest missing catalog asset`，说明 catalog 合法，但 manifest 缺失对应 `assetId`。
5. 如果是 unknown 分支，优先确认 GSI 名称大小写、拼写、别名是否与 game-data id 规则一致。

### 常见错误对照表

| 现象 | 根因 | 处理方式 |
|---|---|---|
| `getCs2Item` 返回 undefined | canonicalKey 不在 catalog 中 | 检查是否正确从 catalog 取出 canonicalKey |
| `getCs2Asset` 返回 undefined | assetId 不在 assets.manifest 的 assets 中 | 检查是否误用 GSI name 当作 assetId |
| `resolveCs2ItemByGsiName` 返回 unknown | GSI 名未映射到 game-data id 或未注册 catalog | 记录原始名称并使用默认展示 |
| `resolveCs2ItemByGsiName` 抛错 | catalog 有 item，但 manifest 缺少 assetId | 重新运行 assets 脚本，补齐资产 |
| 模块加载失败 | game-data snapshot 无法解析 | 检查 `@cs2-toolkit/game-data` 快照可用性 |
| 启动期抛出 missing item | catalog 的 `gameDataId` 不在当前 snapshot | 同步 catalog 与 game-data 版本 |

**章节来源**   
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [scripts/cs2-assets/common.mjs:64-146](file://scripts/cs2-assets/common.mjs#L64-L146)

## 结论

`@mizar/cs2-assets` 的核心价值在于把三个容易混淆的 key 体系隔离成稳定的三层：

1. `catalog/items.json` 中的 `canonicalKey`、`gameDataId`、`assetId` 是维护性契约。
2. `generated/manifest.json` 中的 `assets` 是构建产物契约。
3. 运行时 API 只允许按 canonicalKey、assetId 和 GSI name 查询，并把“未知”“无效”“清单缺失”区分清楚。

正确使用的原则是：

- 能用 `getCs2Item` 就不直接访问 `CS2_ITEMS_BY_CANONICAL_KEY`。
- 能通过 `getCs2Asset` 拿到的资源才是真实发布的 SVG。
- 能用 `resolveCs2ItemByGsiName` 的一次解析就不自己拼接 canonicalKey 与 assetId。
- 上层必须区分 undefined/null 与抛错分支。
- 不要把 GSI name 当成 assetId，也不要认为所有武器都有 manifest 资源。
- 升级 schema 或 game-data 时必须重新生成并校验 `schemaVersion`。

**章节来源**   
- [packages/cs2-assets/src/index.ts:1-23](file://packages/cs2-assets/src/index.ts#L1-L23)

## 附录：典型调用流程

### 初学者示例：按目录元数据查资源

1. 从 catalog 或上游拿到 `canonicalKey`。
2. 调用 `getCs2Item(canonicalKey)`。
3. 如果返回 `undefined`，使用默认图片或空白区域。
4. 如果返回 item，再取 `item.assetId` 调用 `getCs2Asset(assetId)`。
5. 如果返回 `undefined`，使用降级样式。
6. 只有两个查询都成功，才显示正式资源。

推荐用 try-catch 包裹 `resolveCs2ItemByGsiName`，因为它可能在 manifest 缺少资源时抛错。收到 `unknown` 分支时记录原始 `gsiWeaponName`，而不是静默忽略。

### 高级用户示例：检查 schema 与清单一致性

建议在构建后执行以下步骤：

1. 读取 `CS2_ASSET_MANIFEST.schemaVersion`。
2. 与 `CS2_ASSET_MANIFEST_SCHEMA_VERSION` 对比。
3. 读取 `CS2_ITEM_CATALOG_FILE.schemaVersion`。
4. 与 `CS2_ITEM_CATALOG_SCHEMA_VERSION` 对比。
5. 遍历 `CS2_ITEM_CATALOG`，收集所有 `assetId`。
6. 遍历 `CS2_ASSETS_BY_ID`，收集全部 key。
7. 比较两组集合，把“目录有但清单没有”的 assetId 单独列出。
8. 如需修复，重新运行 scripts/cs2-assets，而不是手工编辑 `generated/manifest.json`。

### `resolveCs2ItemByGsiName` 推荐调用模板

```mermaid
sequenceDiagram
    participant GSI as "GSI 输入"
    participant Resolver as "resolveCs2ItemByGsiName"
    participant Catalog as "catalog Map"
    participant Manifest as "manifest Map"
    participant Caller as "渲染层"

    GSI->>Resolver: "weapon_name_from_live_stream"
    Resolver->>Catalog: "按 game-data id 查找 item"
    alt "catalog 不存在"
        Catalog-->>Resolver: "undefined"
        Resolver-->>Caller: "{ kind: 'unknown', gsiWeaponName }"
    else "catalog 存在"
        Catalog-->>Resolver: "item"
        Resolver->>Manifest: "按 item.assetId 查找 resource"
        alt "manifest 缺少 asset"
            Manifest-->>Resolver: "undefined"
            Resolver-->>Caller: "抛出清单缺失错误"
        else "asset 存在"
            Manifest-->>Resolver: "asset"
            Resolver-->>Caller: "{ kind: 'known', item, asset }"
        end
    end
```

**图示来源**   
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

### 广播资产推荐用法

调用 `getMapThumbnail(mapKey)` 或 `getSideLogo('CT' | 'T')`，并对返回的 `null` 做渲染降级。不要直接把 `map.{key}` 或 `side.{ct,t}` 拼进网络地址后再判断 undefined；让库函数统一返回 `null`，业务层集中处理缺图逻辑。

**章节来源**   
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)