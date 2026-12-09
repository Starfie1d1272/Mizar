# Broadcast Config 数据模型与校验

<cite>
**本文引用的文件**
- [model.ts](file://packages/broadcast-config/src/model.ts)
- [validation.ts](file://packages/broadcast-config/src/validation.ts)
- [index.ts](file://packages/broadcast-config/src/index.ts)
</cite>

## 目录
1. [概念速览（面向初学者）](#概念速览面向初学者)
2. [项目结构](#项目结构)
3. [核心类型体系](#核心类型体系)
4. [架构总览](#架构总览)
5. [字段详解](#字段详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 概念速览（面向初学者）

把 Broadcast Config（直播播送配置）想象成一张「播送清单」：它告诉系统现在应该展示哪些 HUD、程序画面、音乐和摄像机地图，并把它们全部冻结成一个快照，以便回放时能精确复现。

这张清单由两部分组成：

- **模型层（model.ts）**：纯 TypeScript 类型 + 少量函数。描述「配置长什么样」。例如 `ModuleRecord` 是一个模块记录，包含 id、kind、schemaVersion、revision、name、value、origin 七个必填字段；`Revision` 只是字符串，只能用来做相等比较（`===`），不能用来排序或计算哈希。
- **校验层（validation.ts）**：基于 Zod 的 schema 定义，描述「这段 JSON 是否合法」。所有业务层面的强约束（ID 长度上限、曲目条目标识唯一性、固定主题只允许一首曲目等）都在这里。

两者的分工是：**模型回答「是什么」，校验回答「能不能用」**。运行期读入配置时先走 Zod，通过后再交给上层逻辑处理。这样设计的好处是：UI 编辑器、CLI 导出脚本、服务端持久化都可以共享同一套合法性规则，不会出现「前端写过了、后端又报错」的情况。

典型错误消息来源一览（均出自 `validation.ts` 的 `ctx.addIssue` 或显式 `throw new Error(...)`）：

| 错误信息 | 含义 |
| --- | --- |
| `HUD 配置无效` | native HUD 的 preset/layout 无法被 `parseHudPreset` / `parseHudLayout` 解析 |
| `HUD 引用不一致` | `preset.layoutId !== layout.id` 或 `preset.themeId !== theme.id` |
| `固定主题仅允许一首曲目` | waiting / technical 以外的 group 中 tracks > 1 |
| `条目标识重复` | 同一 group 内存在重复的 entryId |
| `曲目总数超过 128` | 全部组去重后的 asset 数超过 128 |
| `capability_unsupported` | hud 模块使用了不被支持的 pause.visual |
| `duplicate_module_kind` | 同一个 kind 被绑定了两次 |
| `required_module_off` | hud/program 被显式关闭 |
| `module_missing` | 绑定引用的 module id 不存在或 kind 不符 |
| `incomplete_preset` | 未覆盖全部 4 个 ModuleKind |
| `revision_conflict` | preset/module 的版本不匹配 |
| `preset_missing` | preset id 未找到 |
| `duplicate_id` | modules / presets / unboundHudResources 中出现重复 id |
| `HUD 快照无效` | 已解析快照中的 resolved preset 不可解析 |

**本节未直接分析具体源文件，故不提供 Section sources。**

## 项目结构

Broadcast Config 是一个极简的纯类型包，只有三个源文件：

- `model.ts`：领域语义（类型、常量、运行时辅助函数）。
- `validation.ts`：Zod schema 定义与顶层解析入口。
- `index.ts`：统一 re-export，对外只暴露 `model.*` 与 `validation.*`。

```mermaid
graph TB
    subgraph "packages/broadcast-config/src"
        IDX["index.ts<br/>统一 re-export"]
        MODEL["model.ts<br/>领域语义 + 运行时函数"]
        VAL["validation.ts<br/>Zod schema + 解析入口"]
    end

    subgraph "外部依赖"
        HUD["@mizar/hud-config<br/>hudLayoutSchema, parseHudPreset, ..."]
        PROTOCOL["@mizar/protocol/music<br/>MUSIC_GROUPS, musicTrackSchema"]
        ORCH["@mizar/protocol/orchestration<br/>cameraMapSchema, orchestrationPresetSchema"]
    end

    IDX --> MODEL
    IDX --> VAL
    VAL --> MODEL
    VAL --> HUD
    VAL --> PROTOCOL
    VAL --> ORCH
    MODEL --> HUD
```

**图表来源**
- [index.ts:1-2](file://packages/broadcast-config/src/index.ts#L1-L2)
- [model.ts:1-8](file://packages/broadcast-config/src/model.ts#L1-L8)
- [validation.ts:1-15](file://packages/broadcast-config/src/validation.ts#L1-L15)

**Section sources**
- [index.ts:1-2](file://packages/broadcast-config/src/index.ts#L1-L2)
- [model.ts:1-8](file://packages/broadcast-config/src/model.ts#L1-L8)
- [validation.ts:1-15](file://packages/broadcast-config/src/validation.ts#L1-L15)

## 核心类型体系

### Revision：并发令牌

`Revision` 被定义为 `string` 原始字面量类型，注释明确说明它是「opaque concurrency token」——唯一受支持的操作就是相等比较（`===`）。它不参与 JSON 序列化形态，也不参与排序或哈希计算，因此可以安全地用于乐观锁：写入前先比对期望 revision，失败则抛 `revision_conflict`。

### ResourceRef 与 AssetRef

`ResourceRef` 由 `id`、`version`、`digest` 三部分组成，是资源的完整身份标识。校验规则要求 `id ≤ 256` 字符、`version ≤ 128` 字符、`digest` 必须是 64 位十六进制（`/^a-f0-9{64}$/`）。

`AssetRef` 在 `resource` 之上加一个 `fileId`（1–200 字符），表示资源包内的具体文件条目。

### ModuleKind 与 MODULE_KINDS

`ModuleKind = 'hud' | 'program' | 'music' | 'camera'`，对应四种模块。`MODULE_KINDS` 是同一数组的 readonly 常量形式，用作「必需集合」的权威来源：预设必须为这四个 kind 各提供一个绑定，否则 `boundModules` 抛出 `incomplete_preset`。

### VisualColor：fixed / event 分支

`VisualColor` 是判别式联合：

- `{ source: 'fixed', value: string }` —— 静态色值，如 `#RRGGBB`。
- `{ source: 'event', fallback: string }` —— 事件驱动色值，附带一个 fallback 回退色。

在校验侧 `visualColor` schema 强制要求两者都必须匹配 `^#[0-9a-fA-F]{6}$`。

### PanelValue：标量与 binding

`PanelValue` 可以是标量（`string | number | boolean | null`），也可以是绑定对象 `{ entity: 'player' | 'match'; binding: string }`。后者让 web-hud 面板值可以在运行期按 player/match 维度求值。

### HUD_PAUSE_VISUALS 与 HudPauseVisual

`HUD_PAUSE_VISUALS` 由 `['legacy', 'current']` 加上 `@mizar/hud-config` 导出的 `HUD_BROADCAST_STYLES` 拼接而成，`isSupportedHudPauseVisual` 用 `includes` 判断。若 HUD 模块的 `overlays.pause.visual` 不在该集合中，`assertSupportedHudModule` 抛出 `capability_unsupported`。

### assertSupportedHudModule 的能力检查

注意关键条件：仅在 `module.kind === 'hud'` **且** `'preset' in module.value`（即 native renderer）时才检查 `pause.visual`。web-hud 不会触发该检查，因为它的 pause 视觉由渲染端决定。

### fallbackHudPauseVisual 降级语义

当 HUD renderer 不是 native，或者 pause.visual 已受支持时，原样返回 `{ hud, reason: null }`；否则返回一个新的 HUD 对象，**只替换** `overlays.pause.visual` 为 `'legacy'`，其他设置（chat、accent 等）通过展开运算符完整保留，`reason` 标记为 `'unsupported_pause_visual'`。这是「尽可能不改变用户意图，只在必要处降级」的策略。

### ResolvedHudModule：渲染态视图

`ResolvedHudModule` 分两个分支：

- `renderer: 'native'`：携带 `config: HudResolvedPreset`（已解析的 preset 产物）、`overlays`、`accent`。
- `renderer: 'web-hud'`：直接携带原始 `config: Extract<HudModule, { renderer: { kind: 'web-hud' } }>`（含 `panelValues`、`panelAssets`）。

这与持久态 `HudModule` 不同：resolved 态已经解引用了资源，可直接消费。

**Section sources**
- [model.ts:1-60](file://packages/broadcast-config/src/model.ts#L1-L60)
- [model.ts:60-115](file://packages/broadcast-config/src/model.ts#L60-L115)
- [validation.ts:85-105](file://packages/broadcast-config/src/validation.ts#L85-L105)
- [validation.ts:137-165](file://packages/broadcast-config/src/validation.ts#L137-L165)

## 架构总览

整体数据流分为「编辑文档 → 预设绑定 → 预准备快照 → 显示投影」四段。

```mermaid
sequenceDiagram
    participant Editor as "编辑器"
    participant Parser as "validation.parseBroadcastConfigDocument"
    participant Bound as "model.boundModules"
    participant Resolver as "PresetResolver.resolve"
    participant Snap as "model.preparePreset"
    participant Display as "model.displayConfig"

    Editor->>Parser: 传入 JSON
    Parser->>Parser: 校验 modules/presets/unboundHudResources
    Parser-->>Editor: BroadcastConfigDocument
    Editor->>Bound: boundModules(preset, document.modules)
    Bound-->>Editor: Map<ModuleKind, ModuleRecord>
    Editor->>Snap: preparePreset(document, request, resolver, newRevision)
    Snap->>Snap: checkRevisions()
    Snap->>Snap: assertSupportedHudModule()
    Snap->>Resolver: resolve(modules)
    Resolver-->>Snap: { resolved, lock }
    Snap->>Snap: sameEffectiveModule() 逐 kind 对比
    Snap-->>Editor: ActiveBroadcastSnapshot
    Editor->>Display: displayConfig(snapshot)
    Display-->>Editor: BroadcastDisplayConfig
```

**图表来源**
- [model.ts:250-396](file://packages/broadcast-config/src/model.ts#L250-L396)
- [validation.ts:250-329](file://packages/broadcast-config/src/validation.ts#L250-L329)

**Section sources**
- [model.ts:250-396](file://packages/broadcast-config/src/model.ts#L250-L396)
- [validation.ts:250-329](file://packages/broadcast-config/src/validation.ts#L250-L329)

## 字段详解

### HudModule：native renderer 与 web-hud 两个分支

`HudModule` 是一个判别式联合，通过 `renderer.kind` 区分。

#### native renderer

- `renderer`：`{ kind: 'native'; id: 'mizar.hud'; apiVersion: 1 }`。
- `preset: HudPreset`、`layout: HudLayout`、`theme: HudTheme`：三者必须互相引用一致（`preset.layoutId === layout.id`，`preset.themeId === theme.id`），否则报 `HUD 引用不一致`。
- `overlays.pause`：`{ enabled: boolean; visual: string }`，其中 `visual` 需经 `isSupportedHudPauseVisual` 判定，否则 `assertSupportedHudModule` 抛出 `capability_unsupported`。
- `overlays.chat`：`{ enabled: boolean; placement: 'auto' | HudWidgetPlacement }`。
- `accent: VisualColor`。

#### web-hud renderer

- `renderer`：`{ kind: 'web-hud'; resource: ResourceRef; profile: 'lhm-cs2-v1'; variant: string | null }`。
- `panelValues: Record<string, PanelValue>`。
- `panelAssets: Record<string, AssetRef>`，每一项都使用 `assetRefSchema`。

#### SceneVisualRef、ProgramVisualConfigV1

- `SceneVisualRef`：`{ kind: 'builtin'; id: string; apiVersion: 1 }` 或 `{ kind: 'declarative'; resource: ResourceRef; fileId: string; apiVersion: 1 }`。
- `ProgramVisualConfigV1`：`scenes` 是 `Record<Exclude<ProgramSceneId, 'gameplay'>, SceneVisualRef>` —— 即八个场景键（waiting、matchup、bp、halftime、map_result、intermap、match_result 以及 gameplay 之外的其余项），`tokens: Record<string, string | number>`（number 必须有限），`assets: Record<string, AssetRef>`。

#### PortableTrack、PortableMusicConfigV1

- `PortableTrack`：`entryId`、`asset: AssetRef`、`name`、`startMs`、`endMs?: number \| null`、`gain?: number`。
- `PortableMusicConfigV1`：`version: 1`，`automaticEnabled: boolean`，`groups: { [G in MusicGroup]: Omit<MusicConfig['groups'][G], 'tracks'> & { tracks: PortableTrack[] } }`。

#### MulnxReleaseRef、MulnxToolRef、CameraSourceRef

- `MulnxReleaseRef`：`repository: 'Co1Swet/MulNX_CS2'`、`releaseId`、`assetId`、`tag`、`archiveSha256`。
- `MulnxToolRef`：`{ kind: 'upstream', release }` 或 `{ kind: 'developer-fork'; repository; revision; archiveSha256 }`。
- `CameraSourceRef`：`sourceName`、`treeSha256`、`converterVersion: 1`、`acquisition: MulnxToolRef`。注释强调内容身份独立于其来源发布。

#### CameraMapConfig、CameraModuleV2

- `CameraMapConfig`：继承 `CameraMap` 但剔除 `pack` / `openingSound`，新增 `source: CameraSourceRef` 与 `openingSound: PortableTrack | null`。
- `CameraModuleV2`：`format: 'mizar.camera-config'`、`version: 2`、`name`、`automaticEnabled`、`maps: CameraMapConfig[]`。

### ModulePayloadMap 与 ModuleKind 映射

`ModulePayloadMap` 把四个 ModuleKind 各自映射到对应 payload 类型：`hud → HudModule`、`program → ProgramVisualConfigV1`、`music → PortableMusicConfigV1`、`camera → CameraModuleV2`。这个映射是 `ModuleRecord<K>` 泛型实现的基础——`value: ModulePayloadMap[P]` 让 `ModuleRecord<'hud'>` 的 value 一定是 `HudModule`，保证编译期安全。

### ModuleOrigin 与 ModuleRecord

- `ModuleOrigin`：`{ resource: ResourceRef; entryId: string } | null`，指向配置文件的原始位置。
- `ModuleRecord<K>`：对 `K` 作索引访问，每个成员含 `id`、`kind`、`schemaVersion`、`revision`、`name`、`value`、`origin`。

### ModuleBinding 与 boundModules 映射语义

`ModuleBinding<K>` 有两种模式：`{ kind: K; mode: 'use'; moduleId: string }` 与 `{ kind: K; mode: 'off' }`。

`boundModules(preset, modules)` 的实现要点：

1. 遍历 preset.bindings，若同一 kind 出现第二次，抛 `duplicate_module_kind`。
2. `mode === 'off'` 时，hud/program 不允许关闭（抛 `required_module_off`），其它 kind 记为 `null` 占位。
3. `mode === 'use'` 时，按 id 严格匹配（数量必须恰好为 1 且 kind 一致），否则抛 `module_missing`。
4. 全部遍历完后，若 `MODULE_KINDS.some(kind => !result.has(kind))`，抛 `incomplete_preset`。

返回 `Map<ModuleKind, ModuleRecord | null>` —— 这就是「把 ModuleKind 映射到各 schemaVersion」的关键：key 是 kind，value 是已校验过的 `ModuleRecord`（或其 `null` 占位），调用方拿到 map 后可按 kind 取用，并在 `preparePreset` 中统一做 revision 检查。

### OpaqueModuleRef 与 BroadcastPreset

- `OpaqueModuleRef`：`module`、`schemaVersion`、`source`、`entryId`、`presetEntryId`、`required: false`，代表暂不解包的第三方模块。
- `BroadcastPreset`：`schemaVersion: 1`、`id`、`revision`、`name`、`bindings: ModuleBinding[]`、`origin`、`opaqueModules: OpaqueModuleRef[]`。

### ResolvedHudModule 再议与 BroadcastDisplayConfig

`ResolvedHudModule` 见前文。`BroadcastDisplayConfig` 只有 `activeRevision`、`hud`、`program` 三项——`music` 与 `camera` 不包含在内。

### ActiveBroadcastSnapshot 的数据可见性约束

`ActiveBroadcastSnapshot` 的结构体现了清晰的数据可见性分层：

- `lock.resources: ResourceRef[]`、`lock.tools: MulnxToolRef[]` —— 锁定资源/工具列表，随快照一起序列化。
- `sourcePreset`、`adjusted`、`moduleRevisions: Record<ModuleKind, Revision>` —— 变更追踪元数据。
- `sourceModuleIds?`、`sourceModuleRevisions?` —— 可选，记录来源模块标识。
- `resolved: { hud, program, music | null, camera | null }` —— 完整解析结果。
- `public display projection` 语义来自注释：`music` 与 `camera` 属于生产音频与摄像机数据，保持私密；只有 `resolved.hud` 与 `resolved.program` 会进入 `BroadcastDisplayConfig`。`displayConfig()` 内部用 `structuredClone` 深拷贝，避免外部修改影响快照。

### BroadcastConfigDocument 与其他请求类型

`BroadcastConfigDocument` 包含 `schemaVersion: 1`、`modules: ModuleRecord[]`、`presets: BroadcastPreset[]`、`unboundHudResources?`、`active: ActiveBroadcastSnapshot`、`previousActive: ActiveBroadcastSnapshot | null`。

此外还定义了 `ApplyPresetRequest`、`ClonePresetRequest`、`PresetResolver` 接口。

**Section sources**
- [model.ts:115-200](file://packages/broadcast-config/src/model.ts#L115-L200)
- [model.ts:200-250](file://packages/broadcast-config/src/model.ts#L200-L250)
- [model.ts:250-396](file://packages/broadcast-config/src/model.ts#L250-L396)
- [validation.ts:1-105](file://packages/broadcast-config/src/validation.ts#L1-L105)
- [validation.ts:137-220](file://packages/broadcast-config/src/validation.ts#L137-L220)
- [validation.ts:250-329](file://packages/broadcast-config/src/validation.ts#L250-L329)

## 依赖关系分析

```mermaid
graph LR
    MODEL["model.ts"]
    VAL["validation.ts"]
    HUD["@mizar/hud-config"]
    MUSIC["@mizar/protocol/music"]
    ORCH["@mizar/protocol/orchestration"]
    INDEX["index.ts"]

    VAL --> MODEL
    VAL --> HUD
    VAL --> MUSIC
    VAL --> ORCH
    MODEL --> HUD
    INDEX --> MODEL
    INDEX --> VAL
```

**图表来源**
- [model.ts:1-8](file://packages/broadcast-config/src/model.ts#L1-L8)
- [validation.ts:1-15](file://packages/broadcast-config/src/validation.ts#L1-L15)
- [index.ts:1-2](file://packages/broadcast-config/src/index.ts#L1-L2)

**Section sources**
- [model.ts:1-8](file://packages/broadcast-config/src/model.ts#L1-L8)
- [validation.ts:1-15](file://packages/broadcast-config/src/validation.ts#L1-L15)
- [index.ts:1-2](file://packages/broadcast-config/src/index.ts#L1-L2)

## 性能考虑

- **Zod schema 复用**：`common`、`tool`、`cameraSource`、`visualColor`、`scene`、`origin` 等子 schema 被多次组合，避免重复定义。
- **`sameEffectiveModule` 而非 identity 比较**：`preparePreset` 中对每个 kind 调用 `sameEffectiveModule`，通过 `effectiveModuleJson` 生成 canonical JSON 后再比较。这样做可以避免因 editor 内部 ID 变化导致无谓的 revision 递增，减少不必要的快照刷新。
- **序列化上限**：camera 模块对 `JSON.stringify(value, null, 2)` 的字节长度限制为 256 KiB，防止单条 camera 配置过大拖慢传输。
- **资产去重计数**：music 校验在 `superRefine` 中使用 `Set(JSON.stringify(item.asset))` 去重后统计总量不超过 128，避免重复引用占用配额。
- **`structuredClone` 边界保护**：`displayConfig` 与 `preparePreset` 输出路径均使用深拷贝，隔离输入与产出，降低意外 mutation 风险。

**本节提供通用指导，未分析具体文件细节，故不提供 Section sources。**

## 故障排查指南

下面按常见错误分组整理定位思路。

### HUD 相关

- **`HUD 配置无效`**：native HUD 的 `preset` 或 `layout` 无法通过 `parseHudPreset` / `parseHudLayout`。检查 preset 中的 widget 引用是否齐全、layout 的 `schemaVersion` 是否与预期一致。
- **`HUD 引用不一致`**：`preset.layoutId !== layout.id` 或 `preset.themeId !== theme.id`。通常发生在手动编辑 JSON 时修改了 layout/theme 的 id 但没有同步修改 preset 的引用。
- **`capability_unsupported`**：hud 模块且为 native renderer，但其 `overlays.pause.visual` 不在 `HUD_PAUSE_VISUALS` 中。可使用 `fallbackHudPauseVisual` 自动降级为 `legacy` 并保留其他设置。

### 音乐相关

- **`固定主题仅允许一首曲目`**：waiting / technical 之外的任意 group 中 `tracks.length > 1`。这类 group 应只放一首曲目作为主题配乐。
- **`条目标识重复`**：同一 group 内 `tracks` 存在相同的 `entryId`。请确保每个 entryId 在全组内唯一。
- **`曲目总数超过 128`**：所有组的 `tracks` 经过 `JSON.stringify(asset)` 去重后仍超过 128 个不同 asset。需合并或拆分素材。

### 摄像机相关

- **`sourceName` 校验失败**：需 trim 后非空、长度 1–120、不含有 `/`，且每个字符的 `charCodeAt(0) >= 32`。
- **`converterVersion`**：必须为 `1`。
- **`maps` 数量 / 去重**：最多 32 张 map，且 `map.map` 不能重复。
- **`JSON 大小超限`**：整个 camera 配置经 `JSON.stringify` 编码后不得超过 256 KiB。

### 绑定与版本冲突

- **`duplicate_module_kind`**：同 kind 被绑定了两次。
- **`required_module_off`**：hud 或 program 被设为 `off`。
- **`module_missing`**：binding 指向的 id 不存在，或存在的 module 的 kind 与 binding 不一致。
- **`incomplete_preset`**：bindings 未覆盖 hud/program/music/camera 全部四类。
- **`revision_conflict`**：`preset.revision` 或某个 module 的 `revision` 不满足 `expected*`。
- **`preset_missing`**：按 id 找不到 preset。
- **`duplicate_id`**：`modules`、`presets` 或 `unboundHudResources.layouts/themes` 中存在重复 id。
- **`HUD 快照无效`**：已解析快照中的 resolved preset 不可解析。

### 可运行的用法参考（代码片段路径）

- **Zod schema 示例**：`resourceRefSchema`、`assetRefSchema`、`release`、`portableTrackFields`、`track`、`group`、`music`、`tool`、`cameraSource`、`camera`、`visualColor`、`nativeHud`、`webHud`、`hud`、`scene`、`program`、`origin`、`common`、`module`、`binding`、`preset`、`resolvedHudSchema`、`snapshot`、`displayConfigSchema`、`documentSchema`。
- **assert/fallback 示例**：`assertSupportedHudModule(module)`、`fallbackHudPauseVisual(hud)`、`displayConfig(snapshot)`、`boundModules(preset, modules)`、`clonePreset(document, request, newId)`、`preparePreset(document, request, resolver, newRevision)`。

所有示例均可直接以路径定位到源码，无需复制代码正文。

**Section sources**
- [validation.ts:15-105](file://packages/broadcast-config/src/validation.ts#L15-L105)
- [validation.ts:137-220](file://packages/broadcast-config/src/validation.ts#L137-L220)
- [validation.ts:250-329](file://packages/broadcast-config/src/validation.ts#L250-L329)
- [model.ts:20-45](file://packages/broadcast-config/src/model.ts#L20-L45)
- [model.ts:260-396](file://packages/broadcast-config/src/model.ts#L260-L396)

## 结论

Broadcast Config 包通过「模型类型 + Zod schema」双层设计，把播送配置的领域语义与合法性检查彻底分离：`model.ts` 承担类型契约、并发令牌语义、模块绑定映射与快照构建，`validation.ts` 承担 JSON 形态的所有强约束。`boundModules` 是连接 `BroadcastPreset` 与 `ModuleRecord[]` 的桥梁，把四个 ModuleKind 一一映射到对应 schemaVersion 的真实模块实例；`preparePreset` 在此基础上完成 revision 一致性校验、能力断言、分辨率变更检测与 `lock`/`resolved` 组装。`BroadcastDisplayConfig` 以显式的三点结构（`activeRevision`、`hud`、`program`）实现公开显示投影，将生产级 audio 与 camera 数据排除在外。对于使用者而言，理解这三层职责即可在不触碰源码的前提下完成配置编写、排错与迭代。

**本节为总结性内容，未直接分析具体源文件，故不提供 Section sources。**