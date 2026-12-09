# Broadcast Config 与 Pack 归档契约

<cite>
**本文引用的文件**   
- [model.ts](file://packages/broadcast-config/src/model.ts)
- [validation.ts](file://packages/broadcast-config/src/validation.ts)
- [manifest.ts](file://packages/broadcast-pack/src/manifest.ts)
- [archive.ts](file://packages/broadcast-pack/src/archive.ts)
- [modules.ts](file://packages/broadcast-pack/src/modules.ts)
- [drafts.ts](file://packages/broadcast-pack/src/drafts.ts)
- [index.ts](file://packages/broadcast-pack/src/index.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心类型与播出配置数据模型](#核心类型与播出配置数据模型)
4. [广播配置的 Zod 校验体系](#广播配置的-zod-校验体系)
5. [Pack Manifest 与严格解析](#pack-manifest-与严格解析)
6. [ZIP32 二进制归档读写](#zip32-二进制归档读写)
7. [模块导出导入模板协议](#模块导出导入模板协议)
8. [草稿分析与批量准备](#草稿分析与批量准备)
9. [调用方错误处理与安全约定](#调用方错误处理与安全约定)
10. [OBS 与 Output 集成加载顺序](#obs-与-output-集成加载顺序)
11. [结论](#结论)

## 引言

Broadcast Config 与 Broadcast Pack 共同描述“一次播出”的可视、程序、音乐、摄像机等模块，以及这些模块在磁盘或传输介质上的二进制载体。`broadcast-config` 包维护运行时可用的高级数据结构；`broadcast-pack` 包把这些结构封装进严格受限的 ZIP32 资源包，并提供草稿分析、模块绑定和可重放导出导入能力。

这份文档把五个关键层次串联起来：

1. 播出配置的数据结构和模块图。
2. 配置内容到 schema 的 zod 校验。
3. `mizar.pack` manifest 的 JSON 层语义。
4. ZIP32 中央目录、本地头与内容的二进制约束。
5. `exportModule` / `importModule` 与草稿批量绑定的版本隔离机制。

## 项目结构

```mermaid
graph TB
    subgraph "broadcast-config"
        BC_MODEL["model.ts<br/>核心类型与模块绑定"]
        BC_VALIDATE["validation.ts<br/>Zod 校验与解析"]
    end

    subgraph "broadcast-pack"
        PK_INDEX["index.ts<br/>对外导出入口"]
        PK_MANIFEST["manifest.ts<br/>PACK_LIMITS、parseManifest、verifyFiles"]
        PK_ARCHIVE["archive.ts<br/>readPackArchive、writePackArchive"]
        PK_MODULES["modules.ts<br/>exportModule、importModule"]
        PK_DRAFTS["drafts.ts<br/>analyzePackDrafts、prepare"]
    end

    PK_ARCHIVE --> PK_MANIFEST
    PK_ARCHIVE --> BC_MODEL
    PK_MANIFEST --> BC_MODEL
    PK_DRAFTS --> PK_MANIFEST
    PK_DRAFTS --> PK_MODULES
    PK_DRAFTS --> BC_MODEL
    PK_MODULES --> BC_MODEL
    PK_INDEX --> PK_ARCHIVE
    PK_INDEX --> PK_MODULES
    PK_INDEX --> PK_DRAFTS
```

**图表来源**
- [index.ts:1-4](file://packages/broadcast-pack/src/index.ts#L1-L4)
- [archive.ts:1-5](file://packages/broadcast-pack/src/archive.ts#L1-L5)
- [manifest.ts:1-10](file://packages/broadcast-pack/src/manifest.ts#L1-L10)
- [model.ts:1-12](file://packages/broadcast-config/src/model.ts#L1-L12)

**本节来源**
- [index.ts:1-4](file://packages/broadcast-pack/src/index.ts#L1-L4)
- [archive.ts:1-5](file://packages/broadcast-pack/src/archive.ts#L1-L5)
- [manifest.ts:1-10](file://packages/broadcast-pack/src/manifest.ts#L1-L10)

## 核心类型与播出配置数据模型

### 基础引用与模块种类

`ResourceRef` 通过 `id`、`version` 和 `digest` 表示资源包的完整身份；`AssetRef` 在此基础上绑定具体条目 `fileId`。`AssetRef.resource` 必须再次满足 `ResourceRef`，形成引用闭环。

`ModuleKind` 是四个稳定模块种类：

| 值 | 职责 |
|---|---|
| `hud` | HUD 界面渲染器及覆盖层状态 |
| `program` | 程序场景、token 与资源 |
| `music` | 分组、曲目、轨道时间轴 |
| `camera` | 地图摄像机配置与采集工具引用 |

`MODULE_KINDS` 定义所有受支持的类别，因此它也是“每个 preset 绑定集合必须完整”的一致性基准。

`VisualColor` 支持固定颜色 `{ source: 'fixed', value }` 与事件回退颜色 `{ source: 'event', fallback }`。HUD pause visual 使用 `HUD_PAUSE_VISUALS`，并额外提供 `isSupportedHudPauseVisual` 做能力判断。

**本节来源**
- [model.ts:14-32](file://packages/broadcast-config/src/model.ts#L14-L32)

### 渲染器分支

`HudModule` 是两个渲染分支的联合：

| 字段 | native 分支 | web-hud 分支 |
|---|---|---|
| `renderer.kind` | `'native'`，`id` 固定为 `mizar.hud`，`apiVersion` 固定为 `1` | `'web-hud'`，`profile` 固定为 `lhm-cs2-v1` |
| 预设 | `preset`、`layout`、`theme`、`overlays` | 仅保留面板值与资产 |
| 面板数据 | — | `panelValues`、`panelAssets` |
| 强调色 | `accent: VisualColor` | — |

`SceneVisualRef` 区分内置 scene（`kind: 'builtin'`）与声明式 scene（`resource` + `fileId`）。`ProgramVisualConfigV1` 的 `scenes` 以 `ProgramSceneId` 除 `gameplay` 外的键组织 token、scene 引用与资产表。

**本节来源**
- [model.ts:60-88](file://packages/broadcast-config/src/model.ts#L60-L88)

### Music 与 Camera 便携式结构

`PortableTrack` 用 `entryId`、`asset`、`name`、`startMs`、可选 `endMs` 和 `gain` 表示一条节目音频轨道。`PortableMusicConfigV1` 要求 `version` 固定为 `1`，并按 `MusicGroup` 展开分组，其中 `waiting` 与 `technical` 允许为空，其他分组中的曲目有数量与重复约束。

`CameraSourceRef` 只记录不可变的 `sourceName`、`treeSha256`、`converterVersion` 和采集工具的来源描述；`MulnxToolRef` 区分上游发布 `Co1Swet/MulNX_CS2` 与开发者 fork。`CameraMapConfig` 删除 `pack`，用 `source` 替换，`openingSound` 为可空的可便携式轨道。`CameraModuleV2` 固定 `format`、`version` 与 `maps` 上限。

**本节来源**
- [model.ts:89-120](file://packages/broadcast-config/src/model.ts#L89-L120)

### ModulePayloadMap 与 ModuleRecord

`ModulePayloadMap` 把 `ModuleKind` 映射到对应 payload 类型，使 `ModuleRecord<K>` 能够通过索引访问该种类的通用属性。无论 kind 是什么，`ModuleRecord` 都包含：

- `id`
- `kind`
- `schemaVersion`
- `revision`
- `name`
- `value`
- `origin`

`ModuleOrigin` 可以是 `null`，也可以写成 `{ resource, entryId }`。这一字段在打包后用于追溯“模块来自哪个包、哪个 manifest module 条目”。

**本节来源**
- [model.ts:121-138](file://packages/broadcast-config/src/model.ts#L121-L138)

### boundModules 如何把 ModuleKind 映射到 schemaVersion

`boundModules` 的输入是 preset 和全部模块，输出是以 `ModuleKind` 为 key 的 `Map<ModuleRecord | null>`。它同时承担三项工作：

1. **防重复绑定**：同一 `ModuleKind` 不能出现多次，抛出 `duplicate_module_kind`。
2. **关闭控制**：hud 与 program 不允许 `mode: 'off'`，否则抛出 `required_module_off`；其它种类可以设为 `null`。
3. **完整性检查**：如果结果缺少 `MODULE_KINDS` 中的某个 kind，抛出 `incomplete_preset`。

`ModuleBinding` 只有两种形态：

| 模式 | 字段 | 含义 |
|---|---|---|
| `use` | `kind`、`moduleId` | 把指定 id 的模块绑定到该 kind |
| `off` | `kind` | 显式关闭该 kind |

注意：**`schemaVersion` 不在 `ModuleBinding` 中**。绑定阶段验证的是 kind 存在性、模块 id 精确匹配与 kind 一致性；实际的 schema version 由 `ModuleRecord` 和模块 payload 单独承载。`boundModules` 返回的结果并不直接保存 schemaVersion，而是让调用方依据 `ModuleRecord.schemaVersion`、`module.value.version` 进行后续解码。

```mermaid
flowchart TD
    Start(["进入 boundModules"]) --> Iterate["遍历 preset.bindings"]
    Iterate --> Duplicate{"同 kind 已存在？"}
    Duplicate -->|是| FailDuplicate["抛出 duplicate_module_kind"]
    Duplicate -->|否| OffCheck{"mode 是否为 off？"}
    OffCheck -->|是| RequiredOff{"kind 是 hud 或 program？"}
    RequiredOff -->|是| FailRequired["抛出 required_module_off"]
    RequiredOff -->|否| SetNull["结果为 kind = null"]
    OffCheck -->|否| Match["按 moduleId 查找唯一模块"]
    Match --> KindMatch{"找到且 kind 一致？"}
    KindMatch -->|否| FailMissing["抛出 module_missing"]
    KindMatch -->|是| SetModule["结果为 kind = ModuleRecord"]
    SetNull --> EndCheck{"是否覆盖全部 MODULE_KINDS？"}
    SetModule --> EndCheck
    EndCheck -->|否| FailIncomplete["抛出 incomplete_preset"]
    EndCheck -->|是| Done(["返回 Map"])
    FailDuplicate --> EndFail(["失败"])
    FailRequired --> EndFail
    FailMissing --> EndFail
    FailIncomplete --> EndFail
```

**图表来源**
- [model.ts:220-245](file://packages/broadcast-config/src/model.ts#L220-L245)

### 暂停画面降级与显示快照

`assertSupportedHudModule` 只在 `kind === 'hud'`、`value.preset` 存在且 `pause.visual` 不属于 `HUD_PAUSE_VISUALS` 时抛出 `capability_unsupported`；它不修改数据，适合在执行前统一探测能力。

`fallbackHudPauseVisual` 针对 native renderer：若 pause visual 不受支持，则保持其余配置不变，把 `visual` 替换为 `legacy`，并返回 `unsupported_pause_visual` 原因；否则原样返回。这使其成为渲染前的“安全降级点”，而不是持久化层的改写点。

`ActiveBroadcastSnapshot` 保存活动播出的快照，包括 revision、sourcePreset、adjusted 标志、每个 kind 的 revision、原始模块 id 与 revision、resolved 三态值，以及 lock 中的 `resources` 与 `tools`。

`BroadcastDisplayConfig` 通过 `displayConfig` 从快照中生成只读展示视图，排除 camera 等不应进入公共输出的信息。

**本节来源**
- [model.ts:33-63](file://packages/broadcast-config/src/model.ts#L33-L63)
- [model.ts:162-190](file://packages/broadcast-config/src/model.ts#L162-L190)
- [model.ts:201-210](file://packages/broadcast-config/src/model.ts#L201-L210)

## 广播配置的 Zod 校验体系

### 基础 schema

| Schema | 作用 | 主要约束 |
|---|---|---|
| `resourceRefSchema` | 资源身份 | `id` 非空且不超过 256、`version` 不超过 128、`digest` 为 64 位小写十六进制 |
| `assetRefSchema` | 资产定位 | 嵌套 `resourceRefSchema`，`fileId` 非空且不超过 200 |
| `release` | MulNX 上游发布 | `repository` 固定为 `Co1Swet/MulNX_CS2`，正整数 `releaseId`、`assetId` |
| `track` | 可移植曲目 | 复用 music track 的 name/startMs/endMs/gain 形状，再添加 `entryId` 与 asset |
| `group` | 音乐分组 | 使用 protocol 的 group schema 扩展 tracks |
| `music` | 音乐模块 | `version` 为 `1` |
| `tool` | 采集工具 | upstream 或 developer-fork 判别联合 |
| `cameraSource` | 摄像机源 | `sourceName` 无斜杠、可打印 ASCII |
| `cameraMap` | 相机地图 | 删除 pack/openingSound，补充 source 与 openingSound |
| `camera` | 相机模块 | format/version/name/automaticEnabled/maps |
| `visualColor` | 色彩取值 | fixed 与 event 判别联合 |
| `nativeHud` | native HUD | preset/layout/theme/overlays/accent |
| `webHud` | web-hud | resource/profile/variant/panelValues/panelAssets |
| `scene` | program 场景 | builtin 或 declarative |
| `program` | 程序可视化 | scenes/tokens/assets |
| `origin` | 模块来源 | nullable |
| `module` | 模块主体 | hud/program/music/camera 判别联合 |

**本节来源**
- [validation.ts:10-75](file://packages/broadcast-config/src/validation.ts#L10-L75)
- [validation.ts:76-200](file://packages/broadcast-config/src/validation.ts#L76-L200)
- [validation.ts:201-207](file://packages/broadcast-config/src/validation.ts#L201-L207)

### music 的自定义 superRefine

`superRefine` 对每个 MUSIC_GROUP 执行两项检查：

1. **固定主题最多一首曲目**：当分组不是 `waiting` 也不是 `technical`，而 tracks 超过一条时，增加 `custom` 问题，路径指向 `groups[name].tracks`。
2. **条目标识重复**：同一组内所有 `entryId` 去重后长度必须等于原长度。
3. **全局曲目上限**：把所有分组的 tracks 序列化后再去重，若条目总数大于 128，则在根级别报告 `custom` 问题。

这意味着 `package_invalid` 之外的诊断可能表现为 zod 的 `custom` 错误，调用方应读取 `reason` 与错误消息。

**本节来源**
- [validation.ts:45-74](file://packages/broadcast-config/src/validation.ts#L45-L74)

### camera 的 map 去重与字节上限

camera 模块有两个 `.refine`：

1. `maps.map` 去重：使用 `Set(value.maps.map((map) => map.map)).size === value.maps.length` 判断重复地图名。
2. **256 KiB 上限**：把整个 camera 对象经 `JSON.stringify(value, null, 2)` 编码后计算字节数，超过 `256 * 1024` 即拒绝。

此限制属于 schema 层预算约束，与 broadcast-pack 的全局 total 预算互补：前者保护单个模块结构的膨胀，后者保护整个归档。

**本节来源**
- [validation.ts:89-108](file://packages/broadcast-config/src/validation.ts#L89-L108)

### nativeHud 引用一致性

nativeHud 首先运行 `.superRefine`：

- 尝试 `parseHudPreset(value.preset)` 与 `parseHudLayout(value.layout)`；任一步失败则增加 `HUD 配置无效` 的 `custom` 问题。
- 比较 `preset.layoutId !== layout.id` 或 `preset.themeId !== theme.id`，不一致则报告 `HUD 引用不一致`。

这两个条件确保“布局、主题、preset 三个结构化配置互相指称”，防止前端仅通过 zod 形状校验而提交无法解析的组合。

**本节来源**
- [validation.ts:124-146](file://packages/broadcast-config/src/validation.ts#L124-L146)

### 固定主题的视觉颜色强制格式

`visualColor` 的 discriminated union 规定：

- `source === 'fixed'` 时，`value` 必须匹配 `^#[0-9a-fA-F]{6}$`。
- `source === 'event'` 时，`fallback` 也必须匹配同样正则。

这就是文档中提到的“fixed visual 必须匹配 #RRGGBB”的来源。它不是字符串自由文本，而是严格的六字符十六进制颜色；任何带 alpha、短形式或非法字符的值都会在此处被拒绝。

**本节来源**
- [validation.ts:110-113](file://packages/broadcast-config/src/validation.ts#L110-L113)

### resolvedHudSchema 与解析器入口

`resolvedHudSchema` 区分 native 与 web-hud。native 分支会解出 overlays、accent、config，并对 `hudResolvedPresetSchema` 执行 `superRefine`；若 `parseHudResolvedPreset` 抛错，则附加 `HUD 快照无效`。`parseBroadcastConfigDocument` 最终会检查 modules 与 presets 的 id 唯一性，并对每个 preset 调用 `boundModules`。

**本节来源**
- [validation.ts:215-329](file://packages/broadcast-config/src/validation.ts#L215-L329)

## Pack Manifest 与严格解析

### PACK_LIMITS 的两个不同常量

| 位置 | 用途 |
|---|---|
| `manifest.ts` 中的 `PACK_LIMITS` | 包级 binary 层约束 |
| `model.ts` / `validation.ts` 中的相关预算 | 运行时配置或特定 payload 约束 |

`manifest.ts` 定义的常量如下：

| 键 | 含义 | 当前实现中的行为 |
|---|---|---|
| `manifest` | manifest.json 二进制大小预算 | 传入 `parseManifest` 时作为 `packJson` 的最大字节数 |
| `files` | manifests.modules/presets/dependencies/files 数量上限 | 各 z.array().max(PACK_LIMITS.files) |
| `file` | 单个普通文件的 bytes 上限 | 128 MiB |
| `total` | 归档总大小上限 | 归档初始长度、压缩总和与写入输出均受其限制 |

需要注意：`parseManifest` 内部还使用 `bytes.length > PACK_LIMITS.total` 判断总字节数的初步边界；而 `manifest.json` 的具体解压展开预算则由 `packJson` 的 limit 参数驱动。调用方可把两者理解为“先限总容量，再限清单解析容量”的两道门。

**本节来源**
- [manifest.ts:5-13](file://packages/broadcast-pack/src/manifest.ts#L5-L13)
- [manifest.ts:100-107](file://packages/broadcast-pack/src/manifest.ts#L100-L107)

### parsePackJson：禁用注释、尾逗号与非法 Unicode

`parsePackJson(bytes, limit)` 的行为顺序很关键：

1. 如果 `bytes.length > limit`，直接抛出 `package_budget_exceeded`。
2. 使用 `TextDecoder('utf-8', { fatal: true })` 解码；非法 UTF-8 将抛出错误。
3. 调用 `jsonc-parser.parseTree`，设置 `disallowComments: true` 与 `allowTrailingComma: false`。
4. 如果出现解析错误或未得到根节点，抛出 `package_invalid`。
5. 遍历 AST，用 `uniqueKeys` 检查对象属性不重复。
6. 检查所有对象 key 与 string value 都是合法的非代理 surrogate pair。
7. 最后执行 `JSON.parse(text)`，保证返回真实 JSON 对象。

这条链的意义是：即使下游代码没有启用 JSONC，也不会有任何隐藏的语法糖生效，哈希也不会受到注释和尾逗号影响。

**本节来源**
- [manifest.ts:108-123](file://packages/broadcast-pack/src/manifest.ts#L108-L123)

### manifestSchema 的结构与数量上限

`manifestSchema` 强制以下顶层字段：

| 字段 | 约束 |
|---|---|
| `format` | 必须为 `mizar.pack` |
| `formatVersion` | 必须为 `1` |
| `packageId` | UUID |
| `version` | SemVer 主版本、次版本、修订号正则 |
| `name` | 非空，不超过 256 |
| `author` | 不超过 256 |
| `description` | 可选，不超过 4096 |
| `defaultPreset` | 可选条目 id |
| `modules` | array，长度不超过 `files` 上限 |
| `presets` | array，每项含 entryId/schemaVersion/fileId |
| `dependencies` | alias/resource/delivery，长度不超过 `files` 上限 |
| `requirements.capability/major/required/usedBy` | usedBy 长度不超过 `files` 上限 |
| `files` | path/mediaType/bytes/sha256 |

其中 `file` object 本身为 `.strict()`，不接受任意多余字段；`delivery` 使用判别联合，`external` 与 `embedded` 各自只允许自己的字段。

**本节来源**
- [manifest.ts:14-96](file://packages/broadcast-pack/src/manifest.ts#L14-L96)

### parseManifest 的多项交叉验证

`parseManifest` 不只做 schema 校验，还会计算 canonical JSON 并做一系列互斥关系检查：

1. **paths 去重**：所有 `path` 转小写后必须唯一。
2. **file.id 去重**：文件 id 不能有重复。
3. **entries 去重**：modules 与 presets 的 `entryId` 去重后长度应相等。
4. **dependencies.alias 去重**。
5. **禁止 `$self` 出现在 dependencies.alias**：`$self` 只能代表本包。
6. **路径安全校验**：不允许反斜杠、Windows 保留字、相对路径片段、结尾点或空格，且任何 file.path 不得是 `manifest.json` 或其前缀目录。
7. **目录不含文件前缀冲突**：不存在 `a` 与 `a/b` 同时出现的情况。
8. **总 bytes 预算**：所有文件 `bytes` 累计不得超过 `PACK_LIMITS.total`。
9. **条目必须能查回 fileId**：modules 与 presets 的 `fileId` 必须存在于 files。
10. **embedded 依赖 archiveFileId 必须存在**：嵌入模式的依赖包必须在当前 manifest.files 中出现。
11. **requirements.usedBy 必须有效**：被依赖的 module/preset entryId 必须已在 manifest 中存在。
12. **defaultPreset 必须是实际存在的 preset**。
13. **返回 digest**：基于 canonical JSON 的 SHA-256，因此 JSON 文本差异不会影响二进制 ZIP 内容，但会影响包身份。

**本节来源**
- [manifest.ts:129-188](file://packages/broadcast-pack/src/manifest.ts#L129-L188)

### verifyFiles：路径、字节长度与 sha256 三重确认

`verifyFiles(manifest, files)` 的职责是“不授予信任”，只做双向核对：

1. `files.size` 必须等于 `manifest.files.length`。
2. 循环中对每个 manifest.file：
   - 使用 `file.path` 查询 `files.get`。
   - 长度必须等于 `file.bytes`。
   - 计算 SHA-256 必须等于 `file.sha256`。

任一失败都抛出 `package_invalid`。因此它非常适合用在已经通过 `readPackArchive` 拿到内存文件之后，作为“归档结构与磁盘字节完全一致”的最终断言。

**本节来源**
- [manifest.ts:190-207](file://packages/broadcast-pack/src/manifest.ts#L190-L207)

## ZIP32 二进制归档读写

### readPackArchive 的全量校验

`readPackArchive(zip)` 返回 `{ manifest, manifestBytes, files }`，在返回之前依次完成：

1. **归档长度边界**：最小 22 字节，最大 `PACK_LIMITS.total`。
2. **中心目录定位**：从末尾向前扫描，最多回溯 65557 字节寻找结束标记 `0x06054b50`。
3. **central directory header 完整性**：偏移必须落在压缩包尾部范围内，central offset + length 必须等于末尾，且 `comment_length` 必须为零。
4. **目录条项计数**：大于 0，不大于 `FILES + 1`，并与 header 中的 count 一致。
5. **central directory offset**：指向目录起始位置。
6. **逐项扫描**：
   - central header 必须以 `0x02014b50` 开头。
   - flags 只能通过白名单 `~0x808`，即最多允许外部属性位。
   - `method` 必须是 `0`（存储）或 `8`（ deflate ）。
   - extra field 头部长度必须为 0。
   - 外部属性高 16 位必须是 `0` 或 `0x8000`。
   - 名称、extra、comment 不越界。
   - 名称为 UTF-8，解码前后字节完全相等。
   - 如果设置了 UTF-8 标志，名称字节不能超过 127；否则全为 ASCII。
   - 忽略大小写的目录折叠去重，且不允许以 `/` 结尾的名称。
   - extra field 通过 `checkExtra` 检查 id 不越界、不支持的 id 必须丢弃。
   - 本地 head magic、flags、method、文件名长度必须与 central 一致。
   - local head 与 central 的数据区不得覆盖 central directory。
   - 名称字段再校验一次。
   - size ≤ compressed × 100 且 ≥ 1 KiB，防御异常膨胀导致的内存拒绝服务。
   - 根据 method 决定是否 inflate，且膨胀后长度必须等于 expected size。
   - CRC32 必须与 central header 中保持一致。
7. **范围排序**：收集每个条目 `[offset, start + compressed]` 后排序，并断言 ranges 不重叠、递增。
8. **cursor 收敛**：扫描结束时 cursor 必须等于 central directory 开始位置。
9. **manifest.json 提取**：缺失则拒绝。
10. **二次解析**：再执行 `parseManifest` 与 `verifyFiles`。

这意味着同一个 ZIP32 会被校验至少三次：ZIP 结构层、manifest schema 层、文件哈希层。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Archive as "readPackArchive"
    participant Parser as "parsePackJson"
    participant Manifest as "parseManifest"
    participant Verify as "verifyFiles"

    Caller->>Archive: 传入 Buffer
    Archive->>Archive: 检查总长度与中心目录定位
    Archive->>Archive: 校验 central directory 与条项计数
    Archive->>Archive: 逐项校验 flags/method/attributes
    Archive->>Archive: 解码名称并检查 UTF-8、去重、排序边界
    Archive->>Archive: inflate 后校验 bytes、CRC32、膨胀比率
    Archive->>Parser: 解析 manifest.json
    Parser->>Manifest: 解析并校验 cross-reference
    Manifest-->>Archive: manifest 与 digest
    Archive->>Verify: 核验 path/bytes/sha256
    Verify-->>Archive: 成功
    Archive-->>Caller: { manifest, manifestBytes, files }
```

**图表来源**
- [archive.ts:20-110](file://packages/broadcast-pack/src/archive.ts#L20-L110)

### 关键二进制规则

| 检查点 | 目的 |
|---|---|
| central directory 位于尾部 | 兼容 ZIP32 规范 |
| 仅接受 `method` 0 与 8 | 避免未知解压器 |
| attributes 高 16 位仅限 0 或 0x8000 | 防止意外 Unix/Windows 属性 |
| UTF-8 名称与字节等价 | 防止编码伪造 |
| 忽略大小写折叠去重 | 防御跨平台路径碰撞 |
| local 与 central head 一致性 | 阻止部分损坏归档 |
| 膨胀比不超限 | 防止解压放大导致内存耗尽 |
| CRC32 匹配 | 确认内容与元数据同步 |
| ranges 排序且不重叠 | 确保后续裁剪或随机访问安全 |

**本节来源**
- [archive.ts:34-110](file://packages/broadcast-pack/src/archive.ts#L34-L110)

### writePackArchive 的可确定性输出

`writePackArchive(manifestBytes, files)` 保证输出顺序稳定：

1. 先调用 `parseManifest(manifestBytes)`。
2. 再调用 `verifyFiles(manifest, files)`。
3. 条目顺序为 `[manifest.json, ...manifest.files]`。
4. 逐个写入本地头、文件名与数据；local 头使用 `0x800` 标志。
5. 中央目录写入相同的 checksum、长度与 `disk_offset`。
6. 追加 22 字节的 central directory 结束项。
7. 如果 `offset + centralBytes.length + end.length > PACK_LIMITS.total`，抛出 `package_budget_exceeded`。

由于 `manifest.files` 顺序来自 manifest 本身的数组顺序，并且每条记录的 path 已被 `parseManifest` 校验为非冲突路径，输出是一个确定性的 ZIP32 容器；对相同 manifest 与相同 files Map，写入流程也保持稳定。

```mermaid
flowchart TD
    Start(["writePackArchive"]) --> Parse["parseManifest"]
    Parse --> Verify["verifyFiles"]
    Verify --> BuildEntries["构建 entries：manifest.json + files"]
    BuildEntries --> WriteLocal["写 local header + name + data"]
    WriteLocal --> WriteCentral["写 central header"]
    WriteCentral --> Accumulate["累加 offset"]
    Accumulate --> More{"还有下一个条目？"}
    More -->|是| WriteLocal
    More -->|否| CheckTotal{"是否超出 PACK_LIMITS.total？"}
    CheckTotal -->|是| Budget["抛出 package_budget_exceeded"]
    CheckTotal -->|否| Finalize["追加 central directory 结尾项"]
    Finalize --> Return(["返回 Buffer"])
```

**图表来源**
- [archive.ts:112-162](file://packages/broadcast-pack/src/archive.ts#L112-L162)

**本节来源**
- [archive.ts:112-162](file://packages/broadcast-pack/src/archive.ts#L112-L162)

## 模块导出导入模板协议

### 模板与引用映射

`ExportReferences` 是导出期的引用转换器：

| 方法 | 输入 | 输出 |
|---|---|---|
| `asset` | `AssetRef` | `{ package, fileId }` |
| `resource` | `ResourceRef` | `{ package }` |
| `tool` | `MulnxToolRef` | `{ package }` |

`ImportReferences` 方向相反：

| 方法 | 输入 | 输出 |
|---|---|---|
| `asset` | `{ package, fileId }` | `AssetRef` |
| `resource` | `{ package }` | `ResourceRef` |
| `tool` | `{ package }` | `MulnxToolRef` |

`ModuleTemplate` 是包之间交换的最小稳定单元：`module`、`schemaVersion`、`name`、`value`。导出时把领域 payload 的引用字段转为 `package` 引用，导入时再转回资源或条目。

**本节来源**
- [modules.ts:8-27](file://packages/broadcast-pack/src/modules.ts#L8-L27)

### mapValue 的四类模板化规则

`mapValue(kind, value, convert)` 采用“只转换已知引用字段，其余透传”的策略：

| kind | 需要转换的字段 | 说明 |
|---|---|---|
| hud | renderer.resource、panelAssets | native 分支整块透传；web-hud 才转换 resource 和 panelAssets 记录 |
| program | scenes、assets | declarative scene 转换 resource；builtin scene 透传 |
| music | groups.tracks.asset | 递归 mapsRecord 并逐条转换 asset |
| camera | maps.source.acquisition、maps.openingSound | 打开音轨是可空的 PortableTrack |

`templateRef(value, asset)` 对 `{ package }` 或 `{ package, fileId }` 进行严格检查：

- object 键数量必须正好是 1 或 2。
- `package` 必须是 `\$self` 或符合 `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`。
- 如果是 asset，`fileId` 还必须满足文件名安全规则。

**本节来源**
- [modules.ts:28-114](file://packages/broadcast-pack/src/modules.ts#L28-L114)

### exportModule

`exportModule(input, refs)` 的流程为：

1. 使用 `parseModuleRecord(input)` 得到领域类型。
2. 构造 `convert`：asset → `{ package, fileId }`，resource/tool → `{ package }`。
3. 对 `value` 调用 `mapValue`，只改变受支持的引用字段。
4. 返回 `{ module, schemaVersion, name, value }`。

这意味着导出后的 value 仍可能是裸对象；具体的字段合法性仍需由 `importModule` 之后的 zod 校验保证。

**本节来源**
- [modules.ts:116-132](file://packages/broadcast-pack/src/modules.ts#L116-L132)

### importModule

`importModule(template, refs, identity)` 的流程为：

1. 使用 zod 严格校验 `module/moduleKind`、`schemaVersion`、`name`、`value`。
2. 构造反向 `convert`。
3. 把 `{ ...identity, kind, schemaVersion, name, value }` 交给 `parseModuleRecord`。
4. `identity.origin` 会被写入新模块的 `ModuleRecord.origin`。

`randomUUID` 负责：

- 模块 id
- 模块 revision
- 若导出到新的 preset binding，还需重新分配 HUD layout/theme/preset 的内部 id

这样旧包中的 id 不会污染新环境的实例，而 `origin` 仍能指出模块最初来自哪个资源包的哪个条目。

```mermaid
flowchart LR
    Input["ModuleRecord"] --> Export["exportModule"]
    Export --> Template["ModuleTemplate"]
    Template --> Import["importModule"]
    Import --> NewRecord["新 ModuleRecord"]
    Identity["{ id, revision, origin }"] --> Import
    Refs["ImportReferences"] --> Import
    Import --> Validate["parseModuleRecord"]
    Validate --> Ready["可用领域模块"]
```

**图表来源**
- [modules.ts:134-172](file://packages/broadcast-pack/src/modules.ts#L134-L172)

**本节来源**
- [modules.ts:116-172](file://packages/broadcast-pack/src/modules.ts#L116-L172)

## 草稿分析与批量准备

### PackDraftInput

`PackDraftInput` 包含：

| 字段 | 含义 |
|---|---|
| `manifestBytes` | 待分析的包清单二进制 |
| `files` | 已按 path 索引的文件映射 |
| `source` | 期望的 `ResourceRef` |
| `refs` | 资产、资源、工具引用转换器 |
| `supports(capability, major)` | 当前进程能力判定 |
| `selection` | 可选的模块与方案选择集 |

**本节来源**
- [drafts.ts:52-63](file://packages/broadcast-pack/src/drafts.ts#L52-L63)

### envelope 先行验证

`analyzePackDrafts` 在进入每个模块分析前先执行：

1. 调用 `parseManifest(input.manifestBytes)`。
2. 调用 `verifyFiles(manifest, input.files)`。
3. 如果 `source.digest !== manifest.digest || source.version !== manifest.version`，立即抛出 `package_identity_mismatch`。

此后才会建立 `fileById`、`dependency`、`read` 等方法。`read(fileId)` 要求：

- fileId 能在 manifest.files 中找到；
- 对应 `files.get(path)` 存在；
- mediaType 为 `application/json`；
- 文件大小不超过 256 KiB。

任一失败抛出 `package_invalid`。

**本节来源**
- [drafts.ts:66-92](file://packages/broadcast-pack/src/drafts.ts#L66-L92)

### PackEntryStatus 分类策略

`failure(error)` 把底层错误映射成用户可见的分类：

| 原始错误 | 结果 status | reason |
|---|---|---|
| `package_budget_exceeded` | 直接向上抛出 | 不做降级 |
| `capability_unsupported` | `unsupported` | capability_unsupported |
| `dependency_missing` | `dependency_missing` | dependency_missing |
| `resource_missing` | `dependency_missing` | resource_missing |
| 其他 Error 或包装对象 | `invalid` | package_invalid |

这表明 `dependency_missing` 与 `resource_missing` 都被视为“外部依赖不完整”，不适合继续准备。

**本节来源**
- [drafts.ts:96-110](file://packages/broadcast-pack/src/drafts.ts#L96-L110)

### 模块解析与 $self 引用检查

对于每个 manifest.module：

1. 读取 manifest 中的 json 文件。
2. 解析顶部模板：module/moduleKind、schemaVersion、name、value。
3. 校验 `parsed.module === entry.module` 与 `parsed.schemaVersion === entry.schemaVersion`。
4. 若需求未被 `supports(capability, major)` 满足，抛出 `capability_unsupported`。
5. `$self` 引用代表当前包。
6. 其它别名必须来自 `manifest.dependencies`。
7. 嵌入式的 `delivery.kind === 'embedded'` 在当前分析逻辑中被判为 `capability_unsupported`。
8. 通过 `input.refs` 把模板引用解析为真实资源。
9. 如果使用 `$self`，要求本地 `fileById` 中存在该 fileId，否则报 `resource_missing`。
10. 调用方 refs 返回的资源必须与预期 `expected ResourceRef` 相等，否则报 `package_identity_mismatch`。
11. 调用 `importModule` 时使用新 uuid 作为 id 和 revision，并把 `origin: { resource: source, entryId }` 写回。

**本节来源**
- [drafts.ts:128-198](file://packages/broadcast-pack/src/drafts.ts#L128-L198)

### prepare(selection) 的克隆与绑定产出

`prepare(selection)` 的契约如下：

1. 默认选中所有 modules 与 presets。
2. selection 必须无重复、且每个 id 都必须存在于 manifest。
3. 不合法的 selection 抛出 `invalid_selection`。
4. 对每个选中的 preset，创建带新 id/revision 的新 BroadcastPreset；`bindings` 中 `mode === 'off'` 保持不变，`use` 绑定指向新生成的模块 id。
5. 每次克隆都把模块 id、revision 与 native HUD 的 layout/theme/preset id 替换为新 uuid。
6. 调用 `boundModules` 保证绑定图完整。
7. 返回 `DraftBatch`，包含 `source`、`modules`、`presets`、`moduleEntries` 与 `presetEntries`。

```mermaid
flowchart TD
    Start(["prepare(selection)"]) --> Default{"是否有 selection？"}
    Default -->|否| All["默认选中全部模块与预设"]
    Default -->|是| Validate["校验 id 唯一性和存在性"]
    Validate --> Valid{"选择合法？"}
    Valid -->|否| SelectionError["抛出 invalid_selection"]
    Valid -->|是| ClonePresets["克隆 preset 并重建 bindings"]
    ClonePresets --> ReplaceIds["替换 id、revision 与 HUD 内 id"]
    ReplaceIds --> Bound["boundModules"]
    Bound --> SelectedModules["补选独立模块"]
    SelectedModules --> Return(["返回 DraftBatch"])
```

**图表来源**
- [drafts.ts:201-274](file://packages/broadcast-pack/src/drafts.ts#L201-L274)

**本节来源**
- [drafts.ts:199-283](file://packages/broadcast-pack/src/drafts.ts#L199-L283)

## 调用方错误处理与安全约定

### 各错误对应的处理建议

| 错误 | 发生位置 | 推荐处理方式 |
|---|---|---|
| `package_identity_mismatch` | draft envelope 验证、asset/resource tool 解析 | 停止使用该包，提示用户包身份与预期资源不符；不要静默替换 `source` |
| `capability_unsupported` | HUD pause visual、requirement 检查、embedded delivery、未知 module kind | 向用户报告功能缺失，而非自动降级隐藏的问题；可在 UI 中列出具体 capability |
| `dependency_missing` | 缺失依赖别名、embedded 依赖未实现 | 提示“包依赖不完整”，并列出缺失的 alias |
| `resource_missing` | `$self` 引用中 `fileId` 不存在于当前 manifest | 提示“包内条目缺失”，不建议跳过该条目继续使用 |
| `package_budget_exceeded` | manifest 过大、total 溢出、inflate 放大超限 | 明确终止解析，避免无限缓冲；可用于埋点上报大体积包 |
| `package_invalid` | JSON 语法、重复键、非法 Unicode、路径非法、sha256/length 不匹配、schema 不合法 | 整体拒绝；若处于草稿模式，则归类为 `invalid` |
| `duplicate_id` | config document 中 module/preset/unbound layout/theme | 提示用户清理重复资源 |
| `module_missing` | boundModules 找不到模块 | 提示“模块绑定失效” |
| `duplicate_module_kind` | preset 绑定重复 kind | 提示“同一类别被多次绑定” |
| `required_module_off` | hud/program 被关闭 | 提示该类别不可关闭 |
| `incomplete_preset` | preset 绑定缺种类 | 提示“预设未配置完整模块” |
| `revision_conflict` | preset、module revision 不一致 | 提示并发编辑冲突或缓存过期 |
| `preset_missing` | preset id 未找到 | 提示“所选方案不存在” |

### 常见错误用法

| 错误做法 | 风险 | 正确做法 |
|---|---|---|
| 直接把未经验证的外部 ZIP 交给 `parseManifest` | 跳过 ZIP 结构校验、CRC、膨胀比与路径安全检查 | 先用 `readPackArchive`，或至少确保 ZIP 经过边界与 budget 限制 |
| 假设所有 `module.kind` 都受支持 | 未知 kind 可能绕过模块解析，或在 import 后产生无法识别的 payload | 先通过 `supports` 与草稿分析，过滤 unsupported 与 invalid |
| 使用已缓存 manifest 而跳过 `verifyFiles` | hash 可能只反映磁盘上次写入时刻 | 只要文件来源可变，就应对同一份 `files` Map 重新执行 `verifyFiles` |
| 把磁盘临时目录当作可信归档 | 目录枚举不校验 zip 结构 | 只接受 ZIP 缓冲区，并用 `PACK_LIMITS.total` 约束读取尺寸 |
| 依赖外部 `$self` 以外的包但未检查 delivery | `dependency_missing` 或 `package_identity_mismatch` 可能暴露给上层 | 明确区分 `$self`、`external`、`embedded` 三类来源 |
| 认为 `module.id` 可直接跨包复用 | `importModule` 总是生成新 id 与 revision | 如需追踪来源，使用 `origin` 字段 |
| 把 `moduleRevisions` 当作永久的 module.id 索引 | revision 会随活动快照变化 | 使用 `sourceModuleIds` 与 `sourceModuleRevisions` 做历史关联 |

**本节来源**
- [archive.ts:20-110](file://packages/broadcast-pack/src/archive.ts#L20-L110)
- [manifest.ts:108-188](file://packages/broadcast-pack/src/manifest.ts#L108-L188)
- [drafts.ts:96-198](file://packages/broadcast-pack/src/drafts.ts#L96-L198)
- [model.ts:220-245](file://packages/broadcast-config/src/model.ts#L220-L245)

## OBS 与 Output 集成加载顺序

在 `apps/companion/output` 或 OBS 集成场景中，Broadcast Pack 通常作为“导入/导出数据载体”。推荐的加载流程如下：

1. **接收外部 ZIP32**：限制最大字节数，优先放入内存有限制的环境中处理。
2. **使用 `readPackArchive`**：恢复 `{ manifest, manifestBytes, files }`，一次性完成 ZIP32、manifest 与文件哈希验证。
3. **用 `source` 校验包身份**：调用方持有的 `ResourceRef` 必须与 `manifest.digest` 与 `manifest.version` 一致，否则抛出 `package_identity_mismatch`。
4. **调用 `analyzePackDrafts`**：获取 `entries` 与 `prepare`，不立即执行设备侧改动。
5. **展示 `PackEntryAnalysis`**：
   - `ready`：可加入导出集。
   - `dependency_missing`：提示包依赖不完整。
   - `unsupported`：提示当前进程能力不足。
   - `invalid`：提示包结构或内容非法。
6. **让用户选择 modules 与 presets**。
7. **调用 `prepare(selection)`**：
   - 获得 `DraftBatch.modules` 与 `result.preset`。
   - 所有 id 与 revision 已重新生成。
   - HUD layout/theme/preset 内部 id 也已被替换。
   - `origin` 保留原来的 `{ resource, entryId }`。
8. **交由 resolver 或 output layer 执行**：
   - HUD：在渲染前使用 `assertSupportedHudModule` 或 `fallbackHudPauseVisual`。
   - Program/Music/Camera：通过 `ActiveBroadcastSnapshot.resolved` 注入。
9. **写入 `BroadcastDisplayConfig`**：对外展示时使用 `displayConfig`，避免传播 camera 或 audio 私有数据。

```mermaid
sequenceDiagram
    participant User as "用户或调度器"
    participant Pack as "broadcast-pack"
    participant Analysis as "analyzePackDrafts"
    participant Batch as "prepare"
    participant Runtime as "output/OBS 集成"

    User->>Pack: readPackArchive(zip)
    Pack-->>User: { manifest, manifestBytes, files }
    User->>Analysis: analyzePackDrafts
    Analysis-->>User: entries 与 prepare
    User->>Analysis: prepare(selection)
    Analysis-->>User: DraftBatch
    User->>Runtime: 注入 resolved modules
    Runtime->>Runtime: assertSupportedHudModule
    Runtime->>Runtime: displayConfig(snapshot)
    Runtime-->>User: BroadcastDisplayConfig
```

**图表来源**
- [archive.ts:34-110](file://packages/broadcast-pack/src/archive.ts#L34-L110)
- [drafts.ts:66-274](file://packages/broadcast-pack/src/drafts.ts#L66-L274)
- [model.ts:201-210](file://packages/broadcast-config/src/model.ts#L201-L210)

**安全约定总结**

- 外部 ZIP 永远先过 `readPackArchive`，不假定 manifest 可以直接解码。
- `source` 与 manifest 身份必须同时匹配。
- 草稿阶段只做分析和 clone，不触发播放、OBS 或捕获命令。
- 所有 id/revision 在导入后必须重写；仅用 `origin` 保留溯源。
- `capability_unsupported` 必须明确暴露给用户，不静默降级关键模块。
- 对外输出使用 `BroadcastDisplayConfig`，不传播 camera/audio 私有数据。

## 结论

Broadcast Config 与 Broadcast Pack 通过四层契约把“运行时模块图”与“磁盘二进制包”解耦：

1. `model.ts` 定义模块种类、payload 映射、绑定图与活动快照；`boundModules` 通过 kind 完整性保证每个演出都有四类稳定的模块槽。
2. `validation.ts` 用 zod 把 HUD 颜色、引用一致性、camera 去重、256 KiB 与 128 条目等语义变成可诊断的错误。
3. `manifest.ts` 限定 mizar.pack 的 JSON 语法、SemVer、资源表、依赖、需求与路径空间，并计算与包身份无关的 canonical digest。
4. `archive.ts` 对 ZIP32 做从中心目录到本地头、extra field、膨胀比、CRC32 与排序的全量校验，并把 `readPackArchive` 返回值拆成可进一步验证的结构。
5. `modules.ts` 与 `drafts.ts` 通过 `ModuleTemplate`、`$self` 与外部依赖三种引用、`randomUUID` 重写、`origin` 保留和 `DraftBatch` 输出，使包可以在不同环境中安全复用。

对调用方而言，最重要的三条约束是：**外部 ZIP 必须经过 `readPackArchive`**；**包身份必须与预期 ResourceRef 完全一致**；**能力缺失或依赖缺失应暴露为用户可见的错误，而不应该被隐式转换为可用状态**。

[No sources needed since this section summarizes without analyzing specific files]