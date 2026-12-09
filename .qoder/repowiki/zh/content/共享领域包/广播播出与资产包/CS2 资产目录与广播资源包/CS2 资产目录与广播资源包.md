# CS2 资产目录与广播资源包

<cite>
**本文引用的文件**
- [packages/cs2-assets/src/types.ts](file://packages/cs2-assets/src/types.ts)
- [packages/cs2-assets/src/catalog.ts](file://packages/cs2-assets/src/catalog.ts)
- [packages/cs2-assets/src/manifest.ts](file://packages/cs2-assets/src/manifest.ts)
- [packages/cs2-assets/src/resolve.ts](file://packages/cs2-assets/src/resolve.ts)
- [packages/cs2-assets/src/broadcast-assets.ts](file://packages/cs2-assets/src/broadcast-assets.ts)
- [scripts/cs2-assets/common.mjs](file://scripts/cs2-assets/common.mjs)
- [scripts/cs2-assets/import.mjs](file://scripts/cs2-assets/import.mjs)
- [scripts/cs2-assets/verify.mjs](file://scripts/cs2-assets/verify.mjs)
- [packages/resource-pack-contract/index.mjs](file://packages/resource-pack-contract/index.mjs)
- [packages/resource-pack-contract/content.mjs](file://packages/resource-pack-contract/content.mjs)
- [scripts/asset-packs/pack.mjs](file://scripts/asset-packs/pack.mjs)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：初学者调用示例](#附录初学者调用示例)

## 引言

本仓库包含 Counter-Strike 2 游戏静态资产的类型定义、官方物品清单映射、运行时解析、广播资源以及官方资源包契约。其设计目标很明确：把“物品语义名称”“CS2 引擎 game-data id”“assets.manifest 中的 assetId”这三类容易混淆的键分离清楚，同时用确定性的清单和归档校验保证发布资源可重复验证。

对新手而言，最重要的认知有三点：

- 不要直接拿比赛流传来的武器名去查 assets 表；应先用 `resolveCs2ItemByGsiName` 做一次 GSI 到 item 再到 asset 的三段解析。
- 不要在找不到结果时静默返回空值，而应根据 `known` / `unknown` 或显式的 `null` 分支处理。
- 构建或验证资源包时，必须让提交来源 SHA、目录排序、摘要总和与契约一致，而不是只靠文件大小通过。

## 项目结构

cs2-assets 模块以四层组织数据：

1. `types.ts` 声明所有持久化与运行时类型，包括 manifest schema 版本、item catalog schema 版本、资产记录、枚举与解析结果。
2. `catalog.ts` 在启动期合并 items.json 与 @cs2-toolkit/game-data snapshot，建立只读索引，并断言每个有效的 gameDataId 都真实存在。
3. `manifest.ts` 加载生成的 assets.manifest，并以 `Map<string, Cs2AssetRecord>` 暴露 asset 查找表。
4. `resolve.ts` 暴露面向业务层的三个查询函数，把 GSI 武器名归一化为 engine 的 item id，再落到 catalog 和 manifest 的两层查找上。
5. `broadcast-assets.ts` 提供独立的广播资源查询接口，默认使用 `map.{key}` 和 `side.ct` / `side.t` 命名约定。

resource-pack-contract 与 scripts/asset-packs/pack.mjs 则构成官方资源包的生成与验证闭环。

```mermaid
graph TB
    A["types.ts"] --> B["catalog.ts"]
    A --> C["manifest.ts"]
    B --> D["resolve.ts"]
    C --> D
    A --> E["broadcast-assets.ts"]
    F["games data snapshot"] --> B
    G["generated/manifest.json"] --> C
    H["items.json"] --> B
    I["scripts/cs2-assets"] --> G
    J["pack.mjs"] --> K["resource-pack-contract index.mjs"]
    J --> L["resource-pack-contract content.mjs"]
```

**图示来源**
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)

## 核心组件

### CS2 资产类型契约

`CS2_ASSET_MANIFEST_SCHEMA_VERSION` 与 `CS2_ITEM_CATALOG_SCHEMA_VERSION` 都是显式常量版本的类型边界。任何新增字段时都应优先保持向后兼容，或者按 schemaVersion 决定迁移规则，而不是修改历史解析器的行为。

| 类型 | 职责 |
|---|---|
| `Cs2ItemKind` | 区分 firearm、melee、utility、equipment、objective 等物品的语义类别，供 HUD 与渲染选择展示策略。 |
| `Cs2AmmoPresentation` | 描述弹药展示形态，如弹匣、弹壳、剩余子弹、装填或 none/utility/objective。 |
| `Cs2AssetTintMode` | 控制渲染着色方式，目前为 mask 或 none。 |
| `Cs2EvidenceReference` | 记录物品元数据来源，支持 live-gsi、official-game-data、official-release-note。 |
| `Cs2ItemMetadata` | 单个物品的权威元数据，其中 canonicalKey 是 catalog 的主键，assetId 指向 assets.manifest。 |
| `Cs2ItemCatalogFile` | 带 schemaVersion 的物品清单根对象。 |
| `Cs2AssetRecord` | assets.manifest 中单条资产记录，含 sourcePath、sourceSha256、outputPath、outputSha256、mediaType 与 tintMode。 |
| `Cs2AssetManifest` | 资产清单根对象，锁定 appId 为 730、container 为 `game/csgo/pak01_dir.vpk`。 |
| `Cs2AssetResolution` | 解析结果要么是 known，携带 item 与 asset；要么是 unknown，携带 GSI 原始 name。 |

值得注意的是，`Cs2AssetManifest.source.container` 被硬编码为 `game/csgo/pak01_dir.vpk`，这意味着该模块只承诺维护这一 Container 内的资产导出。其他 VPK 容器不能假定在此索引内。

**本节源**
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)

### 资产清单索引

`CS2_ASSETS_BY_ID` 以 `assetId` 为键，这是 assets.manifest 中的稳定键。它通常由 `scripts/cs2-assets` 工具链根据 SteamBuildId、container 与 Source2 提取器生成，并以 outputPath/outputSha256/mediaType=tint-mode 的复合信息供上层消费。

| 索引 | 用途 | 常见误用 |
|---|---|---|
| `CS2_ITEMS_BY_CANONICAL_KEY` | 通过 catalog 元数据中的 canonicalKey 查询物品。 | 把它当作 assets.manifest 键查询。 |
| `CS2_ITEMS_BY_GAME_DATA_ID` | 通过 @cs2-toolkit/game-data 解析得到的引擎 item id 查询物品。 | 直接用 GSI name 查这个 Map。 |
| `CS2_ASSETS_BY_ID` | 通过 `item.assetId` 查询导出后的 asset 记录。 | 用 canonicalKey 或 GSI name 查这个 Map。 |

**本节源**
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)

### 广播资源清单

`BROADCAST_ASSETS` 来自 `generated/broadcast-assets.json`，每个资源都绑定源仓库、提交、路径、URL、SHA-256、转换方式、输出路径及媒体类型。三个查询函数的共同特点是“找不到就返回 null”，而不是抛出异常：

- `getBroadcastAsset(id)` 按 id 精确查找。
- `getMapThumbnail(mapKey)` 等价于查找 `map.${mapKey}`。
- `getSideLogo(side)` 等价于查找 `side.ct` 或 `side.t`。

上层应始终假设可能返回 null，并据此选择占位图、备用队标或不显示该元素。

**本节源**
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)

## 架构总览

CS2 资产解析是一个三层管线：第一层是物品清单与引擎快照；第二层是 assets.manifest 中的二进制资源；第三层是上层解析器，负责把外部输入统一到已知资源。

```mermaid
flowchart TD
    A["外部输入"] --> B{"输入类型"}
    B -->|canonicalKey| C["CS2_ITEMS_BY_CANONICAL_KEY"]
    B -->|gameDataId| D["CS2_ITEMS_BY_GAME_DATA_ID"]
    B -->|GSI 武器名| E["@cs2-toolkit/game-data resolveItemId"]
    C --> F["item.assetId"]
    D --> F
    E --> G{"是否匹配 catalog 物品？"}
    G -->|否| H["返回 unknown"]
    G -->|是| I["按 assetId 查 CS2_ASSETS_BY_ID"]
    I --> J{"asset 是否存在？"}
    J -->|否| K["抛出 asset 缺失错误"]
    J -->|是| L["返回 known 解析"]
```

**图示来源**
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

## 详细组件分析

### catalog.ts：清单导入与 game-data 断言

启动阶段会先通过 `resolveSnapshot({ mode: 'realtime', allowRealtimeFallback: true })` 取得 `CS2_ASSETS_GAME_DATA_SNAPSHOT`，然后读取 `catalog/items.json`，再逐项检查有效 `gameDataId` 是否真的存在于该 snapshot 中。

这条断言非常关键。catalog 中的每一项都可能是长期存在的元数据，如果某个旧条目引用了移除或重命名的 engine item id，构建会立即失败，而不是在运行期产生难以定位的未知资源。

随后创建两个只读 Map：

- `CS2_ITEMS_BY_CANONICAL_KEY`：每个 catalog 条目都有键。
- `CS2_ITEMS_BY_GAME_DATA_ID`：只有 `gameDataId !== null` 的条目才进入该表，因此它天然忽略没有 engine id 的特殊物品。

```mermaid
classDiagram
    class Cs2ItemMetadata {
        +string canonicalKey
        +string gameDataId
        +string sourcePath
        +string kind
        +string family
        +string displayCategory
        +string assetId
        +string ammoPresentation
        +string tintMode
        +array evidence
    }

    class Cs2AssetRecord {
        +string sourcePath
        +string sourceSha256
        +string outputPath
        +string outputSha256
        +string mediaType
        +string tintMode
    }

    class Catalog {
        +CS2_ASSETS_GAME_DATA_SNAPSHOT
        +CS2_ITEM_CATALOG_FILE
        +CS2_ITEM_CATALOG
        +CS2_ITEMS_BY_CANONICAL_KEY
        +CS2_ITEMS_BY_GAME_DATA_ID
        +validate gameDataId()
    }

    class Manifest {
        +CS2_ASSET_MANIFEST
        +CS2_ASSETS_BY_ID
    }

    Catalog --> Cs2ItemMetadata : "持有"
    Manifest --> Cs2AssetRecord : "持有"
    Cs2ItemMetadata --> Cs2AssetRecord : "由 assetId 引用"
```

**图示来源**
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)

**本节源**
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)

### resolve.ts：三路解析语义

`resolve.ts` 暴露三个函数，语义差异很大：

1. `getCs2Item(canonicalKey)`：直接在 `CS2_ITEMS_BY_CANONICAL_KEY` 中查找，找不到返回 `undefined`，不抛错。
2. `getCs2Asset(assetId)`：直接在 `CS2_ASSETS_BY_ID` 中查找，找不到返回 `undefined`，不抛错。
3. `resolveCs2ItemByGsiName(gsiWeaponName)`：会先把 GSI name 通过 `resolveItemId(gameSnapshot, gsiWeaponName, 'auto')` 归一化为 game-data id；若未命中，直接返回 `{ kind: 'unknown', gsiWeaponName }`；若命中 catalog 但未找到 asset，则抛出 `CS2 asset manifest missing catalog asset: ${assetId}`。

这构成了一个清晰的责任边界：**catalog 缺失算作未知输入，asset 缺失视为清单不一致**。上层应根据返回值做不同处理。

```mermaid
sequenceDiagram
    participant Caller as "上层业务"
    participant Resolver as "resolveCs2ItemByGsiName"
    participant GameData as "@cs2-toolkit/game-data"
    participant Catalog as "CS2_ITEMS_BY_GAME_DATA_ID"
    participant Assets as "CS2_ASSETS_BY_ID"

    Caller->>Resolver: "传入 GSI 武器名"
    Resolver->>GameData: "resolveItemId(snapshot, name, auto)"
    GameData-->>Resolver: "engine gameDataId 或 null"
    alt "无法识别"
        Resolver-->>Caller: "{ kind: 'unknown', gsiWeaponName }"
    else "已识别"
        Resolver->>Catalog: "查询 item"
        Catalog-->>Resolver: "item 或 undefined"
        opt "item 不存在"
            Resolver-->>Caller: "{ kind: 'unknown', gsiWeaponName }"
        end
        alt "item 存在但 asset 缺失"
            Resolver-->>Caller: "抛出 asset manifest 缺失错误"
        else "asset 存在"
            Resolver->>Assets: "按 item.assetId 查找"
            Assets-->>Caller: "{ kind: 'known', item, asset }"
        end
    end
```

**图示来源**
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

**本节源**
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)

### manifest.ts：从生成产物到运行时 Map

`manifest.ts` 只做两件事：把 `../generated/manifest.json` 转换为强类型 `CS2_ASSET_MANIFEST`，再用 `Object.entries` 初始化 `CS2_ASSETS_BY_ID`。

虽然实现很薄，但它的契约价值很高：

- 构建时由 `scripts/cs2-assets` 依据 SteamBuildId 与 `game/csgo/pak01_dir.vpk` 填充。
- `Cs2AssetRecord.outputPath`、`outputSha256`、`mediaType`、`tintMode` 构成渲染路径和着色策略的依据。
- 不应在运行期追加或修改 entries；若要增加资产，应先更新生成器。

典型消费方式是：

- 渲染层需要图片时，先看 `Cs2AssetRecord.mediaType`，再结合 `outputPath` 与 `tintMode` 拼装最终 URL。
- 校验逻辑应对比 `sourceSha256` 与 `outputSha256`，防止打包时发生替换。

**本节源**
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)

### broadcast-assets.ts：广播资源的 null 约定

广播资源独立于游戏 asset 清单。它的关键契约是：

- 文件名形如 `map.{key}`、`side.ct`、`side.t`。
- `getMapThumbnail(mapKey)` 与 `getSideLogo(side)` 都是 find-by-prefix 的简化封装。
- 找不到时统一返回 `null`。

因此，UI 层应按以下顺序兜底：

1. 调用具体查询函数。
2. 若结果为 `null`，回退到默认队标、默认地图缩略图或本地 placeholder。
3. 不要把 `null` 当作资源对象访问，也不要把 `null` 当成 404 重试信号。

**本节源**
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)

### resource-pack-contract：官方资源包契约

#### index.mjs

`index.mjs` 定义了官方数据包的身份与解析规则：

| 成员 | 规则 |
|---|---|
| `PACK_ID` | 固定为 `official:epl-default`。 |
| `LIMITS` | files ≤ 256、单文件 ≤ 128 MiB、totalBytes 与 archiveBytes ≤ 256 MiB、manifestBytes ≤ 256 KiB。 |
| `REPLAY_IDS` | 只允许 epl-inferno-video、epl-inferno-opening、epl-inferno-final-round。 |
| `isSha256` | 必须是 64 位小写十六进制。 |
| `isSourceSha` | 必须是 40 位小写十六进制 Git SHA。 |
| `isVersion` | 必须符合三段数字版本且每个 part 为安全整数。 |
| `compareVersions` | 逐段比较，返回 -1、1 或 0。 |
| `assertResourcePath` | 限制路径长度、字符集、路径段、Windows 保留名与扩展名。 |
| `assertCompatibility` | 要求 minimumCoreVersion < maximumCoreVersionExclusive，并按 coreVersion 判断兼容性范围。 |
| `parsePackManifest` | 校验 packId、版本、资源来源、files 数量、重复项、字节数、SVG 白名单、回放原子资源完整性、视频及 provenance 文件。 |
| `parseOfficialResourceManifest` | 校验 release 下载清单格式、HTTPS GitHub 下载地址、sha256、bytes 范围。 |

其中 SVG 白名单是唯一例外：当前只接受 `fixture-media/epl-s24/epl-navi.svg`，并且必须匹配固定的 SHA-256。即使扩展名合法，非白名单路径也会触发“不允许未经固定身份核对的 SVG”。

资源路径还明确禁止执行文件或主动内容，只允许 json、jsonl、mp4、jpg、png、webp、txt、svg。回放 fixture 必须五个文件齐全，否则报“原子回放资源缺失”。

**本节源**
- [packages/resource-pack-contract/index.mjs:1-149](file://packages/resource-pack-contract/index.mjs#L1-L149)

#### content.mjs

`content.mjs` 负责实际归档内容与清单的双向一致性校验：

1. 校验归档大小不超过 archiveBytes。
2. 若提供了 `expectedArchive`，比对 format、bytes、sha256。
3. 解档后强制 `entries.size === manifest.files.length + 1`，即所有未列出文件都会失败。
4. 对每个 file 逐个核对 bytes 长度与 sha256。
5. 对所有 REPLAY_IDS，逐项校验 schemaVersion、eventIndexSchemaVersion、harnessVersion。
6. 对视频回放额外校验 `background.mp4` 绑定及各产出物摘要。
7. 校验 `provenance.avatars` 长度为 10，每个 avatar 符合 64 位 hex.jpg 格式，并从 media 路径取对应字节核对摘要。
8. 校验 `provenance/epl-media.json` 的 `media.assets.length === 12`，要求展示素材路径以 `apps/web/public/fixture-media/epl-s24/` 开头，并对每个 path 执行 `assertResourcePath` 和 sha256 校验。

这意味着 `media.assets.length === 12` 不是可选建议，而是硬性完整性约束。

**本节源**
- [packages/resource-pack-contract/content.mjs:1-89](file://packages/resource-pack-contract/content.mjs#L1-L89)

#### pack.mjs：确定性构建流程

`buildOfficialPack` 的输入是 root 目录与 packVersion、sourceSha 以及核心版本区间；输出是经过 `verifyPackBytes` 再次验证的归档与清单。

它的确定性保障包括：

- 使用 `realpath` 把 root 与每个源文件都解析为物理路径。
- 拒绝符号链接逃逸，确保 `actual === path && actual.startsWith(root)`。
- 拒绝符号链接目录、特殊文件、超过 limits 的文件。
- 遍历 `apps/web/public/fixtures/{replay}` 与 `fixture-media/epl-s24`，再把 `fixtures/epl-s24/media.json`、`source.json`、`THIRD-PARTY-NOTICES.md`、`LICENSE` 放入 provenance。
- 用 `git rev-parse HEAD` 取得真实提交 SHA，必须等于传入 sourceSha。
- 用 `git status --porcelain` 校验 fixtures、fixture-media、fixtures/epl-s24、版权声明和 LICENSE 无未提交变更。
- 用字典序对 `entries` 排序，生成确定性文件表。
- 先生成 `pack-manifest.json`，再调用 `encodeArchive`，最后调用 `verifyPackBytes` 完成闭环。

```mermaid
flowchart TD
    Start(["buildOfficialPack"]) --> RealpathRoot["解析 root 为物理路径"]
    RealpathRoot --> WalkReplays["遍历 apps/web/public/fixtures/{replay}"]
    WalkReplays --> WalkMedia["遍历 apps/web/public/fixture-media/epl-s24"]
    WalkMedia --> AddProvenance["加入 provenance 元数据"]
    AddProvenance --> GetGitSha["git rev-parse HEAD"]
    GetGitSha --> ShaCheck{"SHA 是否等于 sourceSha？"}
    ShaCheck -->|否| FailSha["抛出构建来源 SHA 不匹配"]
    ShaCheck -->|是| DirtyCheck["git status 检查素材变更"]
    DirtyCheck --> DirtyOk{"是否干净？"}
    DirtyOk -->|否| FailDirty["抛出未提交变更"]
    DirtyOk --> SortFiles["按路径字典序排序"]
    SortFiles --> GenerateManifest["生成 pack-manifest.json"]
    GenerateManifest --> EncodeArchive["调用 encodeArchive"]
    EncodeArchive --> Verify["调用 verifyPackBytes"]
    Verify --> Done(["返回归档、清单与索引"])
```

**图示来源**
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)
- [packages/resource-pack-contract/index.mjs:1-149](file://packages/resource-pack-contract/index.mjs#L1-L149)
- [packages/resource-pack-contract/content.mjs:1-89](file://packages/resource-pack-contract/content.mjs#L1-L89)

**本节源**
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)

### 关键三键混用风险

| 错误做法 | 后果 | 正确做法 |
|---|---|---|
| 用 GSI name 直接查找 `CS2_ASSETS_BY_ID` | Map 中没有 entry，得到 undefined，渲染层可能崩溃或静默失败。 | 先用 `resolveCs2ItemByGsiName` 归一化。 |
| 把 canonicalKey 当 assetId 查 assets | 永远找不到正确的 asset 记录。 | 先从 catalog 拿到 item，再取 item.assetId。 |
| 依赖运行时新增的 game-data id 而不关注 schemaVersion | 历史清单与新 engine snapshot 不匹配，catalog 启动断言失败。 | 升级 cs2-assets 时同步更新 items.json 或 migration，让 schemaVersion 表达语义变化。 |
| 认为所有 weapon name 都能查到 asset | 某些 GSI 武器只在 GSI 语义中存在。 | 按 `kind: 'unknown'` 分支处理。 |
| 假设 broadcast thumbnail 一定存在 | mapKey 可能未被录入。 | 始终处理 `null` 回退。 |

### scripts/cs2-assets 工具链的职责

`scripts/cs2-assets/common.mjs`、`import.mjs`、`verify.mjs` 以及 `toolchain.json` 承担 assets.manifest 的构建与校验。当前 `manifest.ts` 仅消费 `generated/manifest.json`，但它的完整签名仍受 types.ts 约束：

- `source.appId` 必须是 730。
- `source.steamBuildId` 必须随 build 变化。
- `source.container` 必须为 `game/csgo/pak01_dir.vpk`。
- `extractor` 必须说明 Source2 提取器及其 version。
- `assets` 中每个记录的 `mediaType` 应为 `image/svg+xml`，并附带 `tintMode`。
- 渲染路径应由 `outputPath` 与 `outputSha256` 组合，再由上游资源服务器或构建系统提供服务。

**本节源**
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [scripts/cs2-assets/common.mjs](file://scripts/cs2-assets/common.mjs)
- [scripts/cs2-assets/import.mjs](file://scripts/cs2-assets/import.mjs)
- [scripts/cs2-assets/verify.mjs](file://scripts/cs2-assets/verify.mjs)

## 依赖关系分析

```mermaid
graph LR
    Types["types.ts"] --> Catalog["catalog.ts"]
    Types --> Resolve["resolve.ts"]
    Catalog --> Resolve
    Manifest["manifest.ts"] --> Resolve
    Catalog --> GameData["@cs2-toolkit/game-data"]
    Manifest --> Generated["generated/manifest.json"]
    Broadcast["broadcast-assets.ts"] --> BroadcastGenerated["generated/broadcast-assets.json"]
    Pack["pack.mjs"] --> ContractIndex["resource-pack-contract index.mjs"]
    Pack --> ContractContent["resource-pack-contract content.mjs"]
    ContractContent --> Archive["resource-pack-contract archive.mjs"]
```

**图示来源**
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/manifest.ts:1-9](file://packages/cs2-assets/src/manifest.ts#L1-L9)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)

主要依赖方向是自上而下的消费关系：业务层依赖 `resolve.ts`，`resolve.ts` 依赖 catalog 与 manifest，两者再分别依赖 types、engine snapshot 和 generated artifacts。resource-pack-contract 是被 build 与 verify 双向消费的纯契约层，不反向依赖 cs2-assets。

**本节源**
- [packages/cs2-assets/src/types.ts:1-68](file://packages/cs2-assets/src/types.ts#L1-L68)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/resource-pack-contract/index.mjs:1-149](file://packages/resource-pack-contract/index.mjs#L1-L149)

## 性能考量

这些模块在典型使用场景下都不应是性能瓶颈：

- catalog 与 manifest 各只建一次 Map。
- `CS2_ASSETS_BY_ID` 的查找平均时间为 O(1)。
- `resolveCs2ItemByGsiName` 每次最多两次 Map 查询加一次 @cs2-toolkit/game-data lookup，适合在播放期高频调用。
- 资源包验证属于发布或测试阶段操作，代价集中在 I/O 与哈希计算，不应放入热路径。

优化时应优先避免在每帧构造新的 Map 或重复执行 `JSON.parse(entries.get(...))`。对于广播资源，建议缓存 `getMapThumbnail` 与 `getSideLogo` 的结果，因为同一局比赛不会频繁切换队伍 logo。

## 故障排查指南

### “catalog 中缺少 game-data item”

错误信息由 catalog.ts 抛出，包含 item.gameDataId 与 item.canonicalKey。排查顺序：

1. 确认对应的 engine item 是否已被重命名或删除。
2. 查看 `CS2_ASSETS_GAME_DATA_SNAPSHOT` 是否能解析成功。
3. 若确实不再需要该条目，应从 items.json 移除或把 `gameDataId` 置为 null。

### “CS2 asset manifest missing catalog asset”

这表明 GSI 名称已经归一化成功，也找到了 catalog item，但 `item.assetId` 没有出现在 assets.manifest 中。排查时检查：

1. `scripts/cs2-assets` 是否在最新 steam build 上重新执行。
2. container 是否为 `game/csgo/pak01_dir.vpk`。
3. items.json 中的 assetId 是否与 assets.manifest 的键完全一致。

### 资源包构建失败

常见原因按优先级排列：

- 提交 dirty-check 未通过。
- git SHA 与 sourceSha 不匹配。
- 路径含符号链接或相对目录前缀不符合预期。
- entries.size 与 `manifest.files.length + 1` 不一致。
- 单个文件 bytes 或 sha256 不符。
- 原子回放缺少 manifests、frames、events、capture-manifest 或 match-context。
- provenance.avatars 长度不是 10。
- media.assets 长度不是 12。
- SVG 不在白名单，或其 SHA-256 已变化。
- `minimumCoreVersion ≥ maximumCoreVersionExclusive`。
- coreVersion 落在兼容性范围之外。

**本节源**
- [packages/cs2-assets/src/catalog.ts:1-37](file://packages/cs2-assets/src/catalog.ts#L1-L37)
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/resource-pack-contract/index.mjs:1-149](file://packages/resource-pack-contract/index.mjs#L1-L149)
- [packages/resource-pack-contract/content.mjs:1-89](file://packages/resource-pack-contract/content.mjs#L1-L89)
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)

## 结论

cs2-assets 的核心价值不在于抽象，而在于三条清晰的边界：

1. 三种 key 不可互换：canonicalKey 属于 catalog，assetId 属于 assets.manifest，GSI name 来自比赛流。
2. 失败语义要明确：`getCs2Item` 与 `getCs2Asset` 返回 undefined，GSI 解析遇到未知武器返回 unknown，asset 缺失抛出清单缺失错误。
3. 发布资源必须有确定性：SHA、版本号、目录排序、回放原子附件、头像数量与媒体资源数量都必须通过契约校验。

对初学者，请按 `resolveCs2ItemByGsiName` → known/unknown 分支 → known 时用 asset.outputPath 与 tintMode → unknown 时降级 UI 的顺序处理；对高级用户，遇到 schema 不匹配时应保留 schemaVersion、补充 migration 或冻结 game-data snapshot，并在调试阶段打印 `CS2_ASSETS_GAME_DATA_SNAPSHOT`、diff items.json 与 generated/manifest.json，从而区分“引擎侧 id 变化”和“资源包侧清单丢失”。

## 附录：初学者调用示例

下面给出调用骨架，重点演示返回值的分支处理。实际代码位置请参考对应源码段落。

### 通过 canonicalKey 查询物品

- 调用 `getCs2Item(canonicalKey)`。
- 若返回 `undefined`，表示 catalog 不包含该 canonicalKey。
- 若命中，可直接读取 item.kind、family、ammoPresentation、tintMode 与 assetId，但不应该把它传给 `CS2_ASSETS_BY_ID`。

参考路径：`packages/cs2-assets/src/resolve.ts` 的 `getCs2Item` 与 `CS2_ITEMS_BY_CANONICAL_KEY`。

### 通过 assetId 查询导出资源

- 调用 `getCs2Asset(item.assetId)`。
- 若返回 `undefined`，应回退到占位图片或提示清单不完整。
- 若命中，可从 `outputPath`、`outputSha256`、`mediaType`、`tintMode` 拼装渲染 URL。

参考路径：`packages/cs2-assets/src/resolve.ts` 的 `getCs2Asset` 与 `CS2_ASSETS_BY_ID`。

### 从 GSI 武器名获得完整解析

- 调用 `resolveCs2ItemByGsiName(gsiWeaponName)`。
- 若 `kind === 'unknown'`，返回占位图标、隐藏武器图标或显示通用提示，不要把错误静默吞掉。
- 若 `kind === 'known'`，用 item.displayCategory 与 asset 信息进行渲染。
- 捕获 error 分支时，应把“清单缺少 catalog 指定的 asset”作为部署或构建缺陷上报，而不是按普通未知武器降级。

参考路径：`packages/cs2-assets/src/resolve.ts` 的 `resolveCs2ItemByGsiName`。

### 广播资源容错示例

- 调用 `getMapThumbnail(mapKey)`，返回 null 时使用默认地图缩略图。
- 调用 `getSideLogo('CT' | 'T')`，返回 null 时使用中立队标或隐藏该徽章。
- 不要把 mapKey 拼成 `map.` 后再交给 `getCs2Asset`，因为广播资源不是 game asset。

参考路径：`packages/cs2-assets/src/broadcast-assets.ts`。

### 资源包构建入口

```mermaid
flowchart LR
    A["buildOfficialPack(root, options)"] --> B["生成 files 列表"]
    B --> C["调用 parsePackManifest"]
    C --> D["写入 pack-manifest.json"]
    D --> E["encodeArchive"]
    E --> F["verifyPackBytes"]
    F --> G["返回 archive 与清单"]
```

**图示来源**
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)
- [packages/resource-pack-contract/index.mjs:1-149](file://packages/resource-pack-contract/index.mjs#L1-L149)
- [packages/resource-pack-contract/content.mjs:1-89](file://packages/resource-pack-contract/content.mjs#L1-L89)

**本节源**
- [packages/cs2-assets/src/resolve.ts:1-29](file://packages/cs2-assets/src/resolve.ts#L1-L29)
- [packages/cs2-assets/src/broadcast-assets.ts:1-28](file://packages/cs2-assets/src/broadcast-assets.ts#L1-L28)
- [scripts/asset-packs/pack.mjs:1-106](file://scripts/asset-packs/pack.mjs#L1-L106)