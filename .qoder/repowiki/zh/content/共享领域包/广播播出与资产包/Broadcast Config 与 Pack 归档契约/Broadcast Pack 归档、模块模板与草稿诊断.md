# Broadcast Pack 归档、模块模板与草稿诊断

<cite>
**本文档引用的文件**
- [manifest.ts](file://packages/broadcast-pack/src/manifest.ts)
- [archive.ts](file://packages/broadcast-pack/src/archive.ts)
- [modules.ts](file://packages/broadcast-pack/src/modules.ts)
- [drafts.ts](file://packages/broadcast-pack/src/drafts.ts)
- [index.ts](file://packages/broadcast-pack/src/index.ts)
- [package.json](file://packages/broadcast-pack/package.json)
- [README.md](file://packages/broadcast-pack/README.md)
- [model.ts](file://packages/broadcast-config/src/model.ts)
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
9. [结论](#结论)
10. [附录：API 契约速查](#附录api-契约速查)

## 简介

`@mizar/broadcast-pack` 是一个私有（`private: true`）的 TypeScript 包，负责广播预设（Broadcast Preset）包合同的**解析与验证**。它的职责边界非常明确：

- 校验 `mizar.pack` v1 清单（manifest）结构；
- 验证调用方传入的字节数组，确保文件数量、长度、类型哈希与清单一致；
- 在内存中读取 ZIP32 归档结构，不做路径解压、不授予内容授权、不安装任何配置；
- 把受信任的打包产物转为可复用的模块模板与方案草稿；
- 通过 `prepare(selection)` 生成独立的 `DraftBatch`，每个选中条目拥有全新的 `id` / `revision`，并回写 `origin`。

包的对外入口仅暴露 `parseManifest`、`verifyFiles`、`readPackArchive`、`writePackArchive`、模块模板导出/导入接口，以及草稿诊断与准备流程，详见 [index.ts](file://packages/broadcast-pack/src/index.ts)。其构建脚本为 `tsc -p tsconfig.json`，运行时依赖 `jsonc-parser`、`zod` 与工作空间内的 `@mizar/broadcast-config`。

本档面向两类读者：需要理解“从 JSON 清单走到二进制 ZIP32 归档”的完整数据流的一线开发者，以及需要在 `apps/companion/output` 或 OBS 集成场景下安全加载广播预设的集成者。文档按“受限 JSON → 清单验证 → 文件完整性 → ZIP32 读写 → 模板化导入导出 → 草稿诊断与准备”的顺序逐层展开，并在每一类 API 处列出**入参、出参与可能抛出的错误**。

## 项目结构

broadcast-pack 包采用“单职责小文件 + 单一聚合出口”的组织方式：

```mermaid
graph TB
    subgraph "packages/broadcast-pack"
        IDX["src/index.js<br/>聚合出口"]
        MAN["src/manifest.ts<br/>PACK_LIMITS + parseManifest + verifyFiles"]
        ARC["src/archive.ts<br/>readPackArchive + writePackArchive"]
        MOD["src/modules.ts<br/>ExportReferences + ImportReferences<br/>exportModule + importModule"]
        DFT["src/drafts.ts<br/>analyzePackDrafts + preparePackDrafts<br/>PackEntryStatus"]
    end

    subgraph "外部依赖"
        BCFG["@mizar/broadcast-config<br/>ModuleKind / parseModuleRecord / boundModules"]
        ZOD["zod"]
        JCP["jsonc-parser"]
    end

    IDX --> MAN
    IDX --> ARC
    IDX --> MOD
    IDX --> DFT

    ARC --> MAN
    DFT --> MAN
    DFT --> MOD
    MOD --> BCFG
    MAN --> ZOD
    MAN --> JCP
```

**图示来源**
- [index.ts:1-4](file://packages/broadcast-pack/src/index.ts#L1-L4)
- [manifest.ts:1-207](file://packages/broadcast-pack/src/manifest.ts#L1-L207)
- [archive.ts:1-162](file://packages/broadcast-pack/src/archive.ts#L1-L162)
- [modules.ts:1-172](file://packages/broadcast-pack/src/modules.ts#L1-L172)
- [drafts.ts:1-283](file://packages/broadcast-pack/src/drafts.ts#L1-L283)

各文件职责对照：

| 文件 | 主要导出 | 职责定位 |
| --- | --- | --- |
| [manifest.ts](file://packages/broadcast-pack/src/manifest.ts) | `PACK_LIMITS`、`parseManifest`、`verifyFiles` | 清单结构校验、JSONC 严格解析、SHA-256 摘要、文件完整性交叉校验 |
| [archive.ts](file://packages/broadcast-pack/src/archive.ts) | `readPackArchive`、`writePackArchive` | ZIP32 中央目录定位、膨胀限制与 CRC 检查；确定性写入 |
| [modules.ts](file://packages/broadcast-pack/src/modules.ts) | `exportModule`、`importModule` | 资产/资源/工具引用在模板与真实模块间的双向映射 |
| [drafts.ts](file://packages/broadcast-pack/src/drafts.ts) | `analyzePackDrafts`、`preparePackDrafts`、`PackDraftInput` | 信封先行验证、逐项诊断、基于 selection 生成独立草案批次 |
| [index.ts](file://packages/broadcast-pack/src/index.ts) | 全部公开 API | 统一再导出 |
| [model.ts](file://packages/broadcast-config/src/model.ts) | `ResourceRef`、`AssetRef`、`ModuleKind` 等 | 由该包复用但不由该包定义的领域模型 |

**章节来源**
- [index.ts:1-4](file://packages/broadcast-pack/src/index.ts#L1-L4)
- [package.json:1-27](file://packages/broadcast-pack/package.json#L1-L27)
- [README.md:1-7](file://packages/broadcast-pack/README.md#L1-L7)

## 核心组件

### 限额常量对比：`PACK_LIMITS` 的两处存在

`pack-limit` 主题下的第一个易混淆点是 **`PACK_LIMITS` 定义的位置与语义差异**。

1. **本包的实际运行时阈值**——位于 [manifest.ts:1-8](file://packages/broadcast-pack/src/manifest.ts#L1-L8)，导出为 `const PACK_LIMITS = { manifest: 256 * 1024, files: 4095, file: 128 * 1024 * 1024, total: 512 * 1024 * 1024 } as const`。它被 `parsePackJson`、`parseManifest`、`readPackArchive` 与 `writePackArchive` 共同使用，是**唯一生效的边界**。
2. **`broadcast-config` 中的 `PACK_LIMITS`**——[model.ts](file://packages/broadcast-config/src/model.ts) 并未重新导出该对象，本包也未 `import` 它。因此它是 `@mizar/broadcast-config` 包内用于其他用途的常数，**不是本包运行时对 ZIP 与清单的大小门槛**。调用方若误把两处当作同一值，可能在本包拒绝后产生“为何没走另一条限流路径”的困惑。

关键区别总结：

| 维度 | `manifest.ts` 中的 `PACK_LIMITS` | `broadcast-config` model.ts 中的 `PACK_LIMITS` |
| --- | --- | --- |
| 是否被本包使用 | 是 | 否 |
| 约束范围 | 清单字节、文件条目数、单个文件、ZIP 总大小 | 本包未消费 |
| 超限错误 | `package_budget_exceeded` | 不适用 |
| 是否影响归档写入 | 是 | 否 |

**章节来源**
- [manifest.ts:1-8](file://packages/broadcast-pack/src/manifest.ts#L1-L8)
- [archive.ts:1-5](file://packages/broadcast-pack/src/archive.ts#L1-L5)
- [model.ts:1-40](file://packages/broadcast-config/src/model.ts#L1-L40)

### 受信任 JSON 清单与严格解码

`parsePackJson(bytes, limit)` 是整套清单处理的“前置关卡”，只做三件事：

- **字节长度限额**：`bytes.length > limit` 时立即抛出 `package_budget_exceeded`。
- **utf-8 fatal 解码**：`new TextDecoder('utf-8', { fatal: true })`，遇到非法 UTF-8 序列直接抛错，防止垃圾字节进入后续 JSON 解析。
- **jsonc-parser 严格模式**：`disallowComments: true` 与 `allowTrailingComma: false` 确保注释与尾随逗号一律拒绝，返回的 `tree` 为空或带 `errors` 时抛出 `package_invalid`。
- **唯一键校验**：`uniqueKeys(tree)` 递归遍历 jsonc AST，对对象键调用 `validString(key)` 并检测重复；对字符串节点自身也做同样的非代理字符集校验。任意一处失败即抛 `package_invalid`。
- **最终产出**：`JSON.parse(text)` 返回原生 JS 对象，供 schema 校验使用。注意这里使用的是**文本副本而非原始字节**，保证后续散列与 ZIP 编码无关。

配套的辅助函数包括：

| 函数 | 行为 | 失败原因 |
| --- | --- | --- |
| `validString(value)` | 用正则拦截孤立的高位/低位代理项 | `package_invalid` |
| `uniqueKeys(node)` | 递归发现重复键与非法 Unicode 键 | `package_invalid` |
| `canonical(value)` | 生成与排序后的稳定键序的规范化串 | 不可序列化类型抛 `package_invalid` |
| `safePath(path)` | 放行 ASCII 控制符区间、排除 `\ : < > " | ? *`、`.`、`..`、尾部点号/空格及 Windows 保留设备名 | 视为非法路径 |
| `unique(values)` | Set 去重判断 | 无（纯函数） |

**入参**：`bytes: Uint8Array`、`limit: number`  
**出参**：`unknown`（解析后的 JSON 对象）  
**可能抛出的错误**：`package_budget_exceeded`、`package_invalid`

**章节来源**
- [manifest.ts:25-90](file://packages/broadcast-pack/src/manifest.ts#L25-L90)
- [manifest.ts:170-185](file://packages/broadcast-pack/src/manifest.ts#L170-L185)

### 清单 Schema 与 `parseManifest`

`parseManifest(bytes)` 先调用 `parsePackJson`，再用 `manifestSchema` 做一次 Zod 强校验，随后执行额外的跨字段一致性断言。

`manifestSchema` 的关键约束如下：

| 字段 | 约束 | 说明 |
| --- | --- | --- |
| `format` | `z.literal('mizar.pack')` | 必须精确等于 `'mizar.pack'` |
| `formatVersion` | `z.literal(1)` | 当前仅支持 v1 |
| `packageId` | `z.string().uuid()` | UUID 格式的包标识 |
| `version` | SemVer 正则 + `max(128)` | 形如 `major.minor.patch[-prerelease][+build]`，且 major/minor/patch 均不允许前导零 |
| `name` | `min(1).max(256)` | 必填 |
| `author` | `max(256)` | 可选 |
| `description` | `optional()` | 最大 4096 |
| `defaultPreset` | `id.optional()` | 指向 presets 中的一个 entryId |
| `modules` | 数组，`max(PACK_LIMITS.files)` | 每项含 `entryId`、`module`、`schemaVersion`（正整数）、`fileId`、`required`（布尔） |
| `presets` | 数组，`max(PACK_LIMITS.files)` | 每项含 `entryId`、`schemaVersion: z.literal(1)`、`fileId` |
| `dependencies` | 数组，`max(PACK_LIMITS.files)` | `alias`、`resource`、`delivery` |
| `requirements` | 数组，`max(PACK_LIMITS.files)` | 每项含 `capability`、`major`、`required`、`usedBy`（`max(PACK_LIMITS.files)`） |
| `files` | 数组，`max(PACK_LIMITS.files)` | 每项含 `id`、`path`、`mediaType`、`bytes`、`sha256` |

`dependency.delivery` 是联合判别字段：`kind === 'external'` 表示引用外部依赖包，`kind === 'embedded'` 要求额外提供 `archiveFileId` 与 `format`，其中 `format` 仅限 `'mizar.pack.v1'` 或 `'lhm-cs2-zip'`。

`parseManifest` 在 schema 之后还做了大量交叉断言，任一失败即抛 `package_invalid`：

- `files.id` 全局唯一；
- `files.path` 归一化后全局唯一；
- `modules` 与 `presets` 的 `entryId` 全局唯一；
- `dependencies.alias` 全局唯一；
- 禁止 `alias === '$self'`（`$self` 是内部占位，不应出现在清单的 dependencies 中）；
- 每个文件的 `path` 必须通过 `safePath`，且不等于 `manifest.json`、不以 `manifest.json/` 开头；
- `paths` 不能互相成为前缀（防止子路径穿透父路径目录）；
- `files[*].bytes` 之和不大于 `PACK_LIMITS.total`；
- 每个 `module.preset.fileId` 都必须在 `files` 中出现；
- 所有 `delivery.kind === 'embedded'` 的 `archiveFileId` 都必须在 `files` 中出现；
- `requirements[*].usedBy` 中每项必须是某 module/preset 的 `entryId`；
- 若定义了 `defaultPreset`，则必须存在于 `presets` 中。

最终返回 `{ manifest, digest }`，其中 `digest` 是**规范化 JSON 文本的 SHA-256**（十六进制），而非 ZIP 字节流的哈希。这正是设计要点：包签名只绑定声明式内容，不受压缩器输出差异影响。

**入参**：`bytes: Uint8Array`（`manifest.json` 的字节）  
**出参**：`{ manifest: PackManifestV1; digest: string }`  
**可能抛出的错误**：`package_budget_exceeded`、`package_invalid`

**章节来源**
- [manifest.ts:9-70](file://packages/broadcast-pack/src/manifest.ts#L9-L70)
- [manifest.ts:187-203](file://packages/broadcast-pack/src/manifest.ts#L187-L203)

### `verifyFiles`：不授权安装的完整性检查

`verifyFiles(manifest, files)` 的职责被源码注释明确界定为 **“this does not authorize or install a package”**——它只是对已经受 Bounds 约束的文件成员做二次校验，不替代更高层的信任边界。

其逻辑分为两步：

1. **计数一致**：`files.size !== manifest.files.length` 抛 `package_invalid`，防止多余或缺少的文件成员混入。
2. **逐条比对**：对 `manifest.files` 中的每一项，在 `files` Map 中查找 `path`，然后同时校验三条信息：
   - 值存在且非空（`!bytes` 抛 `package_invalid`）；
   - `bytes.byteLength === file.bytes`（体积相等）；
   - `createHash('sha256').update(bytes).digest('hex') === file.sha256`（哈希相等）。

注意：**`files` Map 的 key 使用的是清单中原始的 `path`（包含大小写）**，而前面的 `parseManifest` 只对路径做了 `toLowerCase()` 去重判断。这意味着在同一份清单内出现大小写不同的 path 仍会通过 `parseManifest`（因为比较的是归一化后的集合），但在 `verifyFiles` 中以原样作为 Map key 查询时，只能匹配到一个。这一点应在测试中覆盖到。

**入参**：`manifest: PackManifestV1`、`files: ReadonlyMap<string, Uint8Array>`  
**出参**：`void`  
**可能抛出的错误**：`package_invalid`

**章节来源**
- [manifest.ts:205-207](file://packages/broadcast-pack/src/manifest.ts#L205-L207)
- [README.md:3-7](file://packages/broadcast-pack/README.md#L3-L7)

### ZIP32 读取：`readPackArchive`

`readPackArchive(zip: Buffer)` 的目标是“**在内存中定位清单、验证结构、不解压路径、不授予内容授权**”。

整体流程可分为若干阶段，任一阶段失败均通过 `requireArchive` 或显式 `throw new Error('package_invalid')` 中止：

1. **压缩包外形**：`zip.length >= 22 && zip.length <= PACK_LIMITS.total`；否则抛错或预算超限。
2. **中央目录结束记录（EOCD）定位**：从 `zip.length - 22` 起向前线性扫描最多 65557 字节，寻找魔数 `0x06054b50`，并用 `end + 22 + zip.readUInt16LE(end + 20) === zip.length` 与 `readUInt32LE(end + 4) === 0` 双重校验 EOCD 完整性。
3. **条目计数一致性**：`count > 0 && count <= PACK_LIMITS.files + 1`、`count === readUInt16LE(end + 8)`、`cursor + readUInt32LE(end + 12) === end`，确认目录起始偏移与中央目录长度对齐。
4. **逐条中央目录项（Central Directory Entry）**，循环 `i in [0, count)`：
   - 魔数 `0x02014b50`；
   - 标志位过滤 `!(flags & ~0x808)`，只允许 `0x00` 与 `0x0808` 两档；
   - 压缩方式 `[0, 8].includes(method)`，即仅存储（Stored）或 zlib inflate；
   - extra field 长度为 0；
   - 属性高位 `[0, 0x8000].includes((attr >>> 16) & 0xf000)`，排除 Unix 权限位；
   - local header 偏移不超过中央目录起始；
   - **名称三重校验**：UTF-8 往返相等、若非 UTF-8 标志则必须全 ASCII、`folded` 集合已见同名项则抛错、以 `/` 结尾则抛错。
   - 调用 `checkExtra` 遍历 local header 的 extra field，要求 id 不为 `0x7075` 且范围不越界。
   - 膨胀比率校验：`size <= Math.max(1024 * 1024, compressed * 100)`；
   - 本地头魔数、flags、method、nameSize 对应上；
   - `start + compressed <= directoryStart`（数据区不得侵入中央目录）；
   - `total += size` 累加后检查 `total <= PACK_LIMITS.total`，并对 `manifest.json` 单独应用 `PACK_LIMITS.manifest` 限制；
   - 若 method === 8，调用 `inflateRaw(packed, { maxOutputLength: Math.max(1, size) })` 做膨胀并校验结果长度；
   - CRC32 校验 `crc32(bytes) === readUInt32LE(cursor + 16)`。
5. **重叠保护**：将所有数据区间按 `offset` 排序后，校验每段与前一段末尾相接或分离，确保没有重复写入。
6. **提取清单并委派校验**：从 entries 取出 `manifest.json`，删去后交由 `parseManifest` 与 `verifyFiles` 完成清单级与文件级一致性检查。

返回值形如 `{ manifest, manifestBytes, files, digest }`，其中 `files` 是 `Map<string, Uint8Array>`，key 为文件名、value 为已膨胀字节。

**入参**：`zip: Buffer`  
**出参**：`Promise<{ manifest: PackManifestV1; manifestBytes: Buffer; files: Map<string, Uint8Array>; digest: string }>`  
**可能抛出的错误**：`package_identity_mismatch`（由上层调用）、`package_budget_exceeded`、`package_invalid`

```mermaid
flowchart TD
    Start(["readPackArchive(zip)"]) --> SizeCheck["校验长度在 [22, PACK_LIMITS.total]"]
    SizeCheck --> LocateEOCD["从末尾向前线性搜索中央目录结束标记"]
    LocateEOCD --> ValidateEOCD{"EOCD 魔数与尾部偏移匹配?"}
    ValidateEOCD -->|否| Invalid["抛出 package_invalid"]
    ValidateEOCD -->|是| CountOK{"count 在 (0, files+1] 且偏移对齐?"}
    CountOK -->|否| Invalid
    CountOK --> Loop["逐项读取中央目录头"]
    Loop --> HeaderOK{"魔数/flags/method/extra/attr 合法?"}
    HeaderOK -->|否| Invalid
    HeaderOK --> NameOK{"名称 UTF-8 往返/非折叠/非后缀斜杠?"}
    NameOK -->|否| Invalid
    NameOK --> ExtraOK["检查 extra field"]
    ExtraOK --> Budget{"size 符合 manifest/file/total 预算?"}
    Budget -->|否| BudgetExceeded["抛出 package_budget_exceeded"]
    Budget --> Inflate{"method == 8 ?"}
    Inflate -->|是| DoInflate["inflateRaw 并校验长度/CRC32"]
    Inflate -->|否| Keep["保持原始压缩块"]
    DoInflate --> Ranges["收集 [offset, start+compressed] 区间"]
    Keep --> Ranges
    Ranges --> Recheck{"区间不重叠且 cursor 到达 end?"}
    Recheck -->|否| Invalid
    Recheck --> Extract["取出 manifest.json 委派 parseManifest + verifyFiles"]
    Extract --> Return["返回 { manifest, manifestBytes, files, digest }"]
```

**图示来源**
- [archive.ts:1-162](file://packages/broadcast-pack/src/archive.ts#L1-L162)

### ZIP32 写入：`writePackArchive`

`writePackArchive(manifestBytes, files: ReadonlyMap<string, Uint8Array>): Buffer` 负责“**校验清单与字节后，生成确定性的 stored ZIP32 容器**”。

实现要点：

1. 先 `parseManifest(manifestBytes)` 再做 `verifyFiles`，确保输入已被彻底审计。
2. 构造条目列表：首项固定为 `['manifest.json', manifestBytes]`，其后按 `manifest.files` 的**原有顺序**追加所有文件——这保证了输出顺序确定，不受文件系统枚举顺序影响。
3. 对每个条目分别分配 30 字节的本地头、nameBytes 与数据体，同时生成对应的 46 字节中央目录头，并累加 `offset`。
4. 写入 central directory 字节串，随后创建 22 字节的 end-of-central-directory 记录：`entries.length` 写入第 8、10 字段的两个位置，`centralBytes.length` 写入第 12 字段，`offset` 写入第 16 字段。
5. 最后检查 `offset + centralBytes.length + end.length > PACK_LIMITS.total`，超限时抛 `package_budget_exceeded`。

由于所有压缩方法均为 0（stored），`crc32(data)` 的结果可直接作为 CRC32 与 deflateSize，从而让相同输入始终得到相同字节输出——这对包的可复现分发极为重要。

**入参**：`manifestBytes: Buffer`、`files: ReadonlyMap<string, Uint8Array>`  
**出参**：`Buffer`（ZIP32 归档）  
**可能抛出的错误**：`package_budget_exceeded`、`package_invalid`

**章节来源**
- [archive.ts:107-162](file://packages/broadcast-pack/src/archive.ts#L107-L162)

## 架构总览

从一份外部传入的二进制 ZIP32 到可消费的 BroadcastPresets，典型链路如下：

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Archive as "archive.ts<br/>readPackArchive"
    participant Manifest as "manifest.ts<br/>parseManifest + verifyFiles"
    participant Drafts as "drafts.ts<br/>analyzePackDrafts"
    participant Modules as "modules.ts<br/>importModule"
    participant Config as "@mizar/broadcast-config"

    Caller->>Archive: readPackArchive(buffer)
    Archive->>Archive: 扫描 EOCD / 中央目录 / local header
    Archive->>Archive: inflateRaw(CRC32 校验, 膨胀比率 ≤ 100× 或 1MiB)
    Archive->>Manifest: parseManifest(manifestBytes)
    Manifest-->>Archive: { manifest, digest }
    Archive->>Manifest: verifyFiles(manifest, entries)
    Manifest-->>Archive: void
    Archive-->>Caller: { manifest, files, digest }
    Caller->>Drafts: analyzePackDrafts({ manifestBytes, files, source, refs, supports })
    Drafts->>Manifest: parseManifest / verifyFiles（再次防御）
    Drafts->>Modules: importModule(parsed, refs, identity)
    Modules->>Config: parseModuleRecord
    Config-->>Modules: ModuleRecord
    Drafts-->>Caller: { entries, prepare }
    Caller->>Drafts: prepare(selection)
    Drafts->>Config: boundModules(preset, modules)
    Drafts-->>Caller: DraftBatch { source, modules, presets }
```

**图示来源**
- [archive.ts:1-162](file://packages/broadcast-pack/src/archive.ts#L1-L162)
- [drafts.ts:65-283](file://packages/broadcast-pack/src/drafts.ts#L65-L283)
- [modules.ts:134-172](file://packages/broadcast-pack/src/modules.ts#L134-L172)

## 详细组件分析

### 模块模板导出协议：`exportModule` 与 `ImportReferences`

[modules.ts](file://packages/broadcast-pack/src/modules.ts) 定义了两个反向的引用映射接口：

| 接口 | 方法 | 入参 | 出参 | 语义 |
| --- | --- | --- | --- | --- |
| `ExportReferences` | `asset(ref)` | `AssetRef` | `{ package: string; fileId: string }` | 资产引用转模板格式 |
| `ExportReferences` | `resource(ref)` | `ResourceRef` | `{ package: string }` | 资源引用只保留包身份 |
| `ExportReferences` | `tool(ref)` | `MulnxToolRef` | `{ package: string }` | 工具引用只保留包身份 |
| `ImportReferences` | `asset(ref)` | `{ package; fileId? }` | `AssetRef` | 模板资产还原为真实资产 |
| `ImportReferences` | `resource(ref)` | `{ package }` | `ResourceRef` | 模板资源还原 |
| `ImportReferences` | `tool(ref)` | `{ package }` | `MulnxToolRef` | 模板工具还原 |

`ModuleTemplate` 描述模板本身：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `module` | `ModuleKind` | `hud` / `program` / `music` / `camera` |
| `schemaVersion` | `number` | 与原模块保持一致 |
| `name` | `string` | 人类可读名称 |
| `value` | `unknown` | 经 `mapValue` 转换后的 payload |

`templateRef(value, asset)` 对模板中的引用做严格校验：

- 引用必须为对象，键数量必须为 `asset ? 2 : 1`；
- `package` 必须是字符串，且满足正则 `/^(\$self|[a-zA-Z0-9][a-zA-Z0-9._-]{0,127})$/`；
- `asset === true` 时还必须提供合法的 `fileId`。

`validFileId` 对 `fileId` 做路径安全校验：长度 `(0, 200]`、不含 `\ :`、字符落在 ASCII 32 区间（排 127）、不存在 `.` / `..`、不以点号或空格结尾、不命中 Windows 保留设备名。

`mapValue(kind, value, convert)` 是模板化转换的核心，**仅变换已知引用承载字段，其余原样交给上层领域解析器**：

| kind | 转换行为 |
| --- | --- |
| `hud` | `renderer.kind === 'native'` 时原样透传；`web-hud` 时对 `resource` 与 `panelAssets` 做 asset/resource 映射；其他 `renderer.kind` 抛 `package_invalid` |
| `program` | 对所有 `scenes` 中 `kind === 'declarative'` 的项映射 `resource`，并对 `assets` 做 asset 映射 |
| `music` | 遍历 `groups` 中每个 group，映射其 `tracks[].asset` |
| 默认（即 `camera`） | 遍历 `maps`，映射 `source.acquisition` 为 tool 引用；`openingSound` 为 `null` 时原样透传，否则映射 tracks 的 asset |

`exportModule(input, refs)` 先用 `parseModuleRecord` 得到标准化模块，再把 `refs.asset/resource/tool` 包装进 `convert`，组装出 `ModuleTemplate`。

`importModule(input, refs, identity)` 先用 Zod 严格校验 `module` 枚举、`schemaVersion` 为正整数、`name` 为字符串，再用相同的 `mapValue` 做反向映射，最后调用 `parseModuleRecord({ ...identity, ... })` 产出带 `origin: { resource, entryId }` 的 `ModuleRecord`。注意此处会**使用传入的 `identity`，而不是自动生成**，以便调用方自行管理 ID 生命周期。

**入参（`exportModule`）**：`input: ModuleRecord`、`refs: ExportReferences`  
**出参**：`ModuleTemplate`  
**可能抛出的错误**：`package_invalid`

**入参（`importModule`）**：`input: ModuleTemplate`、`refs: ImportReferences`、`identity: { id, revision, origin: ModuleRecord['origin'] }`  
**出参**：`ModuleRecord`  
**可能抛出的错误**：`package_invalid`

```mermaid
classDiagram
    class ModuleTemplate {
        +ModuleKind module
        +number schemaVersion
        +string name
        +unknown value
    }
    class ExportReferences {
        +asset(ref) TemplateAssetRef
        +resource(ref) object
        +tool(ref) object
    }
    class ImportReferences {
        +asset(ref) AssetRef
        +resource(ref) ResourceRef
        +tool(ref) MulnxToolRef
    }
    class TemplateAssetRef {
        +string package
        +string fileId
    }
    ModuleTemplate --> TemplateAssetRef : "value 中含"
    ExportReferences ..> TemplateAssetRef : "产出"
    ImportReferences ..> ModuleTemplate : "消费"
```

**图示来源**
- [modules.ts:1-50](file://packages/broadcast-pack/src/modules.ts#L1-L50)
- [modules.ts:134-172](file://packages/broadcast-pack/src/modules.ts#L134-L172)

**章节来源**
- [modules.ts:1-172](file://packages/broadcast-pack/src/modules.ts#L1-L172)

### 草稿诊断：`analyzePackDrafts` 与 `PackEntryStatus`

`analyzePackDrafts(input)` 是整个包的“编排中枢”，负责信封先行验证、逐项诊断，并返回一个延迟执行的 `prepare(selection?)` 工厂。

**`PackDraftInput` 字段**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `manifestBytes` | `Uint8Array` | 清单字节 |
| `files` | `ReadonlyMap<string, Uint8Array>` | 已通过 bounds 的文件成员 |
| `source` | `ResourceRef` | 当前包自身的身份 |
| `refs` | `ImportReferences` | 资源/资产/工具的反向解析器 |
| `supports(capability, major)` | `(cap, major) => boolean` | 能力探针，判定当前运行环境是否满足 |
| `selection` | `{ modules?: string[]; presets?: string[] }` | 预选择；未传时 `prepare` 全选 |

**信封先行校验顺序**：

1. `parseManifest(input.manifestBytes)` —— 清单结构与预算校验；
2. `verifyFiles(manifest, input.files)` —— 文件完整性；
3. 若 `source.digest !== digest || source.version !== manifest.version`，抛 `package_identity_mismatch`。

**`read(fileId)`** 从清单文件中取数据，要求 `mediaType === 'application/json'` 且可用 256 KiB 预算做 `parsePackJson(bytes, 256 * 1024)`，任一条件不符抛 `package_invalid`。

**`requirementError(entryId)`** 判定：是否存在 `required === true` 的需求，且 `usedBy` 既为空又属于该条目，且 `supports` 返回假。**一旦未满足 required capability，就归为 unsupported**。

**`failure(error)` 分类策略**：

| error.message | 归类为 |
| --- | --- |
| `package_budget_exceeded` | **向上直接抛出**（不吞掉） |
| `capability_unsupported` | `{ status: 'unsupported', reason }` |
| `dependency_missing` 或 `resource_missing` | `{ status: 'dependency_missing', reason }` |
| 其他 | `{ status: 'invalid', reason: 'package_invalid' }` |

注意：`package_budget_exceeded` 在这里被特殊处理为**继续向上冒泡**，不会落入 `invalid` 分支，这是有意的——配额问题应当让调用方尽早失败，而不是把整个批次降级为 invalid。

**模块条目处理循环**：

- 初始化 `PackEntryAnalysis`：`entryId`、`type: 'module'`、`name: '未命名模块'`、`kind: entry.module`、`status: 'ready'`、`dependencies: []`。
- 读入 JSON，用 `displayName` 尝试取 `name.trim()`（长度 ≤ 120 且为可见 ASCII），失败退回默认名。
- 先判 `requirementError`，再判 `entry.module` 是否在 `['hud','program','music','camera']` 中，任一失败抛 `capability_unsupported`。
- 用 Zod 再次校验 payload 的 `module` 与 `schemaVersion` 与清单项严格一致，不一致抛 `package_invalid`。
- `resolveResource(alias)`：`$self` 返回 `source`；别名查 dependency，不存在抛 `dependency_missing`；`embedded` 交付抛 `capability_unsupported`；其余记录到 `analysis.dependencies`。
- 组装 `refs`：
  - `asset(ref)`：`resolveResource(ref.package)`；若 `$self` 且 `fileById` 不含该 fileId 抛 `resource_missing`；再通过 `input.refs.asset(ref)` 校验返回的 `resource` 与 `ref.package` 身份一致、`fileId` 一致，否则抛 `package_identity_mismatch`。
  - `resource(ref)`：身份对等校验，不一致抛 `package_identity_mismatch`。
  - `tool(ref)`：`$self` 直接抛 `dependency_missing`（工具不支持 $self），再 `resolveResource`。
- 以新的 `randomUUID()` 作为 `id` 与 `revision`、`origin: { resource: source, entryId }` 调用 `importModule`。
- 捕获异常并写入 analysis。

**预设条目处理循环**：

- 初始化 `name: '未命名方案'`、`kind: 'preset'`、`status: 'ready'`；
- 读 JSON 后先判 `requirementError`，再用 `presetTemplate` 校验（`name` 1–120 非空白字符、`bindings` 长度为 4 的 binding 数组）；
- 对每个 binding：`off` 模式直接保留；`use` 模式记录依赖，检查对应 module 存在且 `kind` 匹配，否则抛 `dependency_missing`；用 `structuredClone` 深拷贝模块，重新分配 `id`，推入本地 `modules` 数组，并把新 `moduleId` 写入 binding。
- 用新的 `id` / `revision` / `origin: { resource: source, entryId }` 构造 `BroadcastPreset`，`opaqueModules: []`，`bindings` 经 `boundModules(preset, modules)` 绑定后纳入结果。

**`prepare(selection)` 的实现约定**：

- 若未传 `selection`，默认为 `modules: manifest.modules.map(e => e.entryId)`、`presets: manifest.presets.map(e => e.entryId)`，即**全选所有条目**（这就是“selection 未提供默认行为的实现约定”）。
- 校验 `selected.modules` / `selected.presets` 各自去重，且每项都存在于清单；失败抛 `invalid_selection`。
- 对选中的每个 preset：`templates.get(entryId)` 若无或未命中类型则抛 `module_missing`；构造 `BroadcastPreset`，对 `binding.mode === 'off'` 直接保留，`use` 模式通过 `create(b.entryId, b.kind)` 生成新 module；`boundModules` 后加入结果，并记录 `presetEntries[entryId] = preset.id`。
- 对选中的每个 module：若 `templates` 中有且 `moduleEntries[entryId]` 尚未存在（即未被任何 preset 占用），调用 `create(entryId)` 单独生成。
- `create(entryId, kind)` 会从 `templates` 取原始模块做 `structuredClone`，重新赋 `id` 与 `revision`；针对 `hud` 模块若存在 `value.preset`，还会把 `layout.id`、`theme.id`、`preset.id` 各重新分配，并把 `preset.layoutId` / `preset.themeId` 关联到新 layout 的 id；最后记录 `moduleEntries[entryId] = moduleId`。
- 返回 `{ source, modules, presets, moduleEntries, presetEntries }`。

**`PackEntryAnalysis` 结构**

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `entryId` | `string` | 清单中的条目 ID |
| `type` | `'module' \| 'preset'` | 条目类别 |
| `name` | `string` | 显示名或默认名 |
| `kind` | `string` | 模块 kind 或 `'preset'` |
| `status` | `PackEntryStatus` | 诊断状态 |
| `reason` | `string` | 失败原因 |
| `dependencies` | `string[]` | 依赖条目 ID 列表 |

**`PackEntryStatus` 取值**：

| 取值 | 触发条件 |
| --- | --- |
| `ready` | 初始状态；通过 requirement 与 kind 校验 |
| `dependency_missing` | `dependency_missing` / `resource_missing` |
| `unsupported` | `capability_unsupported` |
| `invalid` | 其他未知错误（统一归一为 `package_invalid`） |

**入参（`analyzePackDrafts`）**：`PackDraftInput`  
**出参**：`{ entries: PackEntryAnalysis[], prepare(selection?): DraftBatch }`  
**可能抛出的错误**：`package_identity_mismatch`、`package_budget_exceeded`、`package_invalid`、`capability_unsupported`、`dependency_missing`、`resource_missing`、`module_missing`、`invalid_selection`

```mermaid
flowchart TD
    A(["analyzePackDrafts(input)"]) --> B["parseManifest(manifestBytes)"]
    B --> C["verifyFiles(manifest, files)"]
    C --> D{"source.digest 与 version 匹配?"}
    D -->|否| E["抛出 package_identity_mismatch"]
    D -->|是| F["逐条模块解析并诊断"]
    F --> G{"required capability 未满足?"}
    G -->|是| H["capability_unsupported"]
    G -->|否| I{"module 在受支持枚举中?"}
    I -->|否| H
    I -->|是| J{"payload module/schemaVersion 与清单一致?"}
    J -->|否| K["package_invalid"]
    J -->|是| L["importModule(随机 id/revision, origin)"]
    L --> M["逐条预设解析"]
    M --> N["prepare(selection ?? 全选)"]
    N --> O["克隆 modules/presets, 重建 id/revision"]
    O --> P["返回 DraftBatch"]
```

**图示来源**
- [drafts.ts:65-283](file://packages/broadcast-pack/src/drafts.ts#L65-L283)

**章节来源**
- [drafts.ts:1-64](file://packages/broadcast-pack/src/drafts.ts#L1-L64)
- [drafts.ts:65-283](file://packages/broadcast-pack/src/drafts.ts#L65-L283)

### 顶层导出：`preparePackDrafts`

`preparePackDrafts(input): DraftBatch` 只是 `analyzePackDrafts(input).prepare()` 的便捷包装，**等价于不带参数的 prepare，即全选所有条目**。

**入参**：`PackDraftInput`  
**出参**：`DraftBatch`  
**可能抛出的错误**：同 `analyzePackDrafts` 及其 `prepare` 的全部组合。

**章节来源**
- [drafts.ts:279-283](file://packages/broadcast-pack/src/drafts.ts#L279-L283)

## 依赖关系分析

```mermaid
graph LR
    MAN["manifest.ts"] --> ZOD["zod"]
    MAN --> JCP["jsonc-parser"]
    ARC["archive.ts"] --> MAN
    ARC --> ZLIB["node:zlib"]
    ARC --> UTIL["node:util"]
    DFT["drafts.ts"] --> MAN
    DFT --> MOD["modules.ts"]
    MOD --> BCFG["@mizar/broadcast-config"]
    DFT --> BCFG
    DFT --> CRYPTO["node:crypto"]
    ALL["index.ts"] --> MAN
    ALL --> ARC
    ALL --> MOD
    ALL --> DFT
```

**图示来源**
- [index.ts:1-4](file://packages/broadcast-pack/src/index.ts#L1-L4)
- [manifest.ts:1-2](file://packages/broadcast-pack/src/manifest.ts#L1-L2)
- [archive.ts:1-3](file://packages/broadcast-pack/src/archive.ts#L1-L3)
- [modules.ts:1-8](file://packages/broadcast-pack/src/modules.ts#L1-L8)
- [drafts.ts:1-12](file://packages/broadcast-pack/src/drafts.ts#L1-L12)

耦合特征观察：

- **单向依赖**：`archive.ts` 与 `drafts.ts` 都依赖 `manifest.ts`，`drafts.ts` 再依赖 `modules.ts`，形成一条清晰的下沉链路，不存在环。
- **共享类型**：`TemplateAssetRef` 由 `manifest.ts` 导出并被 `modules.ts` 复用，避免重复定义 `package` / `fileId` 语义。
- **无状态设计**：三个核心函数族全部是无副作用的纯解析/校验函数，唯一的副作用是抛出错误与（在 `writePackArchive` 外无磁盘写入）。
- **领域模型解耦**：`ModuleKind`、`ResourceRef`、`AssetRef` 等类型来自工作空间依赖 `@mizar/broadcast-config`，本包仅消费它们而不修改。

**章节来源**
- [manifest.ts:1-207](file://packages/broadcast-pack/src/manifest.ts#L1-L207)
- [archive.ts:1-162](file://packages/broadcast-pack/src/archive.ts#L1-L162)
- [modules.ts:1-172](file://packages/broadcast-pack/src/modules.ts#L1-L172)
- [drafts.ts:1-283](file://packages/broadcast-pack/src/drafts.ts#L1-L283)

## 性能考量

- **单次线性扫描定位 EOCD**：最多回溯 65557 字节，时间复杂度为 `O(65557)`，对常规归档可忽略。
- **中央目录逐项解析**：`count ≤ PACK_LIMITS.files + 1 = 4096` 次循环，每次只做固定长度的 buffer 读取与少数 regex 判断，整体 `O(n)`。
- **膨胀上限保护**：`inflateRaw` 的 `maxOutputLength` 截断了对超大展开结果的内存占用，避免 Zip Bomb。
- **CRC 与尺寸校验均在内存中完成**：无需落盘，`verifyFiles` 使用 `ReadonlyMap` 做 `O(log n)` 的查找。
- **确定性写入**：`writePackArchive` 按 `manifest.files` 的既定顺序构造条目，不依赖文件系统枚举顺序，因此同一份输入总是生成同一份字节——便于 diff 与缓存。
- **预算检查提前短路**：`parsePackJson` 与 `readPackArchive` 的预算检查都在实际解析之前执行，避免对超长负载做昂贵操作。

**章节来源**
- [archive.ts:33-106](file://packages/broadcast-pack/src/archive.ts#L33-L106)
- [manifest.ts:170-207](file://packages/broadcast-pack/src/manifest.ts#L170-L207)

## 故障排查指南

### 常见错误调用模式与安全约定

下表汇总了在 `apps/companion/output` 或 OBS 集成场景中最容易出现的问题及其正确做法：

| # | 错误模式 | 风险 | 正确做法 |
| --- | --- | --- | --- |
| 1 | 直接把未经验证的外部 ZIP 交给 `parseManifest` | 清单可能被恶意构造，绕过预算与路径校验 | 必须先走 `readPackArchive`（它会校验 EOCD、条目布局、膨胀比率、CRC），或直接对 `manifest.json` 字节调用 `parseManifest` + `verifyFiles` |
| 2 | 假设全部 `module.kind` 都受支持 | 超出 `hud`/`program`/`music`/`camera` 四类的模块会被静默忽略 | 检查 `PackEntryAnalysis.status`，对 `unsupported` 明确报错或跳过 |
| 3 | 使用已缓存的 manifest 而跳过 `verifyFiles` | 缓存可能被篡改，文件与清单不一致不会被发现 | 每次加载都重新调用 `verifyFiles` |
| 4 | 把磁盘临时目录当作受信任归档来源 | 磁盘上的旧归档可能不是本次收到的二进制 | 始终以内存中刚下载的 `Buffer` 作为 `readPackArchive` 的入参 |
| 5 | 依赖外部 `$self` 引用以外的模块包 | `alias === '$self'` 已在 `parseManifest` 中被禁，外部依赖需经 `supports` 与 provider 验证 | 对 `$self` 以外的 alias 要求 caller 提供匹配的 `refs.resource/asset/tool` 并做 identity 比对 |
| 6 | 在 `require(resource)` 时未做 identity 比对 | 同名资源可能被替换为伪造内容 | `imports` 中的 `refs` 会在 `analyzePackDrafts` 内强制比对 `resource.id/version/digest` 与 `fileId` |

**加载顺序约定（companion output / OBS 集成）**：

1. **第一阶段：`parseManifest` + `verifyFiles`**  
   先解析清单并校验文件完整性，拿到 `{ manifest, digest }`；只有此时才信任 `manifest.files` 的数量与哈希。
2. **第二阶段：`analyzePackDrafts` + support check**  
   用 `source.digest === digest && source.version === manifest.version` 做身份锁定；再逐项诊断，筛选出 `ready` 条目。
3. **第三阶段：`prepare(selection)` 产出 `BroadcastPreset`**  
   只对选中的有效条目做深度克隆与重新分配 ID，生成完全隔离的 `DraftBatch`。
4. **资源供应**：所有资源/资产/工具都由上层通过 `ImportReferences` 提供，包本身不提供网络加载能力，也不改变活动配置或启动播放。

**章节来源**
- [README.md:1-7](file://packages/broadcast-pack/README.md#L1-L7)
- [drafts.ts:65-283](file://packages/broadcast-pack/src/drafts.ts#L65-L283)
- [archive.ts:33-106](file://packages/broadcast-pack/src/archive.ts#L33-L106)

## 结论

`@mizar/broadcast-pack` 通过四层递进的防线把“受信任 JSON 清单”安全地转换为“可运行的 BroadcastPresets”：

- **第一层**：`parsePackJson` 的 utf-8 fatal 解码、禁用注释与尾随逗号、唯一键与非代理 Unicode 拦截，把所有 JSON 层面的畸形输入关在门内；
- **第二层**：`manifestSchema` 与 `parseManifest` 的跨字段一致性断言，保证包内文件、模块、预设、依赖、需求五张表彼此自洽；
- **第三层**：`readPackArchive` 的 ZIP32 中央目录定位、膨胀比率上限、CRC32 与局部/中央头交叉校验，保证归档结构安全，并且**绝不落地、不授权安装**；
- **第四层**：`analyzePackDrafts` 的信封先行验证、`PackEntryStatus` 的分类报告、`prepare(selection)` 的隔离克隆，把一次性诊断与可重复的构建过程解耦。

理解 `PACK_LIMITS` 的唯一归属、区分 `verifyFiles` 的“不授权”语义、遵守 `$self` 与 embedded 依赖的限制、以及在加载链路中严格遵循“先 parseManifest + verifyFiles，再 analyzePackDrafts + support check，最后 prepare(selection)”的顺序，是本包安全的四条支柱。

## 附录：API 契约速查

### `manifest.ts`

| API | 入参 | 出参 | 可能抛出的错误 |
| --- | --- | --- | --- |
| `parsePackJson` | `bytes: Uint8Array`、`limit: number` | `unknown` | `package_budget_exceeded`、`package_invalid` |
| `parseManifest` | `bytes: Uint8Array` | `{ manifest: PackManifestV1; digest: string }` | `package_budget_exceeded`、`package_invalid` |
| `verifyFiles` | `manifest: PackManifestV1`、`files: ReadonlyMap<string, Uint8Array>` | `void` | `package_invalid` |

### `archive.ts`

| API | 入参 | 出参 | 可能抛出的错误 |
| --- | --- | --- | --- |
| `readPackArchive` | `zip: Buffer` | `Promise<{ manifest; manifestBytes; files; digest }>` | `package_invalid`、`package_budget_exceeded` |
| `writePackArchive` | `manifestBytes: Buffer`、`files: ReadonlyMap<string, Uint8Array>` | `Buffer` | `package_budget_exceeded`、`package_invalid` |

### `modules.ts`

| API | 入参 | 出参 | 可能抛出的错误 |
| --- | --- | --- | --- |
| `exportModule` | `input: ModuleRecord`、`refs: ExportReferences` | `ModuleTemplate` | `package_invalid` |
| `importModule` | `input: ModuleTemplate`、`refs: ImportReferences`、`identity: { id; revision; origin }` | `ModuleRecord` | `package_invalid` |

### `drafts.ts`

| API | 入参 | 出参 | 可能抛出的错误 |
| --- | --- | --- | --- |
| `analyzePackDrafts` | `PackDraftInput` | `{ entries: PackEntryAnalysis[]; prepare(selection?): DraftBatch }` | `package_identity_mismatch`、`package_budget_exceeded`、`package_invalid`、`capability_unsupported`、`dependency_missing`、`resource_missing`、`module_missing`、`invalid_selection` |
| `preparePackDrafts` | `PackDraftInput` | `DraftBatch` | 同上 |

### 数据类型速览

| 类型 | 来源 | 关键字段 |
| --- | --- | --- |
| `PackEntryStatus` | `drafts.ts` | `'ready' \| 'dependency_missing' \| 'unsupported' \| 'invalid'` |
| `PackEntryAnalysis` | `drafts.ts` | `entryId`、`type`、`name`、`kind`、`status`、`reason?`、`dependencies` |
| `PackDraftInput` | `drafts.ts` | `manifestBytes`、`files`、`source`、`refs`、`supports`、`selection?` |
| `ExportReferences` | `modules.ts` | `asset`、`resource`、`tool` |
| `ImportReferences` | `modules.ts` | `asset`、`resource`、`tool` |
| `ModuleTemplate` | `modules.ts` | `module`、`schemaVersion`、`name`、`value` |
| `DraftBatch` | `drafts.ts` | `source`、`modules`、`presets`、`moduleEntries`、`presetEntries` |

**章节来源**
- [manifest.ts:1-207](file://packages/broadcast-pack/src/manifest.ts#L1-L207)
- [archive.ts:1-162](file://packages/broadcast-pack/src/archive.ts#L1-L162)
- [modules.ts:1-172](file://packages/broadcast-pack/src/modules.ts#L1-L172)
- [drafts.ts:1-283](file://packages/broadcast-pack/src/drafts.ts#L1-L283)