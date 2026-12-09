# Fastify 应用装配与路由映射

<cite>
**本文引用的文件**
- [apps/companion/src/app.ts](file://apps/companion/src/app.ts)
- [apps/companion/src/server.ts](file://apps/companion/src/server.ts)
- [apps/companion/src/app-options.ts](file://apps/companion/src/app-options.ts)
- [apps/companion/src/support/session-journal.ts](file://apps/companion/src/support/session-journal.ts)
- [apps/companion/src/demo-test/controller.ts](file://apps/companion/src/demo-test/controller.ts)
- [packages/protocol/src/desktop-ipc.generated.ts](file://packages/protocol/src/desktop-ipc.generated.ts)
- [packages/protocol/src/desktop-ipc.ts](file://packages/protocol/src/desktop-ipc.ts)
- [scripts/qualification/product-runtime.mjs](file://scripts/qualification/product-runtime.mjs)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组合入口](#核心组合入口)
4. [CompanionAppOptions 可选依赖分组](#companionappoptions-可选依赖分组)
5. [启动与装配顺序](#启动与装配顺序)
6. [关键构造职责](#关键构造职责)
7. [控制器暴露的职责与对外端点清单](#控制器暴露的职责与对外端点清单)
8. 权限边界：companion 与 desktop IPC
9. [会话日志记录字段清单](#会话日志记录字段清单)
10. [调试与装配失败定位](#调试与装配失败定位)
11. [结论](#结论)

## 引言

本节聚焦 `buildApp(options)` 这一唯一 Fastify 应用装配入口。它接受 `CompanionAppOptions`，把资源、输出、投影、节目场景、匹配上下文、更新、支持日志等子系统组装进一个可测试的 FastifyInstance；生产进程通过 `server.ts` 构建参数后调用该函数，演示与资格验证脚本也直接复用同一入口进行最小化组合。

文档只描述组合职责与对外能力边界，不展开各子系统的内部业务实现。

## 项目结构

`buildApp` 位于 companion 应用源码根目录；`server.ts` 负责解析环境变量、实例身份、输出配置和信号处理，并最终调用 `buildApp`；可选依赖类型集中在 `app-options.ts`；会话诊断写入 `support/session-journal.ts`。

```mermaid
graph TB
  Server["server.ts<br/>环境变量与生命周期"] --> BuildApp["app.ts<br/>buildApp 组合入口"]
  Options["app-options.ts<br/>CompanionAppOptions"] --> BuildApp
  BuildApp --> HttpHost["createLocalHttpHost<br/>Fastify 实例与 SessionJournal"]
  BuildApp --> Output["output/website-lifecycle.ts<br/>WebsiteOutput"]
  BuildApp --> Projection["projections/projection-coordinator.ts"]
  BuildApp --> Cue["projections/program-cue-coordinator.ts"]
  BuildApp --> Scenes["program-scenes/*"]
  BuildApp --> Match["match-context/runtime.js"]
  BuildApp --> Obs["obs/runtime.js"]
  BuildApp --> Support["support/*"]
  Qualification["qualification/product-runtime.mjs"] --> BuildApp
```

**图表来源**
- [apps/companion/src/app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)
- [apps/companion/src/server.ts:200-354](file://apps/companion/src/server.ts#L200-L354)
- [apps/companion/src/app-options.ts:1-91](file://apps/companion/src/app-options.ts#L1-L91)

## 核心组合入口

`buildApp` 返回 FastifyInstance，并在实例可用前完成以下职责：

1. 读取演示恢复标记并创建演示状态保护。
2. 创建 `ProgramRuntime` 或复用传入选项。
3. 初始化运行时证据存储、会话日志、观察者运行时。
4. 创建网站输出、投影协调器、节目提示协调器。
5. 创建 OBS 适配器、节目场景控制器、匹配上下文、生产控制器。
6. 注册本地 Web、HUD、BP、节目、匹配、更新、支持和诊断路由。
7. 在 `onReady` 钩子中恢复试播状态或正式比赛绑定。
8. 挂载产品停止、关闭监控和性能上报能力。

`buildApp` 的副作用应尽可能通过回调和注入服务表达，而非直接修改全局单例，这样 demo-test 与 qualification 脚本才能用同一入口构造隔离环境。

**本节来源**
- [apps/companion/src/app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)
- [apps/companion/src/app.ts:201-644](file://apps/companion/src/app.ts#L201-L644)

## CompanionAppOptions 可选依赖分组

| 分组 | 关键字段 | 用途说明 |
|---|---|---|
| 基础运行环境 | `host`、`port`、`webRoot`、`logger`、`productRuntime`、`debugEvidenceStore`、`debugClock` | 监听地址、静态资源、日志开关、产品身份与运行期调试快照。 |
| 数据持久 | `seriesProgressCheckpointStore`、`reliableOutboxPath`、`matchContextBinding`、`matchManifestPath`、`localTournamentPath` | 系列进度、可靠输出信箱、比赛绑定与本地赛事库路径。 |
| 观察者与投影 | `observerSettingsPath`、`workspaceObserver`、`projectionCoordinator`、`cstvSources`、`matchContextBinding`、`projectionNowMonotonicMs` | 观察者设置、工作区观察、外部投影协调器和时间戳来源。 |
| 输出与消息 | `liveSink`、`reliableSink`、`rivalhubConnection`、`outbound`、`deliveryConsumers` | 在线输出、可靠投递、RivalHub 连接和消费者健康源。 |
| 程序与录制 | `programRuntime`、`producerInstanceId`、`recorder`、`readObsCaptureEvidence` | 节目运行时、生产者实例、捕获录制、OBS 捕获证据。 |
| 媒体与素材 | `steamAvatars`、`resources`、`builtinMusicPack`、`mulnxCamPacksRoot`、`mulnxBundle` | Steam 头像、官方资源包、内置音乐与相机资源。 |
| HUD 与广播 | `hudConfigPath`、`hudConfigStore`、`obsConfigPath`、`broadcastConfig` | HUD 配置、OBS 配置、广播配置运行时依赖。 |
| 支持与诊断 | `supportLogsDirectory`、`supportJournal`、`diagnosticsEndpoint`、`diagnosticsFetch`、`diagnosticsEndpointSource` | 支持目录、会话日志、诊断上传地址与 fetch 替换。 |
| GSI 与遥测 | `gsiToken`、`clock`、`onAcceptedRaw`、`onObservation`、`onGsiDiagnostics` | GSI 入口鉴权、时钟以及原始输入、观测与诊断回调。 |
| 更新与产品 | `updates`、`onSeriesProgressDiagnostic`、`mizarCommit` | 安装更新、系列进度诊断与制品信息。 |
| 测试与调试 | `rehearsalFixturePath`、`bpNowMonotonicMs`、`demoMarkerPath`、`recovery` | 重 rehearsal 固定数据、BP 时钟与演示恢复元数据。 |

这些字段大部分为可选依赖，使同一 `buildApp` 既可用于真实产品，也可用于仅加载必要路由与状态的单元测试、演示模式和资格验证流程。

**本节来源**
- [apps/companion/src/app-options.ts:1-91](file://apps/companion/src/app-options.ts#L1-L91)

## 启动与装配顺序

启动阶段可分为四个层级：

1. **进程层**。`server.ts` 校验环境变量、HTTP 输出配置、GSI token、采集器与 RivalHub 连接，然后创建 `SessionJournal` 和 `ProductRuntime`。
2. **组合层**。调用 `buildApp`，构建 HTTP 主机、日志、会话日志、程序运行时与证据存储。
3. **子系统层**。按依赖顺序构造输出服务、投影协调器、节目提示协调器、OBS 运行时、节目场景控制器、匹配上下文和生产控制器。
4. **路由层**。依次注册本地 Web、HUD、BP、节目场景、生产、匹配、在线匹配、更新、支持、诊断和 GSI 入口路由。

```mermaid
flowchart TD
  Env["解析 HOST、PORT、WEB_ROOT<br/>MIZAR_ 环境变量"] --> Validate["校验 GSI_TOKEN 与 HTTP 输出配置"]
  Validate --> Recorder["初始化捕获录制或停用录制器"]
  Recorder --> Journal["创建 SessionJournal 并记录 service_configuration"]
  Journal --> AppBuild["调用 buildApp 组装 Fastify"]
  AppBuild --> Subsystems["构造输出、投影、节目、OBS 与生产"]
  Subsystems --> Routes["注册全部控制器路由"]
  Routes --> Listen["监听端口"]
  Listen --> Ready["触发 onReady：恢复试播或正式绑定"]
```

**图表来源**
- [apps/companion/src/server.ts:200-354](file://apps/companion/src/server.ts#L200-L354)
- [apps/companion/src/app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)

## 关键构造职责

### createLocalHttpHost

该构造提供 Fastify 实例、请求级会话日志上下文、性能上下文和 `SessionJournal`。它是所有控制器共享的日志、宿主信息和诊断记录基础。

### registerNativeProgramChat

注册原生聊天输入通道，把系统事件写入 `ProgramChat`，并将刷新动作挂到投影刷新回调。其输出会经投影协调器发布给订阅者，而不直接操作 GUI。

### createBusinessJournal

面向产出物的业务日志对象。网站输出、产品确认、程序自动化和资源激活相关事实都会经它记录，并把结构化证据追加到支持目录中的会话文件。

### connectWebsiteBusinessEvidence

把 RivalHub 连接的业务证据桥接到业务日志与会话日志中，使在线匹配和交付过程可在支持日志中追溯。

### registerCompanionStaticWeb

将 companion 自身静态页面、Web 资源与资源商店前端暴露到本地服务。资源商店内容可以延迟读取，以便演示模式或单元测试使用更轻量的资源实现。

### createHudConfigRuntime 与 programRuntime.bindContext

HUD 运行时封装 HUD 配置文件的生命周期、合并规则与工作区观察。绑定上下文时，若处于演示恢复分支，则暂时不关联实际输出上下文；否则将线上比赛的 `context` 与 `origin` 注入程序运行时，确保后续投影、时间和录制以正确会话为基准。

### createProjectionCoordinator 的 observerAssist.observe 与 outputService.setCurrent

`createProjectionCoordinator` 是投影管线中枢。每当生成新的投影包时：

1. 调用 `observerAssist.observe(bundle.program)`，向观察者异步发送当前节目投影。
2. 调用 `outputService.setCurrent(bundle, outputBinding)`，把新帧交给网站输出服务。

这两个回调共同体现“观察者”与“输出”之间的清晰分工：观察者消费只读投影，输出服务负责帧投递、缓存、重新播放和重试。

### createProgramCueCoordinator

节目提示协调器把 CSTV 节目流与投影时间轴对齐，并在运行时发生变化后通知投影发布和节目画面刷新。它也参与演示模式和自动导播状态判断。

### startProgramAutomation

自动化导播会在准备、直播和停机阶段之间切换节目画面，并在有会话日志时记录自动化执行轨迹。其决策受生产控制器的可用性约束。

### connectProgramScenes

把场景控制器、OBS 适配器、广播资源和游戏音频组合起来，并向支持子系统暴露捕获证据查询接口。

### createProduction

生产控制器决定是否可以开始直播、暂停自动导播、启用资源切换、保存退出状态，并向节目场景、OBS 和投影子系统暴露统一的运行态控制面。

### registerMatchStores、registerMatchControl、registerOnlineMatchControl

- `registerMatchStores` 负责本地赛事库持久化和可用性视图。
- `registerMatchControl` 暴露本地比赛选择、临时回放和本地选手控制。
- `registerOnlineMatchControl` 通过 RivalHub 暴露线上赛事选择与绑定，并允许输出服务依据匹配状态改变输出行为。

### registerBpRuntime 系列

包括 BP 工作空间、演示状态、呈现设置和本地 BP API。它们主要用于非直播环境下的后台制作和快速验证。

### registerBroadcastOwners

当存在 OBS 配置文件时，注册广播资源所有权接口。它暴露音乐包、摄像头资源包、HUD 配置和资源列表的管理入口，但真正的文件系统写入需经过桌面 IPC 授权。

### registerProductStartupConfirmation

在产品模式中注册启动确认路由，避免 OBS 或其他外部进程在未满足条件时进入不可逆状态。

### registerProductStop

注册产品停止入口。停止时会触发生产关闭、更新任务清理和守护定时器检查，确保 companion 不会长时间残留。

### registerUpdateRoutes

更新路由需要 `manager` 和 `productRuntime.controlToken`，并允许从浏览器或本地界面触发下载、安装和停止准备动作。更新后的安装器写入属于桌面端特权。

### registerSupportRuntime

支持路由暴露诊断快照、最近请求、宿主错误、投影快照、程序状态、GSI 配置、更新状态和资源列表。这是排查运行期问题最直接的入口。

### registerOperationDiagnostics

操作诊断在每次请求结束后汇总耗时和结果，并以定期刷新方式写入会话日志。`controlState` 快照保证写入内容是最后一次已知状态，而不是可能已被变更的内部对象。

**本节来源**
- [apps/companion/src/app.ts:201-644](file://apps/companion/src/app.ts#L201-L644)
- [apps/companion/src/server.ts:200-354](file://apps/companion/src/server.ts#L200-L354)

## 控制器暴露的职责与对外端点清单

### 网站输出与产品健康

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| WebsiteOutput / 网站输出运行时 | 接收投影帧、管理可靠与实时输出、重试队列、当前帧缓存 | `/website`、输出心跳与诊断路由 |
| Product startup confirmation | 产品启动确认 | 启动确认相关后端端点 |
| Runtime health | 健康检查、产品版本、录制器状态、降级标志 | `/health` |

### 支持、诊断与远程收集

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Support runtime | 暴露诊断快照、最近请求、宿主诊断、投影与程序状态 | 支持诊断端点集合 |
| Operation diagnostics | 汇总请求性能与错误 | 定期写入 `session_journal` |
| Diagnostics endpoint | 把诊断提交到远端或开发诊断服务 | 可选的诊断收集端点 |

### 本地 Web、HUD、资源与展示

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Local web runtime | 本地站点传输、同源策略、原站白名单 | 本地网页与资源访问 |
| HUD config runtime | HUD 配置读取、校验、更新、回退默认值 | HUD 配置路由 |
| Resource library | 列出资源、打开素材工具、查看资源恢复状态 | 资源库路由 |
| Program presentation | 向前端发布投影、比赛、节目阶段和演示状态 | 节目展示订阅路由 |

### 节目、场景与制播

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Program scenes controller | 活动场景、节目阶段、演示模式、导演暂停 | 节目场景控制路由 |
| Production | 直播模式切换、资源切换、自动下载调度 | 生产控制路由 |
| Program cue coordinator | 节目提示对齐、提示发布 | `program-cue` 发布通道 |
| Observer runtime | 投影订阅、地图连接、工作区观察 | 观察者 WS/HTTP 入口 |

### 匹配、在线赛事与回放

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Match stores | 本地赛事库加载、切换、有效性 | 本地赛事路由 |
| Match control | 本地选择、临时切换、退出确认 | 本地匹配控制路由 |
| Online match control | 线上比赛清单、绑定、统计活跃性 | 线上匹配控制路由 |
| Rehearsal fixture | 使用夹具文件模拟正式比赛 | 试播与重排练入口 |

### 更新与资源包

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Update routes | 下载、安装、检查更新、停止准备 | 更新路由 |
| Broadcast owners | 音乐包、相机资源包、HUD 配置管理 | 广播资源所有权路由 |
| Resource store runtime | 官方资源清单、待激活资源、激活安全时机 | 资源商店运行时 |

### 示例与测试专用

| 组件 | 主要职责 | 关键对外入口 |
|---|---|---|
| Demo test controller | 试播模式、摄像机会话、GSI 开关、恢复流程 | 演示测试路由 |
| BP workspace routes | 后台制作工作空间和演示状态 | BP 工作区路由 |

**本节来源**
- [apps/companion/src/app.ts:201-644](file://apps/companion/src/app.ts#L201-L644)
- [apps/companion/src/demo-test/controller.ts:1-200](file://apps/companion/src/demo-test/controller.ts#L1-L200)

## 权限边界：companion 与 desktop IPC

Companion 作为 Node 服务端不能直接假定拥有操作系统级权限。涉及 OBS 原生窗口、Windows 访问控制列表、CS2 主机进程和操作系统的安装更新，都必须经 desktop IPC 执行。

| companion 能力 | 是否由 companion 直接实现 | 必须经 desktop IPC 的能力 | 原因 |
|---|---:|---|---|
| HTTP/WS 接口与路由注册 | 是 | 否 | 同进程内的 Fastify 控制器可直接暴露。 |
| 读取并组合投影 | 是 | 否 | 投影由订阅者或输出服务消费，无需写系统对象。 |
| 记录会话日志与业务证据 | 是 | 否 | 写入 `supportLogsDirectory`，属于产品运行态数据。 |
| 加载 HUD/OBS 配置并更新配置对象 | 是 | 部分 | 配置对象的读写路径可由 companion 维护，但某些系统级观察需桌面侧确认。 |
| 驱动 OBS WebSocket、观察场景和视频状态 | 部分 | 是（原生窗口枚举、分辨率、截图、窗口权限） | 原生窗口属性可能跨越用户 ACL 或系统隐私边界。 |
| 创建/销毁 OBS 原生窗口 | 否 | 是 | 属于 Windows/GUI 系统对象创建权限。 |
| 修改 Windows ACL | 否 | 是 | 必须通过 Tauri desktop 命令执行安全审计过的系统调用。 |
| 启动/停止 CS2 主机进程 | 否 | 是 | 进程创建、端口占用、用户会话和平台协议都由桌面端或独立进程代理。 |
| 修改安装包或安装器产物 | 否 | 是 | 写入 `installed.flag` 及安装目录属于受限磁盘位置。 |
| 枚举工作区与 observer job | 是 | 部分 | Companion 可读取进程信息，但工作区发现、主机通信和 Job 生命周期应经桌面观察器抽象。 |
| 写入输出可靠信箱 | 是 | 否（路径内落盘） | 信箱文件位于输出状态目录，但远端写入由 reliable sink 负责。 |
| 删除支持日志片段 | 是 | 否 | 仅在 `supportLogsDirectory` 内按保留策略轮转。 |

```mermaid
graph LR
  Frontend["浏览器或本地前端"] --> Companion["companion 控制面"]
  Companion --> Observation["观察者与节目投影"]
  Companion --> Output["网站输出"]
  Companion --> Desktop["desktop IPC"]
  Desktop --> NativeWindow["OBS 原生窗口"]
  Desktop --> Acl["Windows ACL"]
  Desktop --> CsgoProcess["CS2 主机进程"]
  Desktop --> Installer["安装包写入"]
```

[本图为概念性权限边界图，不需要源码级别图表来源]

## 会话日志记录字段清单

所有通过 `SessionJournal.record`、`recordCommitted` 或 `recordDocumentCommitted` 写入的记录共享统一头部。

| 字段 | 含义 | 取值范围 |
|---|---|---|
| `schema` | 诊断事件格式版本 | 固定为 `mizar-diagnostic-event/2` |
| `sessionId` | 本次伴生实例会话标识 | 每进程随机 UUID |
| `eventId` | 记录级编号 | 形如 `sessionId:sequence` |
| `producerKind` | 生产者类别 | `companion` |
| `producerRunId` | 运行期实例标识 | 同 `sessionId` |
| `sequence` | 单调递增序列 | 整数 |
| `kind` | 语义阶段名 | 如 `service_configuration`、`update_stage`、`session_start` |
| `stage` | 人类可读阶段名 | 同上 |
| `time` | 写入时间 | ISO 字符串 |
| `observedAt` | 观测时间 | ISO 字符串 |
| `recordedAt` | 记录时间 | ISO 字符串 |
| `startupSessionId` | 启动会话号 | 同 `sessionId` |
| `hostStartupSessionId` | 宿主启动会话号 | 来自进程环境变量时填入 |
| `appVersion` | 应用版本 | 由 `SessionJournal` 身份或环境变量填充 |
| `gitSha` | Git 提交哈希 | 来自构建注入信息 |
| `artifactSha256` | 制品摘要 | 来自构建注入信息 |
| `requestId` | 请求级标识 | 请求上下文中存在时填写 |
| `browserOperationId` | 浏览器操作标识 | 来自上游上下文 |
| `taskId` | 任务标识 | 可选 |
| `attemptId` | 重试尝试标识 | 可选 |
| `parentOperationId` | 父操作标识 | 可选 |
| `trigger` | 触发者分类 | `user`、`system`、`unattributed` |
| `evidence` | 业务证据 | 经过 `diagnosticValue` 的安全序列化值 |
| `journalRetention` | 第一段保留统计 | 包含旋转段数、写入失败数和丢弃数 |
| `document` | 文档型诊断事件额外载荷 | 仅通过 `recordDocumentCommitted` 写入且限长 |

`SessionJournal` 在初始化时写入 `session_start`，并在第一段事件中附加 `journalRetention`。写入超出预算的大事件会被丢弃，写入失败会累加 `failures` 并记录 `writeError`，便于诊断脚本区分“未收到”与“被丢弃”。

**本节来源**
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)
- [apps/companion/src/server.ts:200-300](file://apps/companion/src/server.ts#L200-L300)

## 调试与装配失败定位

### 第一步：确认进程阶段

优先查看标准输出中的关键阶段：

1. `GSI_TOKEN 必须设置为非空值`：缺少 GSI token 时进程拒绝启动。
2. `http_output_configuration`：HTTP 输出配置不完整或不安全。
3. `Companion 正在监听`：Fastify 已成功绑定 host 与 port。
4. `Companion 关闭监视器超时`：`app.close` 未能在 30 秒内完成。

### 第二步：检查 supportLogsDirectory

支持日志目录通常位于捕获目录之上的 `logs` 子目录中。优先搜索以下线索：

| 症状 | 建议查找内容 |
|---|---|
| 启动后立即退出 | `service_configuration` 中的 `host`、`port`、`captureDir`、`localWebLanMode`、`localWebAllowedOrigins` |
| 更新失败 | `update_stage` 记录的 `stage`、`code`、`version` 和 `diagnostic` |
| 输出卡顿 | `output-*` 运行时诊断和 `session-retention.json` 中的 `rotatedSegments`、`writeFailures`、`dropped` |
| 观察者无数据 | `session_journal_pending_budget` 表示单次事件过大而被丢弃 |
| 产品版本不一致 | product-run 健康接口对比 `artifactSha256`、`instanceId` 和本地 `state/data/runtime.json` |

### 第三步：通过 diagnostic code 定位装配位置

- 输出类代码以 `output-` 开头，例如 `output-*`。
- 程序提示和投影相关代码统一经由 `onDiagnostic` 或 `recordProjection` 落入会话日志。
- 资源包待激活失败会以 `resource_pending_activation` 作为记录事件。
- 系列进度检查点会以 `series_progress_checkpoint` 的形式打印到控制台。
- 采集器失败包含 `recorder_failure` 事件，其中包含 `operation`、`causeCode` 和诊断值。

### 第四步：复现路径

- 本地测试可使用 demo-test 控制器发起 `begin`、`playing`、`finish` 或 `cancel`，再验证 GSI 开关与试播恢复。
- 资格验证脚本通过 `product-runtime.mjs` 校验制品、等待健康接口、比较运行时实例，并写出退出回执。
- 若仅需验证路由装配而非完整视频链路，应只注入必要的 `resources`、`matchContextBinding`、`hudConfigStore`、`obsConfigPath`、`supportJournal` 和 `debugClock`。

### 第五步：常见错误定位

| 现象 | 可能原因 | 定位方法 |
|---|---|---|
| 端口占用 | 已有同版本服务在运行 | 对比 3000 端口健康响应与本地 `runtime.json` |
| 日志为空 | `supportLogsDirectory` 未被注入 | 检查 `productInstance` 分支和 `captureDir` 上级目录 |
| 投影没有新帧 | `onProjection` 未触发或输出 binding 为空 | 检查投影协调器与输出服务绑定更新 |
| 原生聊天无响应 | nativeInput 未注入 refresh 回调 | 检查 `ProgramChat` 与 `refresh` 绑定 |
| 演示模式无法恢复 | 恢复标记损坏或缺失 | 查看 `mizar.demo-test.v1` marker 解析异常 |
| 桌面能力缺失 | 调用了 OSCP、Windows ACL 或安装器写入 | 对照 IPC 边界表，改为调用桌面命令 |

**本节来源**
- [apps/companion/src/server.ts:1-354](file://apps/companion/src/server.ts#L1-L354)
- [apps/companion/src/support/session-journal.ts:1-200](file://apps/companion/src/support/session-journal.ts#L1-L200)
- [apps/companion/src/app.ts:201-644](file://apps/companion/src/app.ts#L201-L644)
- [apps/companion/src/demo-test/controller.ts:1-200](file://apps/companion/src/demo-test/controller.ts#L1-L200)
- [scripts/qualification/product-runtime.mjs:1-200](file://scripts/qualification/product-runtime.mjs#L1-L200)

## 结论

`buildApp(options)` 的核心价值在于把“可选能力”显式建模为装配参数，而不是隐式猜测运行环境。`server.ts` 负责把环境变量和安全边界外的资源转换为 options；`buildApp` 负责把这些依赖按投影、输出、节目场景、生产和支持的先后顺序组织成 Fastify 应用。

对使用者来说，最实用的记忆方式是三条线：

1. **组合线**：`ProgramRuntime → ProjectionCoordinator → OutputService → ProgramCueCoordinator → Scenes → Production → Controller Routes`。
2. **权限线**：浏览器只能调用 companion 已注册的路由；OBS 原生窗口、Windows ACL、CS2 主机进程和安装器写入必须走 desktop IPC。
3. **排查线**：先用标准输出确定阶段，再用 `supportLogsDirectory` 中的 `service_configuration`、`update_stage`、`journalRetention` 和 diagnostic code 精确定位装配失败。