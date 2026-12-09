# 地图运镜头子 Orchestration

<cite>
**本文档引用的文件**   
- [packages/protocol/src/orchestration.ts](file://packages/protocol/src/orchestration.ts)
- [apps/companion/src/orchestoration/store.ts](file://apps/companion/src/orchestration/store.ts)
- [apps/companion/src/orchestration/director.ts](file://apps/companion/src/orchestration/director.ts)
- [apps/companion/src/orchestration/provider.ts](file://apps/companion/src/orchestration/provider.ts)
- [apps/companion/src/orchestration/tool-release.ts](file://apps/companion/src/orchestration/tool-release.ts)
- [apps/companion/src/orchestration/tool.ts](file://apps/companion/src/orchestration/tool.ts)
- [apps/companion/src/orchestration/camera-source.ts](file://apps/companion/src/orchestration/camera-source.ts)
- [apps/companion/src/orchestration/mulnx-clock.ts](file://apps/companion/src/orchestration/mulnx-clock.ts)
- [apps/companion/src/orchestration/routes.ts](file://apps/companion/src/orchestration/routes.ts)
- [apps/companion/src/broadcast-config/camera.ts](file://apps/companion/src/broadcast-config/camera.ts)
</cite>

## 目录

1. [文档目标与适用范围](#文档目标与适用范围)
2. [系统总览](#系统总览)
3. [Orchestration 数据契约](#orchestration-数据契约)
4. [预设加载与选择流程](#预设加载与选择流程)
5. [镜头自动切换规则](#镜头自动切换规则)
6. [从调用到 CS2 命令的执行链](#从调用到-cs2-命令的执行链)
7. [当前镜头与队列状态模型](#当前镜头与队列状态模型)
8. [多地图切换逻辑](#多地图切换逻辑)
9. [MulNX 不可用时的降级策略](#mulnx-不可用时的降级策略)
10. [故障排查指南](#故障排查指南)
11. [性能影响与优化建议](#性能影响与优化建议)
12. [结论](#结论)

## 文档目标与适用范围

本技术设计说明 Mizar 在《反恐精英 2》比赛中，如何根据预设把镜头动作交给 MulNX 插件并下发到游戏客户端。它覆盖以下关键内容：

- `OrchestrationPreset` 的校验、持久化和激活路径。
- `MulnxTool` 与版本资源生命周期如何被准备、校验和切换。
- 通过本地 HTTP API 触发预设激活或试播时，命令如何进入 `CameraDirector`。
- `CameraDirector` 如何维护当前镜头、请求队列、停止流程和跨地图切换边界。
- MulNX 连接失败、工具未就绪、镜头失效、游戏进程无响应和多地图错位场景的处理方式。
- 高频切换对 WebSocket 网关、CS2 进程和 CPU 的影响及缓解手段。

该系统采用分层结构：协议层只定义数据结构；编排存储层管理预设；导演层负责时序安全；提供者层只做受审计的单命令网关通信。这样使界面、配置层和业务决策不会直接操作游戏进程或网络通道。

## 系统总览

```mermaid
graph TB
    Interface["前端界面<br/>预设与操作入口"]
    Routes["编排路由层<br/>请求校验与视图聚合"]
    Store["预设与状态存储<br/>OrchestrationStore"]
    Director["镜头导演<br/>CameraDirector"]
    Tool["MulNX 工具层<br/>MulnxTool"]
    Provider["WebSocket 网关<br/>MulnxProvider"]
    CameraSource["镜头资源校验<br/>camera-source"]
    Clock["诊断时钟<br/>MulnxProgramClock"]

    Interface --> Routes
    Routes --> Store
    Routes --> Director
    Routes --> Tool
    Director --> Store
    Director --> Provider
    Tool --> CameraSource
    Clock --> Director
    Provider -->|已投入消息总线| Provider
```

**图示来源**

- [packages/protocol/src/orchestration.ts:1-126](file://packages/protocol/src/orchestration.ts#L1-L126)
- [apps/companion/src/orchestration/routes.ts:1-200](file://apps/companion/src/orchestration/routes.ts#L1-L200)
- [apps/companion/src/orchestration/store.ts:1-120](file://apps/companion/src/orchestration/store.ts#L1-L120)
- [apps/companion/src/orchestration/director.ts:1-200](file://apps/companion/src/orchestration/director.ts#L1-L200)
- [apps/companion/src/orchestration/tool.ts:1-120](file://apps/companion/src/orchestration/tool.ts#L1-L120)
- [apps/companion/src/orchestration/provider.ts:1-120](file://apps/companion/src/orchestration/provider.ts#L1-L120)
- [apps/companion/src/orchestration/camera-source.ts:1-109](file://apps/companion/src/orchestration/camera-source.ts#L1-L109)
- [apps/companion/src/orchestration/mulnx-clock.ts:1-58](file://apps/companion/src/orchestration/mulnx-clock.ts#L1-L58)

## Orchestration 数据契约

协议定义了镜头编排的数据格式。`OrchestrationPreset` 是编排根对象，包含固定字段标识、名称以及最多 32 个地图条目。每个地图条目声明：

- `map`：必须符合 `de_` 前缀命名规范。
- `pack`：对应的 MulNX 镜头包名称。
- `opening`：开场镜头及其最大持续时间。
- `rounds`：比赛回合镜头候选集合。
- `pauseCandidates`：战术暂停与技术暂停镜头。
- `stages`：热身、战术、技术、半场、地图胜利、整场比赛胜利等阶段镜头。

这些字段由 Zod schema 强制校验，其中：

| 字段 | 用途 | 限制 |
|---|---|---|
| `format` | 指明编排契约版本 | 必须为 `mizar.orchestration` |
| `version` | 契约版本号 | 固定为 1 |
| `name` | 方案显示名称 | 非空、不超过 120 字节且仅包含空格以上字符 |
| `maps` | 每张地图的镜头配置 | 最多 32 张，地图名不能重复 |
| `opening.maxMs` | 镜头最大时长 | 最低 500 毫秒，最高 60000 毫秒 |
| `rounds` | 单回合可用镜头 | 最多 64 条 |
| `stages` | 全局阶段镜头 | 六类阶段均可设为空 |

序列化后的完整预设不能超过 256 KiB。这套约束保证 UI 编辑器无法写入破坏后续资源匹配、数组越界或多地图匹配的畸形数据。

`OrchestrationStatus` 暴露给外部的是只读执行视图，包含：

- `control.mode`：`browser` 或 `native`。
- `control.state`：当前是否可以发送控制命令。
- `preparation`：`waiting`、`preparing`、`ready`、`error`。
- `request`：镜头播放或停止的确认状态。
- `current`：已发送但尚未确认结束的镜头宏名称。
- `message`：面向操作的友好提示。
- `isolated` 与 `pack`：当前地图是否具备经过校验的镜头包。

**本节来源**

- [packages/protocol/src/orchestration.ts:1-126](file://packages/protocol/src/orchestration.ts#L1-L126)

## 预设加载与选择流程

预设并不只是 JSON 文本，而是一个包含选择状态的配置单元。`OrchestrationStore` 同时管理：

- `activePresetId`：当前生效的方案标识。
- `preset`：当前选中预设对象的内存拷贝。
- `presets`：长期保存的候选预设数组。
- `automaticEnabled`：自动切换开关。
- `revision`：用于通知上游配置发生变化。
- `ready`：加载或持久化读取是否完成。

启动时，存储层先加载顶层 `settings.json`，仅解析布尔字段 `automaticEnabled`。随后尝试读取 `presets.json`。若该文件不存在，再迁移旧版 `preset.json`，并把结果写回新的预设目录结构。任何不合法的文件会被视为 ENOENT 以外的真实错误，防止损坏配置污染运行态。

每次修改都通过内部队列串行提交。写入前使用 schema 再次校验，并通过 `atomicJson` 确保磁盘状态不被半写文件污染。如果外部存在持久化持有者，则调用其 `commit` 方法，而不是绕过业务层直接落盘。

### 预设选择序列

```mermaid
sequenceDiagram
    participant Web as "前端"
    participant Route as "编排路由"
    participant Store as "OrchestrationStore"
    participant Music as "音乐模块"
    participant Director as "CameraDirector"

    Web->>Route: POST /operator/orchestration activate-preset
    Route->>Store: activatePreset(id, validate)
    Store->>Store: schema 校验与去重
    Store->>Store: atomicJson 落盘
    Store->>Director: preset 引用已更新
    Web->>Route: POST /operator/orchestration resume
    Route->>Director: command(resume, expected)
    Director->>Store: map(当前地图名)
    Director->>Director: prepare()
    Director-->>Web: status.ready 可等待触发
```

**图示来源**

- [apps/companion/src/orchestration/routes.ts:300-413](file://apps/companion/src/orchestration/routes.ts#L300-L413)
- [apps/companion/src/orchestration/store.ts:201-347](file://apps/companion/src/orchestration/store.ts#L201-L347)
- [apps/companion/src/orchestration/director.ts:500-605](file://apps/companion/src/orchestration/director.ts#L500-L605)

### 预设与镜头包的关联方式

预设中的 `map` 字段只记录地图标识和镜头包名称，不保存二进制内容。实际打包、签名和资源完整性由 `MulnxTool` 与 `camera-source.ts` 共同处理。

`camera-source.ts` 提供两阶段能力：

| 方法 | 输入 | 输出 | 作用 |
|---|---|---|---|
| `cameraSourceTreeSha256` | 原始素材目录 | 字符串摘要 | 生成不受转换器和机器环境影响的源码树指纹 |
| `verifyCameraConversion` | 原始素材目录、已转换目录 | 布尔值 | 验证 Mizar 转换器输出与预期目录结构一致 |

校验器拒绝符号链接、深度超过 8、条目超过 4096 的资源。单个文件或最终转换体积也设置 64 MiB 预算。转换后宏目录还会使用禁用快捷键的参考字节进行逐文件比对，避免第三方改动替换宏脚本。

`MulnxTool` 负责更高版本的兼容性检查、归档提取、Windows 安装布局验证，以及 CS2 注入器和相机系统资源的完整性确认。它要求发布标签与 `Beta2.2.1` 一致，下载 URL 必须严格指向已知仓库路径，提取产物必须包含 CS2 注入器、OBS 插件与 `CamPacks` 目录。

**本节来源**

- [apps/companion/src/orchestration/store.ts:1-200](file://apps/companion/src/orchestration/store.ts#L1-L200)
- [apps/companion/src/orchestration/camera-source.ts:1-109](file://apps/companion/src/orchestration/camera-source.ts#L1-L109)
- [apps/companion/src/orchestration/tool-release.ts:1-225](file://apps/companion/src/orchestration/tool-release.ts#L1-L225)
- [apps/companion/src/orchestration/tool.ts:1-200](file://apps/companion/src/orchestration/tool.ts#L1-L200)
- [apps/companion/src/broadcast-config/camera.ts:1-43](file://apps/companion/src/broadcast-config/camera.ts#L1-L43)

## 镜头自动切换规则

自动切换由 `CameraDirector.tick()` 驱动。它先比较 `program`、地图身份或连接代际，如果发生变化就重新初始化观看记录、上一轮计数、暂停 ID 和边缘基准。随后计算当前边缘：

1. 若处于暂停阶段，则以音乐 cue 为准。
2. 若处于热身，则统一归入热身阶段。
3. 若处于 live 且有有效回合数，则进入该回合阶段。

同一边缘键被去重跟踪，集合上限为 1024。当游戏事件重复时，不会反复重新播放相同 cue。

### 镜头命中优先级

```mermaid
flowchart TD
    Edge["计算当前比赛边缘"] --> Stage{"属于哪一阶段"}
    Stage -->|回合| RoundCheck["回合号大于历史最高且未被认领"]
    RoundCheck --> RoundShot{"地图有可用镜头"}
    RoundShot -->|否| Stop["不派发新镜头"]
    RoundShot -->|是| RandomPick["排除上一回合镜头并按随机挑选"]
    RandomPick --> Dispatch["进入派发流程"]
    Stage -->|战术或技术暂停| PauseShot["随机选取候选或回退到固定阶段镜头"]
    PauseShot --> Dispatch
    Stage -->|其他阶段| StageShot["按阶段映射镜头"]
    StageShot --> Dispatch
    Dispatch --> CheckGate{"导演能否发送"}
    CheckGate -->|否| Stop
    CheckGate -->|是| SendMacro["发送镜头宏播放命令"]
```

**图示来源**

- [apps/companion/src/orchestration/director.ts:201-330](file://apps/companion/src/orchestration/director.ts#L201-L330)
- [apps/companion/src/orchestration/director.ts:331-420](file://apps/companion/src/orchestration/director.ts#L331-L420)

### 为什么回合镜头需要随机选择

当一张地图的多回合镜头配置不止一个时，导演会从候选集中排除上一回合使用过的宏，再进行随机选择。这样可以避免同场连续重复机位；同时若过滤后仍为空，会退回整个候选列表，避免因上一次选择导致本轮完全无法切镜。

回合锁定也有额外语义：第一回合、仍在热身的玩家数据未就绪、或非自由时间阶段的观察，不会当作新一轮的普通切点。这样防止录制回放晚到的回合事件触发生效。

## 从调用到 CS2 命令的执行链

Mizar 没有直接调用操作系统进程来驱动 CS2。真正的镜头动作走一条受限通道：

```mermaid
sequenceDiagram
    participant Client as "调用方"
    participant Route as "编排路由"
    participant Store as "OrchestrationStore"
    participant Director as "CameraDirector"
    participant Provider as "MulnxProvider"
    participant CS2 as "CS2 游戏中的 MulNX"

    Client->>Route: POST /operator/orchestration configure
    Route->>Store: save(preset)
    Store-->>Route: 落盘成功
    Client->>Route: POST /operator/orchestration resume
    Route->>Director: command(resume)
    Director->>Store: map(地图名)
    Director->>Provider: send("CamPack/Apply", pack)
    Provider->>CS2: 已投入消息总线
    CS2-->>Provider: queued
    Provider-->>Director: queued
    Director->>Provider: packStatus()
    Provider->>CS2: CamPack/Status
    CS2-->>Provider: active pack
    Provider-->>Director: ready
    Director->>Provider: send("CamMacro/Play", macro)
    Provider->>CS2: 执行镜头宏
    CS2-->>Provider: queued
    Provider-->>Director: queued
```

**图示来源**

- [apps/companion/src/orchestration/routes.ts:300-413](file://apps/companion/src/orchestration/routes.ts#L300-L413)
- [apps/companion/src/orchestration/director.ts:331-520](file://apps/companion/src/orchestration/director.ts#L331-L520)
- [apps/companion/src/orchestration/provider.ts:1-281](file://apps/companion/src/orchestration/provider.ts#L1-L281)

### 网关命令边界

`MulnxProvider` 是一个带审计边界的单向网关。其受支持的命令包括：

| 命令 | 作用 | 返回语义 |
|---|---|---|
| `CamMacro/Play` | 播放指定镜头宏 | `queued`、`rejected`、`unknown` |
| `CamPack/Apply` | 应用当前地图的镜头包 | `queued`、`rejected`、`unknown` |
| `CamPack/Status` | 查询活跃镜头包是否空置 | 可能返回不支持 |
| `CamPlay/ClearForce` | 强制结束当前镜头 | 优先抢占未确认请求 |
| `System/Stop` | 关闭工具远程控制 | 完成后立即断开连接 |
| `CS2BootLoader/Launch` | 原生模式启动引导器 | 只在独立命令行模式下允许 |

单次请求带有超时，默认 1500 毫秒。未收到回复时会标记 `unknown`，并主动关闭连接以便下一轮探测。只有在 `CamPack/Apply` 返回 `queued` 后，才会继续请求状态，并验证状态中 `OnNewRoundEmpty`、`OnRoundStartEmpty`、`OnRoundEndEmpty` 三项均存在。

频道订阅也做了长度保护，大于 64 KiB 的消息会使连接被关闭，减少协议层异常带来的内存压力。

### 窗口与进程入口的职责边界

`MulnxTool` 负责启动前的 Windows 选项解析、视频窗口参数检查、CS2 安装位置、部署资源和版本切换。原生模式中，会话以租约形式维护，并在超时、主机变更或撤销时失效。浏览器模式则由 `CameraDirector.useBrowser()` 显式切换，不能混用。

命令本身不是由 `MulnxTool` 直接发给游戏。它只做资源与部署准备；真正下发到 `ws://127.0.0.1:55202` 的是 `MulnxProvider`。

**本节来源**

- [apps/companion/src/orchestration/provider.ts:1-281](file://apps/companion/src/orchestration/provider.ts#L1-L281)
- [apps/companion/src/orchestration/tool.ts:1-200](file://apps/companion/src/orchestration/tool.ts#L1-L200)
- [apps/companion/src/orchestration/routes.ts:201-399](file://apps/companion/src/orchestration/routes.ts#L201-L399)

## 当前镜头与队列状态模型

### 状态关系

```mermaid
stateDiagram-v2
    [*] --> 空闲
    空闲 --> 已提交 : "播放或停止请求已发出"
    已提交 --> 空闲 : "网关返回已接收"
    已提交 --> 排队中 : "停止抢占未完成播放"
    排队中 --> 空闲 : "清除完成并释放交接"
    空闲 --> 暂停 : "held 标记或人工接管"
    暂停 --> 空闲 : "继续等待自动触发"
    已提交 --> 错误 : "工具拒绝或未收到回应"
    错误 --> 等待准备 : "清理并回到准备阶段"
    空闲 --> 等待准备 : "地图或连接变化"
```

**图示来源**

- [apps/companion/src/orchestration/director.ts:1-200](file://apps/companion/src/orchestration/director.ts#L1-L200)
- [apps/companion/src/orchestration/director.ts:331-597](file://apps/companion/src/orchestration/director.ts#L331-L597)

### 关键变量职责

| 状态变量 | 含义 |
|---|---|
| `current` | 当前正在执行的镜头宏、期望截止时间和边缘键 |
| `handoff` | 在清屏过程中等待一次过渡机会的新镜头 |
| `clearing` | 是否已有未确认的强制停止请求 |
| `stopUnconfirmed` | 防止反复重复发起相同的未确认停止 |
| `held` | 人工接管后阻止自动播放 |
| `highestRound` | 已处理的最高回合号，避免老回放事件再次触发 |
| `previousMacro` | 上一回合使用的镜头宏，用于循环打散 |
| `seen` | 已消费事件键集合，上限 1024 |
| `request` | 外层可见的请求确认阶段 |
| `preparation` | 资源包应用与就绪阶段 |

### 取消重叠的设计

当存在未完成的镜头播放请求时，后续停止请求可以抢占它，但不会无限等待上层连接恢复。`CamPlay/ClearForce` 的错误被捕获为 `unknown`，然后仍然重置 `clearing`，避免整个定时器永久悬挂。一旦停止成功，`releaseHandoff()` 可能在 1 秒内补发被暂缓的一次新镜头，条件是当前上下文、连接代际和回合边缘仍然有效。

**本节来源**

- [apps/companion/src/orchestration/director.ts:1-200](file://apps/companion/src/orchestration/director.ts#L1-L200)
- [apps/companion/src/orchestration/director.ts:331-597](file://apps/companion/src/orchestration/director.ts#L331-L597)

## 多地图切换逻辑

当底层 `program` 或连接代际发生变化时，`tick()` 会判定地图切换。此时它会：

1. 清空 `seen`，因此同一地图下次进入 live 时也能重新感知开场。
2. 重置最高回合编号，避免新旧地图之间的回合号误判。
3. 重置暂停跟踪器。
4. 如果尚未进入热身、且不是第 0 回合，则标记已消费 `opening`。
5. 重新评估边缘，但不把它视为一次“新事件”，而是建立基线。
6. 将当前地图对应的镜头包加入下一次自动准备。

每轮自动准备都会调用 `verifyPack(mapName, pack)`，再用 `CamPack/Apply` 让 MulNX 挂载正确镜头。准备成功后才进入 `ready`，之后才允许 `dispatch()` 发送镜头宏。

如果两张地图共享同一镜头包，切换只会重新建立身份，不会重复下载资源。但如果镜头包已经变化，路由层会在准备阶段失败后重新设置 `error` 状态，并把消息改为提醒用户重新选择方案。

```mermaid
flowchart LR
    NewMap["检测到 program 或连接变化"] --> ClearSeen["清空事件观测记录"]
    ClearSeen --> ResetRound["重置上一回合边界"]
    ResetRound --> RebaseEdge["重算边缘作为基线"]
    RebaseEdge --> ReadyPack{"镜头包是否可用"}
    ReadyPack -->|否| Waiting["保持 waiting 并暂停自动派发"]
    ReadyPack -->|是| ApplyPack["发送 CamPack/Apply"]
    ApplyPack --> PackReady{"状态确认空置且匹配"}
    PackReady -->|否| Error["准备进入 error"]
    PackReady -->|是| Ready["进入 ready"]
    Ready --> Trigger["按 stage / round / pause 派发"]
```

**图示来源**

- [apps/companion/src/orchestration/director.ts:201-330](file://apps/companion/src/orchestration/director.ts#L201-L330)
- [apps/companion/src/orchestration/store.ts:300-347](file://apps/companion/src/orchestration/store.ts#L300-L347)

## MulNX 不可用时的降级策略

代码库中的降级行为是渐进而非静态硬编码的，可按阶段区分：

| 场景 | 系统行为 |
|---|---|
| `MulnxTool` 未安装或版本准备失败 | 不提供 `tool`，视图返回空工具信息，界面不应启用自动链路 |
| MulNX 已安装但 WebSocket 不可连 | `connect()` 超时后返回 `camera_connect_timeout`，`provider.connected` 变为 false |
| 频道订阅超时或协议帧过大 | 连接被关闭并报告 `camera_connect_failed`、`camera_disconnected` |
| 镜头宏发送无响应 | 请求返回 `unknown`，消息提示检查游戏连接 |
| 工具明确拒绝 | `rejected` 表示工具存在，但拒绝执行，消息提示检查运镜工具 |
| 资源包无效或变化 | 准备状态进入 `error`，不再自动派发 |
| 人工 `hold` 或 `finishProduction()` | 停止所有自动镜头，保留当前手动意图 |
| 浏览器联调模式 | 关闭原生模式并重置预准备阶段，等待重新连接 |

当自动切换所需的安全前置条件失败时，`canPrepare()` 会返回 false，并且 `tick()` 会判断：

- 当前仍有镜头在执行，则停止它；
- 否则把准备状态回落到 `waiting`；
- 如果尚未准备但已挂起，则发送停止请求以避免残留镜头继续播放。

因此，“降级”不等于忽略故障，而是先停止不可信的状态，再回到准备就绪的检查点。

### 浏览器模式与原生模式的区别

浏览器模式适合开发调试，但它不具备原生工具的游戏集成证据。`audition()` 在 demo 试听或 native 模式下有更严格的可用性检查；而普通自动播放需要生产模式、有效的程序身份、Telemetry 数据、已就绪资源包以及可用的网关。

**本节来源**

- [apps/companion/src/orchestration/director.ts:1-200](file://apps/companion/src/orchestration/director.ts#L1-L200)
- [apps/companion/src/orchestration/director.ts:500-605](file://apps/companion/src/orchestration/director.ts#L500-L605)
- [apps/companion/src/orchestration/provider.ts:1-200](file://apps/companion/src/orchestration/provider.ts#L1-L200)
- [apps/companion/src/orchestration/routes.ts:300-413](file://apps/companion/src/orchestration/routes.ts#L300-L413)

## 故障排查指南

### 镜头失效

镜头宏名称可能来自多个来源：`opening`、`rounds`、`pauseCandidates`、`stages`。若某类镜头缺失，应优先检查：

1. `OrchestrationPreset.maps` 中该地图是否存在。
2. `opening`、`rounds`、`stages.tactical` 等字段是否为空数组或 `null`。
3. 切换后 `store.map(map.name)` 是否仍返回匹配项。
4. `play()` 返回 false，可能是 `held`、`packing not ready`、`saving` 或已存在未完成的请求。

若错误为 `camera_shot_missing`，说明路由层收到的 stage 或 index 在预设中没有对应镜头。

### 游戏进程未响应

WebSocket 层对三种失败进行了不同标注：

- 发送后立即超时：返回 `unknown`，并关闭连接。
- 返回 `error: ... desc:`：返回 `rejected`。
- 协议帧长度超过 64 KiB：关闭连接。

排查顺序应为：

1. 查看 `status.control.state` 是否为 `blocked`。
2. 检查 `provider.connected` 与 `connection` 是否与预期代际一致。
3. 确认 `/local/v1/orchestration` 返回的 `current` 是否为空。
4. 若为 `unknown`，重启 CS2 或重新发起 `connect`。
5. 若为 `rejected`，检查 MulNX 插件版本是否支持当前命令。

### 多地图切换时镜头错位

最常见原因是新地图与旧地图使用了不同的镜头宏命名，但导演没有重新准备资源包。排查清单如下：

1. 地图名是否在 `OrchestrationPreset.maps` 中明确声明。
2. 切换时 `highestRound` 是否被重置。
3. 回合镜头是否正确过滤掉上一轮宏。
4. 打开录制日志或诊断回调中的 `camera_edge`、`camera_cue`、`camera_gateway` 信息。
5. 若在回放或 Demo 环境，确认 `demoAudition` 或 `production` 字段是否符合预期。
6. 若地图切换发生在播放中，检查 `handoff.edge` 与当前 `freezetime` 边缘是否一致。

### 停止未确认或请求卡住

`CamPlay/ClearForce` 具有抢占语义，可在未完成播放时强制停止。但如果 CS2 完全不回复，请求会在 1500 毫秒后变为 `unknown`。`stop()` 会清零 `clearing`，并把请求标记为 `unknown`，不会永久占用 `clearingRequest`。

若反复出现 `camera_stop_unconfirmed`，通常是因为上游多次在未得到确认的情况下继续调用停止。修复方向是先在界面展示 `request` 与 `message`，让用户看到已处于未确认阶段，而不是立即重试。

**本节来源**

- [apps/companion/src/orchestration/director.ts:201-605](file://apps/companion/src/orchestration/director.ts#L201-L605)
- [apps/companion/src/orchestration/provider.ts:1-281](file://apps/companion/src/orchestration/provider.ts#L1-L281)
- [apps/companion/src/orchestration/routes.ts:300-413](file://apps/companion/src/orchestration/routes.ts#L300-L413)

## 性能影响与优化建议

### 网络带宽

每次自动切镜会触发两次网关交互：

1. `CamPack/Apply` 携带镜头包标识。
2. `CamMacro/Play` 播放镜头宏。
3. 可选地通过 `CamPack/Status` 查询包状态。

这些命令都是小 JSON 负载，主要开销来自 TCP/WebSocket 帧和 CS2 内部的宏解释执行，而不是图片流或音频流。然而，如果每帧都重新 apply 镜头包，会把 CS2 中的相机子系统纳入持续解析。现有实现只在地图切换、`prepare()` 或 `play()` 之间检查包状态，从而降低带宽和进程压力。

### CPU 占用

高频镜头切换的 CPU 成本主要来自：

- 每帧 `tick()` 的比较与边缘计算。
- 媒体 cue 与暂停判定。
- `performance.now()`、JSON 解析和 Promise 调度。
- 如果频繁调用 `camerapack/status`，会增加 WebSocket 往返和 GC 压力。
- 每次预览或切换失败的错误分支可能重新创建 Promise 和日志对象。

可采用的优化方向包括：

| 项目 | 建议 |
|---|---|
| tick 频率 | 将 `tick()` 绑定在稳定的采集循环上，而不是 React render 路径 |
| `performance.now()` | 避免在批量渲染函数中直接调用；由调度层统一管理时间戳 |
| 地图切换 | 尽量合并 `CamPack/Apply`，不要对同一镜头包重复切换 |
| 状态同步 | 使用 `OrchestrationStatus` 的差异通知，避免全量刷新 |
| 资源校验 | 仅在 `map(pack)` 变化时执行 `verifyPack`，不要在每个 tick 中扫描磁盘 |
| 日志诊断 | 在生产环境中限制 diagnostic 输出密度，以免 I/O 阻塞网络回调 |

### 回退建议

当网络抖动频繁时，优先展示 `status.request` 与 `message`，不要盲目回退为固定机位。只有当 `held` 或 `nativeMode` 失败时才应转为手工模式；因为即使没有自动镜头，CS2 仍应由操作员决定镜头，而不应该静默切换到无关视角。

## 结论

Mizar 的地图运镜头子 Orchestration 以契约先行、状态隔离和网关收敛为核心。`OrchestrationPreset` 约束镜头配置；`OrchestrationStore` 串行管理预设与自动开关；`CameraDirector` 负责在安全的时序前提下选择镜头、停止冲突请求、处理跨地图切换；`MulnxProvider` 只承担固定命令集的最小网关。

自动切镜遵循阶段优先、回合防重、暂停候选和最近镜头打散的规则。地图切换时重新计算基础边界，并在应用资源包后再允许派发。多失败场景下，系统会选择暂停自动派发，而不是静默丢失镜头命令。

真实工作流应从预设激活开始：先调用 `activatePreset`，再通过 `resume` 进入自动模式；在需要人工验证时使用 `audition`。地图级镜头分发由导演自动完成，不应由上层为每张地图构造额外的“镜头切换命令”。当 MulNX 不可用时，系统保持在 `blocked` 或 `waiting`，并把控制权交回人工，而不是假设某个固定摄像头始终有效。