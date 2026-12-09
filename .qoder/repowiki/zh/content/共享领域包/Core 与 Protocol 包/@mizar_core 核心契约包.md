# @mizar/core 核心契约包

<cite>
**本文引用的文件**
- [packages/core/src/index.ts](file://packages/core/src/index.ts)
- [packages/core/src/map-name.ts](file://packages/core/src/map-name.ts)
- [packages/core/package.json](file://packages/core/package.json)
- [packages/core/tsconfig.json](file://packages/core/tsconfig.json)
- [apps/companion/src/operator/controller.ts](file://apps/companion/src/operator/controller.ts)
- [apps/companion/src/output/lineup-mismatch.ts](file://apps/companion/src/output/lineup-mismatch.ts)
- [apps/companion/src/output/projector.ts](file://apps/companion/src/output/projector.ts)
- [apps/companion/src/bp/local-draft.ts](file://apps/companion/src/bp/local-draft.ts)
- [packages/radar/src/default-map-geometry-provider.ts](file://packages/radar/src/default-map-geometry-provider.ts)
- [packages/radar/test/radar-game-data.test.ts](file://packages/radar/test/radar-game-data.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心导出契约](#核心导出契约)
4. [地图名称规范化 API](#地图名称规范化-api)
5. [运行期初始化与失败语义](#运行期初始化与失败语义)
6. [下游包使用方式](#下游包使用方式)
7. [向后兼容的地图别名比较](#向后兼容的地图别名比较)
8. [依赖与导入边界](#依赖与导入边界)
9. [性能与错误排查](#性能与错误排查)
10. [结论](#结论)

## 引言

`@mizar/core` 是 Mizar 工作区中的私有核心库。它对外暴露稳定的“子路径契约”，而不是把所有内部实现都挂到根导出上。对于下游包而言，最重要的两条约定是：

- 根路径只导出空对象和地图名称工具；运行时、身份、投影、序列进度、遥测等能力必须通过各自的子路径导入。
- 所有与 CS2 游戏内地图名相关的持久化键、比较键、资源键，都应该经过 `canonicalizeCs2MapName` 规范化，再通过 `cs2MapNamesEqual` 判断相等性。

本文不复制源码正文，而是用接口定义、调用流程图和具体导入位置，帮助初学者快速理解入口，同时为高级开发者说明返回值约定、失败分支以及与 `@cs2-toolkit/game-data` 的绑定关系。

## 项目结构

`packages/core` 采用按功能划分子目录的方式组织代码，包括运行时、身份、投影、匹配上下文、系列进度、遥测和游戏事件等。该包通过 `package.json` 的 `exports` 字段声明对外可用路径，并通过 `tsconfig.json` 将编译产物输出到 `dist` 目录。

```mermaid
graph TB
    CorePackage["@mizar/core"]
    RootExport["根导出<br/>仅包含地图名称工具"]
    RuntimeSubpath["@mizar/core/runtime"]
    IdentitySubpath["@mizar/core/identity"]
    ProjectionSubpath["@mizar/core/projection"]
    SeriesProgressSubpath["@mizar/core/series-progress"]
    TelemetrySubpath["@mizar/core/telemetry"]
    GameEventsSubpath["@mizar/core/game-events"]
    MatchContextSubpath["@mizar/core/match-context"]
    MapNameSubpath["@mizar/core/map-name"]
    GameDataService["@cs2-toolkit/game-data"]

    CorePackage --> RootExport
    CorePackage --> RuntimeSubpath
    CorePackage --> IdentitySubpath
    CorePackage --> ProjectionSubpath
    CorePackage --> SeriesProgressSubpath
    CorePackage --> TelemetrySubpath
    CorePackage --> GameEventsSubpath
    CorePackage --> MatchContextSubpath
    CorePackage --> MapNameSubpath
    MapNameSubpath --> GameDataService
```

**图表来源**
- [packages/core/package.json:1-56](file://packages/core/package.json#L1-L56)
- [packages/core/src/index.ts:1-5](file://packages/core/src/index.ts#L1-L5)
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

**本节来源**
- [packages/core/package.json:1-56](file://packages/core/package.json#L1-L56)
- [packages/core/tsconfig.json:1-9](file://packages/core/tsconfig.json#L1-L9)

## 核心导出契约

### 根路径导出

根导出被设计成最小集：

| 导出的位置 | 当前值 | 用途 |
|---|---|---|
| 根路径默认导出 | 空对象 | 占位式兼容层，明确表达“其他内容请走子路径” |
| `canonicalizeCs2MapName` | 地图名称规范化函数 | 将外部地图字符串转为稳定键 |
| `cs2MapNamesEqual` | 地图名称比较函数 | 在忽略大小写、空白和未知映射时进行相等判断 |

根导出文件显式引入并重新导出地图名称工具，同时保留一个显式的空导出。这种写法让类型检查器不会把内部文件误认为公开 API。

### 支持的子路径

`package.json` 中注册的子路径包括运行时、遥测、游戏事件、匹配上下文、身份、地图名称、系列进度和投影。这些路径共同构成下游包的导入契约，但只有地图名称相关工具出现在根路径中。

| 子路径 | 导出类型 | 典型下游使用者 |
|---|---|---|
| `@mizar/core` | 空对象 + 地图名称工具 | 直接获取地图名称规范化 API |
| `@mizar/core/map-name` | 地图名称规范化 API | BP 模型、地图几何提供者、输出比对 |
| `@mizar/core/runtime` | 运行时能力 | Companion 应用初始化 |
| `@mizar/core/identity` | 身份比对逻辑 | 阵容差异判定 |
| `@mizar/core/projection` | 投影常量与模型 | BP 序列、雷达投影 |
| `@mizar/core/series-progress` | 序列进度类型与命令 | 选手控制台操作 |
| `@mizar/core/telemetry` | 遥测契约 | 数据上报 |
| `@mizar/core/game-events` | 游戏事件契约 | 事件消费 |
| `@mizar/core/match-context` | 匹配上下文契约 | 匹配绑定 |

**本节来源**
- [packages/core/src/index.ts:1-5](file://packages/core/src/index.ts#L1-L5)
- [packages/core/package.json:1-56](file://packages/core/package.json#L1-L56)

## 地图名称规范化 API

### 公共接口

`map-name.ts` 导出两个函数。

| 函数 | 输入 | 返回值 | 主要职责 |
|---|---|---|---|
| `canonicalizeCs2MapName` | 任意字符串 | 标准化后的非空字符串，或空串返回 `null` | 归一化空白与大小写，并把已知地图解析为真实 ID |
| `cs2MapNamesEqual` | 两个字符串 | `true` 或 `false` | 用规范化结果做等价比较 |

#### 规范化步骤

`canonicalizeCs2MapName` 的处理顺序如下：

1. 去掉首尾空白。
2. 转换为全小写。
3. 把连续空白归一化为单个空格。
4. 如果结果为空字符串，返回 `null`。
5. 把已规范化的字符串交给 `resolveSnapshot` 提供的快照与 `resolveMapId` 查找地图 ID。
6. 找不到真实地图时返回原始规范化字符串，即“透传回退”。

这意味着返回值并不一定是 `@cs2-toolkit/game-data` 中的最终地图 ID。只有当映射存在时，才会得到真实 ID；否则会得到去重空白、全小写的原始输入。因此，`null` 表示“不是有效的非空地图名称”，而字符串可能是真实地图 ID，也可能是无法识别的输入。

#### 比较语义

`cs2MapNamesEqual` 分别对左右两边执行规范化，然后要求两边都不为 `null` 且结果完全相同。这个行为特别适合地图别名比较：既容忍大小写和多余空白，也容忍两个不同但都未识别的别名保持一致；但对空输入会保守地返回 `false`。

```mermaid
flowchart TD
    Start["接收地图名称输入"] --> TrimLower["去除首尾空白<br/>转小写"]
    TrimLower --> Collapse["连续空白归一化为单空格"]
    Collapse --> Empty{"是否为空串"}
    Empty -->|"是"| ReturnNull["返回 null"]
    Empty -->|"否"| Resolve["通过 game-data snapshot 查找地图 ID"]
    Resolve --> Found{"找到真实地图 ID"}
    Found -->|"是"| ReturnId["返回真实地图 ID"]
    Found -->|"否"| ReturnPassthrough["返回规范化字符串"]
```

**图表来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

### 调用时序

`canonicalizeCs2MapName` 本身不做额外同步 I/O。真正的 snapshot 读取发生在模块被首次加载时，由 `resolveSnapshot({ mode: 'realtime', allowRealtimeFallback: true })` 完成。随后每一次调用都只是普通计算加一次快照查找。

```mermaid
sequenceDiagram
    participant Downstream as "下游包"
    participant MapModule as "map-name.ts"
    participant GameData as "@cs2-toolkit/game-data"
    participant Resolver as "resolveMapId"

    Downstream->>MapModule: 导入 map-name
    MapModule->>GameData: resolveSnapshot(realtime, allowRealtimeFallback)
    GameData-->>MapModule: snapshot 或 null
    Note over MapModule: snapshot 为 null 时抛出启动错误
    Downstream->>MapModule: canonicalizeCs2MapName(input)
    MapModule->>MapModule: trim + toLowerCase + 压缩空白
    MapModule->>GameData: resolveMapId(snapshot, normalized)
    GameData-->>MapModule: 真实地图 ID 或 undefined
    MapModule-->>Downstream: 真实地图 ID、规范化原值或 null
```

**图表来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

**本节来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

## 运行期初始化与失败语义

`resolveSnapshot` 以 `realtime` 模式运行，并且允许 real-time fallback。这代表 snapshot 来自实时运行的 CS2 进程；如果实时快照不可用且 fallback 仍不可用，则返回 `null`。此时构造函数所在模块会立即抛出异常：

> Failed to resolve @cs2-toolkit/game-data snapshot for map-name

这意味着不能假设只要依赖了 `@mizar/core/map-name` 就能安全地在任何环境里使用。Companion 和 CLI 的启动顺序中，必须先保证 CS2 观察数据可用，再创建可能触发该模块顶层初始化的对象。

```mermaid
stateDiagram-v2
    [*] --> 模块加载
    模块加载 --> 请求快照 : "resolveSnapshot(realtime)"
    请求快照 --> 实时可用 : "snapshot 不为 null"
    请求快照 --> 快照为空 : "fallback 不可用"
    实时可用 --> 可调用 : "继续构造游戏数据引用"
    快照为空 --> 抛出启动错误 : "抛出 Error"
    抛出启动错误 --> 应用启动失败 : "Companion 或测试提前崩溃"
    可调用 --> 后续调用 : "canonicalizeCs2MapName 和 cs2MapNamesEqual"
```

**图表来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

### 常见误用

以下做法容易在启动阶段或比较阶段产生问题：

| 误用场景 | 原因 | 推荐做法 |
|---|---|---|
| 在模块顶层直接导入地图名称模块并使用其实例化逻辑 | `resolveSnapshot` 可能在无 CS2 实时数据时抛错 | 把初始化放在确定有运行时的位置 |
| 把未规范化字符串作为 HUD Widget ID | 大小写和空白会导致同一张地图生成多个键 | 先调用 `canonicalizeCs2MapName`，并在值为 `null` 时使用稳定后备键 |
| 直接用 `===` 比较 `mapName` 字符串 | 上游可能带有前导空白、多余空白或不同大小写 | 使用 `cs2MapNamesEqual` 或双方都使用规范化结果 |
| 认为返回值一定是真实地图 ID | 未知地图名称会原样返回规范化字符串 | 根据业务需求区分 `null`、真实 ID 和透传字符串 |
| 在断网或离线回放中对地图键做严格字符串比较 | 离线数据可能不含实时 snapshot 映射 | 优先依赖规范化一致性的透传回退策略 |

**本节来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

## 下游包使用方式

Companion 已经在多个位置使用 `@mizar/core/map-name`。这些位置代表了官方内部对“规范化键”的统一态度。

### 本地 BP 模型

本地 BP 草稿会先把地图池、禁选和选取结果全部交给 `canonicalizeCs2MapName`，再进行校验和去重。这样 BP 池、ban/pick 列表、侧边选择以及队伍视角都可以基于相同的规范化键处理。

```mermaid
flowchart TD
    DraftInput["BP 输入"] --> NormalizePool["规范化地图池"]
    DraftInput --> NormalizeBans["规范化禁选"]
    DraftInput --> NormalizePicks["规范化选取"]
    NormalizePool --> ValidatePool["校验地图数量与去重"]
    NormalizeBans --> BuildEvidence["依据禁用和选边构建证据"]
    NormalizePicks --> BuildEvidence
    ValidatePool --> ProduceManifest["生成广播清单"]
    BuildEvidence --> ProduceManifest
```

**图表来源**
- [apps/companion/src/bp/local-draft.ts:1-200](file://apps/companion/src/bp/local-draft.ts#L1-L200)

### 输出投影与阵容比对

输出投影负责把比赛状态投影为协议版本。它在判断地图是否超出正式比赛图范围，以及在核对阵容是否存在仅地图不匹配的情况时，使用程序当前图名、预期图名和进行中图名进行对比。

`hasLineupMismatchOnly` 明确要求预期图和进行中的地图名都与当前程序图名保持相等。这里的比较使用了 `cs2MapNamesEqual`，从而避免因大小写或历史别名带来的误判。

**本节来源**
- [apps/companion/src/output/projector.ts:1-200](file://apps/companion/src/output/projector.ts#L1-L200)
- [apps/companion/src/output/lineup-mismatch.ts:1-85](file://apps/companion/src/output/lineup-mismatch.ts#L1-L85)

### 系列进度绑定的地图查询

选手控制器的系列绑定查询会用 `canonicalizeCs2MapName(operator.runtime.mapName)` 把运行时地图名规范化，再在序列进度中找到匹配的待选地图和目标位置。若映射结果为 `null`，则视为尚未获得可识别地图数据。

```mermaid
sequenceDiagram
    participant Client as "本地 Web 客户端"
    participant OperatorController as "运算符控制器"
    participant Progress as "系列进度"
    participant Runtime as "运行时地图名"
    participant MapName as "map-name 工具"

    Client->>OperatorController: 查询 /local/v1/series-binding
    OperatorController->>Runtime: 读取 mapName
    OperatorController->>MapName: canonicalizeCs2MapName(mapName)
    MapName-->>OperatorController: 规范化地图名或 null
    OperatorController->>Progress: 查询 pending 或 current 地图
    Progress-->>OperatorController: 目标 mapOrder
    OperatorController-->>Client: 修订号、阻塞原因与可选目标
```

**图表来源**
- [apps/companion/src/operator/controller.ts:1-166](file://apps/companion/src/operator/controller.ts#L1-L166)
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

**本节来源**
- [apps/companion/src/operator/controller.ts:1-166](file://apps/companion/src/operator/controller.ts#L1-L166)

### 雷达与测试覆盖

Radar 包的默认地图几何提供者在获取地图信息前也对地图名做了规范化。配套单元测试覆盖了已知地图 ID、前后空白和纯空白三种情况，说明 API 期望下游始终传入规范化结果。

| 测试输入 | 期望行为 |
|---|---|
| `Dust II` | 映射为 `de_dust2` |
| 带前后空白的自定义地图名 | 返回规范化后的自定义地图名 |
| 全空白字符串 | 返回 `null` |

**本节来源**
- [packages/radar/src/default-map-geometry-provider.ts:1-62](file://packages/radar/src/default-map-geometry-provider.ts#L1-L62)
- [packages/radar/test/radar-game-data.test.ts:1-40](file://packages/radar/test/radar-game-data.test.ts#L1-L40)

## 向后兼容的地图别名比较

CS2 的地图别名长期存在变化。早期记录可能写成 `de_nuke`、`Nuke`、` de_inferno ` 等形式，而新 snapshot 可能只认识 `de_nuke`。`canonicalizeCs2MapName` 的回退行为正好支持这一兼容需求：

1. 对旧名称和新名称都调用 `canonicalizeCs2MapName`。
2. 如果两边都能映射到同一真实地图 ID，则视为相等。
3. 如果两边都无法映射，则仍会按照规范化后的字符串保持一致性，使“同样错误的历史别名”互相兼容。
4. 如果任意一边是空输入，则视为不相等。

推荐的向后兼容算法如下：

```mermaid
flowchart TD
    A["读取旧名称"] --> Left["canonicalizeCs2MapName(旧名称)"]
    B["读取新名称"] --> Right["canonicalizeCs2MapName(新名称)"]
    Left --> LeftNotNull{"左值非 null"}
    Right --> RightNotNull{"右值非 null"}
    LeftNotNull -->|否| Different["标记为不相等"]
    RightNotNull -->|否| Different
    LeftNotNull -->|是| Compare{"规范化值相等"}
    RightNotNull -->|是| Compare
    Compare -->|是| Same["标记为相同地图"]
    Compare -->|否| Different
```

**图表来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)

### 在资源键中的实践

如果 HUD Widget ID、资源键、配置索引需要唯一稳定标识，建议采用统一规则：

- 先调用 `canonicalizeCs2MapName(value)`。
- 若返回 `null`，改用 `value.trim().toLowerCase()` 或其他业务后备键。
- 不要把 UI 显示值直接当作存储键。
- 不把用户输入的临时文本传给资源系统或持久化层。

### 在 match context 中的实践

match context 中已经出现 `mapName`、`mapId`、`executionMapEpoch` 等多重字段。比较时应避免只比较 `program.map.name` 与 `binding.context.maps[].mapName` 这样的原始字符串；应使用地图名称工具或双方预先规范化的键。这样即使上游数据来自不同版本、不同采集周期，也能保持稳定匹配。

## 依赖与导入边界

`@mizar/core` 的外部依赖很克制：地图名称模块依赖 `@cs2-toolkit/game-data` 用于读取实时 snapshot 和解析地图 ID。内部运行时、遥测、身份等逻辑并不通过根路径暴露，而是通过独立子路径暴露。

```mermaid
graph LR
    CoreIndex["@mizar/core/src/index.ts"]
    MapNameModule["@mizar/core/src/map-name.ts"]
    GameData["game-data"]
    Companion["Companion 下游"]
    Radar["Radar 下游"]
    Protocol["@mizar/protocol"]

    Companion --> MapNameModule
    Companion --> CoreIndex
    Radar --> MapNameModule
    MapNameModule --> GameData
    CoreIndex --> MapNameModule
    Companion --> Protocol
```

**图表来源**
- [packages/core/src/index.ts:1-5](file://packages/core/src/index.ts#L1-L5)
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [packages/core/package.json:1-56](file://packages/core/package.json#L1-L56)

**本节来源**
- [packages/core/src/index.ts:1-5](file://packages/core/src/index.ts#L1-L5)
- [packages/core/package.json:1-56](file://packages/core/package.json#L1-L56)
- [apps/companion/src/bp/local-draft.ts:1-200](file://apps/companion/src/bp/local-draft.ts#L1-L200)
- [apps/companion/src/output/lineup-mismatch.ts:1-85](file://apps/companion/src/output/lineup-mismatch.ts#L1-L85)
- [packages/radar/src/default-map-geometry-provider.ts:1-62](file://packages/radar/src/default-map-geometry-provider.ts#L1-L62)

## 性能与错误排查

### 性能特性

- 模块加载只会调用一次 `resolveSnapshot`。
- 每次 `canonicalizeCs2MapName` 执行的是字符串处理和一次 snapshot 查找。
- 快照查找由 `@cs2-toolkit/game-data` 实现；`@mizar/core` 本身没有重复启动 CS2 连接或网络请求。
- `cs2MapNamesEqual` 会做两次规范化，适合少量关键比较；大量循环比较时可以先缓存规范化结果。

### 常见问题排查

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| 启动时报出 snapshot 解析失败 | CS2 未运行，或 realtime fallback 仍不可用 | 推迟初始化，确保观察数据就绪后再加载地图名称模块 |
| 同一张地图有多个配置条目 | 直接使用原始 `mapName` 作为键 | 先规范化，再结合后备键 |
| 地图名称比对在不同环境不稳定 | 直接比较字符串或跳过规范化 | 使用 `cs2MapNamesEqual`，或在调用处统一规范化 |
| BP 地图池校验失败 | 输入包含未被 snapshot 识别的名称 | 检查地图名称拼写、空白和赛事地图列表 |
| 选手控制台无法绑定当前图 | 运行时地图名为 `null` 或 telemetry 未就绪 | 等待地图数据、身份核验和系列进度刷新 |

**本节来源**
- [packages/core/src/map-name.ts:1-26](file://packages/core/src/map-name.ts#L1-L26)
- [apps/companion/src/operator/controller.ts:1-166](file://apps/companion/src/operator/controller.ts#L1-L166)
- [apps/companion/src/output/lineup-mismatch.ts:1-85](file://apps/companion/src/output/lineup-mismatch.ts#L1-L85)
- [apps/companion/src/bp/local-draft.ts:1-200](file://apps/companion/src/bp/local-draft.ts#L1-L200)

## 结论

`@mizar/core` 的公开契约可以概括为三点：

1. 根路径只暴露空对象和地图名称工具；运行时、身份、投影、序列进度和遥测必须通过各自子路径导入。
2. 地图名称必须使用 `canonicalizeCs2MapName` 规范化，再用 `cs2MapNamesEqual` 或规范化结果进行比较；返回值可能是真实地图 ID、规范化原值或 `null`。
3. 模块会以 `realtime` 模式加载 `@cs2-toolkit/game-data` snapshot，首次不可用时抛出明确的启动错误；Companion 和 CLI 应在具备实时数据的环境里完成此类模块的初始化。

遵循上述约定后，Mizar 可以在新旧地图别名、不同大小写和多余空白之间保持稳定键，同时避免把临时字符串误用作持久化键或组件 ID。