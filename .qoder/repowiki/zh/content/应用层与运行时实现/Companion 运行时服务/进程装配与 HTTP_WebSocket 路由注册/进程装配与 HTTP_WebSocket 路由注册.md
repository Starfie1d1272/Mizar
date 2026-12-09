# 进程装配与 HTTP/WebSocket 路由注册

<cite>
**本文档引用的文件**
- [server.ts](file://apps/companion/src/server.ts)
- [app.ts](file://apps/companion/src/app.ts)
- [shutdown.ts](file://apps/companion/src/runtime/shutdown.ts)
- [website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts)
- [session-journal.ts](file://apps/companion/src/support/session-journal.ts)
- [capture-recorder.ts](file://apps/companion/src/telemetry/capture-recorder.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详解](#组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [常见问题排查](#常见问题排查)
9. [结论](#结论)

## 简介
本文聚焦 Mizar Companion 运行时服务进程的“进程入口 → 应用装配 → Fastify HTTP/WebSocket 路由注册”完整链路。以 `apps/companion/src/server.ts` 为顶层执行入口，逐行解释环境变量解析、失败退出语义与资源就绪顺序；再以 `apps/companion/src/app.ts` 为主线说明 `buildApp(app)` 组合出的全部对外能力，区分 companion 自身实现的 API 与必须借助 desktop IPC（OBS 原生窗口、Windows ACL、CS2 主机控制、安装器更新写入）才能执行的边界；最后给出启动诊断记录字段清单、可测试组合入口的复用方式，以及一张覆盖“server.ts → buildApp → 各 registerXxxRoute → Fastify.listen”的装配流程图。

## 项目结构
Companion 采用“单文件进程入口 + 可注入式组合工厂”的组织方式：

- `server.ts`：进程入口。负责解析环境变量、校验 GSI_TOKEN 与 HTTP 输出配置、选择 CaptureRecorder、创建共享基础设施（系列进度检查点、RivalHub、Steam 头像、HUD 配置、ProgramRuntime），并调用 `buildApp(options)` 完成 Fastify 实例构建。
- `app.ts`：应用装配工厂 `buildApp()`。接收上述基础设施与可选演示/调试参数，依次注册本地 Web 传输层、观察者、BP、OBS、节目场景、比赛上下文、生产控制、在线对战、演示测试、网站数据投递、更新路由、支持诊断等模块。
- `runtime/shutdown.ts`：注册统一的 onClose 钩子，按受控顺序关闭导演、观察、投影、Cues、数据投递、录制器等业务子系统。
- `output/website-lifecycle.ts`：网站远端输出（RivalHub Reliable / Live）的生命周期编排，含超时收尾。
- `support/session-journal.ts`：诊断日志写入（SessionJournal），所有 stage 事件统一序列化写入。
- `telemetry/capture-recorder.ts`：采集录制的三种状态实现与历史自动采集清理。

```mermaid
graph TB
    subgraph "进程入口"
        S["server.ts"]
    end
    subgraph "应用装配"
        A["app.ts<br/>buildApp()"]
    end
    subgraph "运行时模块"
        SH["runtime/shutdown.ts<br/>registerCompanionShutdown"]
        WL["output/website-lifecycle.ts<br/>createWebsiteOutput"]
        SJ["support/session-journal.ts<br/>SessionJournal"]
        CR["telemetry/capture-recorder.ts<br/>CaptureRecorder"]
    end
    F["Fastify 实例"]

    S --> A
    A --> SH
    A --> WL
    A --> SJ
    A --> CR
    A --> F
```

**图示来源**
- [server.ts:1-100](file://apps/companion/src/server.ts#L1-L100)
- [app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)
- [shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)

**小节来源**
- [server.ts:1-354](file://apps/companion/src/server.ts#L1-L354)
- [app.ts:1-709](file://apps/companion/src/app.ts#L1-L709)

## 核心组件

### server.ts：环境变量解析与启动守卫
`server.ts` 在模块顶层即读取一系列环境变量，并在进入主逻辑前进行双重失败守卫：

| 变量名 | 默认值 | 用途 | 备注 |
| --- | --- | --- | --- |
| `HOST` | `127.0.0.1` | Fastify 监听地址 | 仅字符串 |
| `PORT` | `3000` | Fastify 监听端口 | `parseInt(..., 10)` |
| `WEB_ROOT` | `undefined` | 静态资源根目录 | 未设置时回退内置目录 |
| `GSI_TOKEN` | `undefined` | CS2 GSI 遥测接入令牌 | 为空则退出码=1 |
| `LOCAL_WEB_LAN_MODE` | 空串 | Local Web LAN 模式开关 | 匹配 `/^(?:1\|true)$/i` |
| `LOCAL_WEB_ALLOWED_ORIGINS` | 空串 | 本地 Web 允许来源 | 经 `parseAllowedOrigins` 解析 |
| `CAPTURE_DIR` | `process.cwd()/recordings/gsi` | 采集目录 | 影响下游 HUD / series-progress 路径 |
| `HUD_CONFIG_PATH` | `captured_dir/../hud-config.json` | HUD 配置文件路径 | 不存在时加载 |
| `SERIES_PROGRESS_CHECKPOINT_PATH` | `captured_dir/../series-progress.json` | 系列进度检查点 | 初始化时构造 store |
| `MIZAR_COMMIT` | `unknown` | 产品代码提交标识 | 用于 recorder broadcastCommit |
| `MIZAR_ENABLE_CAPTURE` | 空串 | 启用硬件采集录制 | 匹配 `/^(?:1\|true)$/i` |
| `MIZAR_PRODUCT_INSTANCE` | `undefined` | 便携产品运行实例标识 | 非空表示便携模式 |
| `MIZAR_ARTIFACT_SHA256` | `undefined` | 便携制品摘要 | 与 runtime token 缺一不可 |
| `MIZAR_RUNTIME_TOKEN` | `undefined` | 便携运行控制令牌 | 同上 |
| `MIZAR_LIVE_OUTPUT_URL` | `null` | 直播输出 URL | 写入 service_configuration |
| `MIZAR_RELIABLE_OUTPUT_URL` | `null` | 可靠输出 URL | 写入 service_configuration |
| `MIZAR_DIAGNOSTICS_ENDPOINT` | 由 productInstance 推导 | 诊断上报地址 | 显式设置时为 `environment_override` |

**失败退出语义**
1. 若 `GSI_TOKEN` 为 `undefined` 或去除空白后长度为 0，打印错误并设置 `process.exitCode = 1`。
2. 若 `configuredHttpOutputs(process.env)` 抛错，捕获后设置 `httpOutputConfigError = 'HTTP 输出配置不完整或不安全'` 并同样置 `process.exitCode = 1`。
3. 两种情况均不继续后续初始化——这是典型的“配置不合格即拒绝启动”策略。

**小节来源**
- [server.ts:1-100](file://apps/companion/src/server.ts#L1-L100)
- [server.ts:27-42](file://apps/companion/src/server.ts#L27-L42)

### CaptureRecorder 三种状态与 legacy 清理
根据 `MIZAR_ENABLE_CAPTURE` 的布尔判定结果，进入两条互斥分支：

- **开启采集**：调用 `createCaptureRecorder({ captureDir, broadcastCommit, gsiConfig, onDiagnostic })`；失败时降级为 `createDisabledRecorder('recorder_start_failed')` 并记录错误日志，不影响后续流程继续启动。
- **关闭采集**：调用 `createOffRecorder()`，其健康态为 `'disabled'`（关闭后为 `'closed'`），`tryRecord` 恒返回 false，零帧缓冲开销。同时异步触发 `cleanupLegacyAutoCaptures(captureDir)`，删除历史自动采集残留并将 `removed`/`failed` 计数写进 `legacy_capture_cleanup` 事件；若该清理抛出异常仅 warn 不阻断启动。

三种状态的公开职责对比：

| 状态 | 健康态 | tryRecord | 典型用途 |
| --- | --- | --- | --- |
| 活跃录制 | `active` / `closed` | 真实写入 | 生产采集 |
| OFF | `disabled` / `closed` | 恒 false | 禁用采集但不阻塞启动 |
| DISABLED | `disabled` / `closed` | 恒 false | 启动阶段失败后的降级占位 |

**小节来源**
- [server.ts:43-95](file://apps/companion/src/server.ts#L43-L95)
- [capture-recorder.ts:543-590](file://apps/companion/src/telemetry/capture-recorder.ts#L543-L590)

### 就绪顺序：检查点、RivalHub、Steam、HUD、broadcast-config
在通过失败守卫之后，按严格顺序初始化：

1. `JsonSeriesProgressCheckpointStore(filePath, onDiagnostic)` —— 基于 `SERIES_PROGRESS_CHECKPOINT_PATH`，诊断回调写入 `series_progress_checkpoint` 事件。
2. `RivalHubConnection(path)` + `load()` —— 从 `recordings/../rivalhub-connection.json` 读取配对信息；失败诊断写入 `rivalhub_connection_load`。
3. `SteamAvatars(path, undefined, diagnosticCb)` + `load()` —— 缓存 Steam 头像，失败仅诊断不中断。
4. `HudConfigStore(filePath)` —— 绑定 HUD 配置。
5. 判断 `broadcast-config.json` 是否存在：若不存在则 `await hudConfigStore.load()`，保证广播配置可用后再构建 ProgramRuntime。
6. `createProgramRuntime(producerInstanceId, { liveSession, seriesProgressCheckpointStore, onSeriesProgressDiagnostic })` —— 注入点：
   - `liveSession: { kind: 'bound', liveSessionId }` 提供已绑定的直播会话标识；
   - `seriesProgressCheckpointStore` 使节目级进度持久化；
   - `onSeriesProgressDiagnostic` 将检查点操作结果转为诊断警告。

随后依次确定 `productInstance`、`diagnosticsEndpoint`、rehearsal 候选路径（从工作区与仓库 fixtures 两个位置查找）、便携制品身份校验（非空时必须同时具备 `MIZAR_ARTIFACT_SHA256` 与 `MIZAR_RUNTIME_TOKEN`，否则抛 `便携产品运行身份不完整`），再构造 `SessionJournal`（仅便携模式下）并写入 `service_configuration` 键，包含 host、port、webRoot、captureDir、localWebLanMode、localWebAllowedOrigins、live/reliable output URL 与 tokens 配置标志。

**小节来源**
- [server.ts:96-200](file://apps/companion/src/server.ts#L96-L200)
- [session-journal.ts:60-120](file://apps/support/session-journal.ts#L60-L120)

### buildApp：装配与路由注册总览
`buildApp(options)` 是 Companion 的可测试组合入口，也是 demo-test 与 qualification 脚本复用的基础。其内部顺序大致为：

1. 读演示启动标记、DemoMutationGuard、recorder（缺省 Off）。
2. 构建 `programRuntime`（companion 版，注入 producerInstanceId / checkpointStore / demo recovery）。
3. 构建证据存储与本地 HTTP 主机（`createLocalHttpHost` → 产出 `app` 与 `sessionJournal`）。
4. 注册观察者（`createObserverRuntime`）、OBS 原生聊天（`registerNativeProgramChat`）、业务日志（`createBusinessJournal`）、运行时诊断。
5. 构造网站输出（`createWebsiteOutput`），按需恢复隔离试跑产物。
6. 注册本地 Web 传输层与 HUD、桌面叠加层、BP 运行时、OBS 运行时、BP 播放设置。
7. 创建节目场景控制器、连接程序场景、注册 Steam 头像、生产准备度。
8. 创建比赛上下文、注册本地赛事库、创建 Production、注册在线对战与远程回放。
9. 注册更新路由、节目呈现、演示测试、Operator 命令、Companion 关闭钩子。
10. 连接程序场景、注册 GSI 入口、网站输出运行时、运行时健康、产品停止。
11. 组装 `registerCompanionShutdown` 的全部关闭动作并返回 Fastify 实例。

每个 `registerXxx...` 函数只负责把路由/中间件挂载到同一个 `app` 上；真正的副作用（如 OBS 进程通信、CS2 主机握手、Windows ACL 检查）延迟到对应请求处理中执行。

```mermaid
flowchart TD
    Start(["server.ts 顶层"]) --> Parse["解析环境变量"]
    Parse --> Guard{"GSI_TOKEN 有效?<br/>且 HTTP 输出配置无错?"}
    Guard -->|否| Exit["exitCode=1 退出"]
    Guard -->|是| Recorder["选择 CaptureRecorder<br/>OFF/ACTIVE/DISABLED"]
    Recorder --> Ready["就绪: checkpoint → RivalHub → Steam → HUD → broadcast-config"]
    Ready --> Runtime["createProgramRuntime(...) 注入点"]
    Runtime --> Build["buildApp(options)"]
    Build --> Reg1["registerCompanionShutdown"]
    Build --> Reg2["createLocalHttpHost"]
    Build --> Reg3["createObserverRuntime"]
    Build --> Reg4["registerNativeProgramChat"]
    Build --> Reg5["createBusinessJournal"]
    Build --> Reg6["createWebsiteOutput"]
    Build --> Reg7["registerCompanionStaticWeb"]
    Build --> Reg8["createHudConfigRuntime"]
    Build --> Reg9["registerResourceRuntime"]
    Build --> Reg10["registerOperationDiagnostics"]
    Build --> Reg11["createProjectionCoordinator"]
    Build --> Reg12["createProgramCueCoordinator"]
    Build --> Reg13["startProgramAutomation"]
    Build --> Reg14["connectProgramScenes"]
    Build --> Reg15["registerMatchStores / registerMatchControl / registerOnlineMatchControl"]
    Build --> Reg16["registerBpRuntime"]
    Build --> Reg17["registerBroadcastOwners"]
    Build --> Reg18["registerProgramSceneRoutes"]
    Build --> Reg19["registerProductionRoutes"]
    Build --> Reg20["registerProductionReadiness"]
    Build --> Reg21["registerProductStartupConfirmation"]
    Build --> Reg22["registerProductStop"]
    Build --> Reg23["registerUpdateRoutes"]
    Build --> Reg24["registerSupportRuntime"]
    Reg24 --> Listen["Fastify.listen(host, port)"]
    Listen --> End(["监听就绪"])
```

**图示来源**
- [server.ts:1-354](file://apps/companion/src/server.ts#L1-L354)
- [app.ts:1-709](file://apps/companion/src/app.ts#L1-L709)

**小节来源**
- [app.ts:1-709](file://apps/companion/src/app.ts#L1-L709)
- [server.ts:201-354](file://apps/companion/src/server.ts#L201-L354)

## 组件详解

### 已注册控制器：职责与关键对外端点
以下表格归纳 `app.ts` 中实际挂载的控制器与运行时，仅列出职责和关键端点，不展开业务细节。

| 注册项 | 主要职责 | 关键对外端点 | 是否直接暴露给外部客户端 |
| --- | --- | --- | --- |
| `registerCompanionShutdown` | 集中注册 `onClose` 钩子，按序关闭观测、投影、Cues、录制器等 | 无（钩子） | 否 |
| `createLocalHttpHost` | 创建 Fastify 实例、日志、SessionJournal、性能上下文 | 无（内部 Host） | 否 |
| `createObserverRuntime` | 观察者生命周期、遥测来源选择 | 无（内部 Host） | 否 |
| `registerNativeProgramChat` | 原生程序聊天输入（OBS 原生窗口） | `POST /obs/native-program-chat/...` | 仅本地 |
| `createBusinessJournal` | 业务日志（节目元数据、遥测关联） | 无（诊断落盘） | 否 |
| `createWebsiteOutput` | 网站可靠事件投递、远端输出切换 | 无（内部 Host） | 否 |
| `registerCompanionStaticWeb` | 托管静态 Web 资源 | 静态文件 | 是（浏览器） |
| `createHudConfigRuntime` | HUD 配置读写、广播配置存在性 | `POST /api/hud-config` | 是（受限来源） |
| `registerResourceRuntime` | 官方素材包装载与激活 | `GET /api/resources/...` | 是（受限来源） |
| `registerOperationDiagnostics` | 操作诊断聚合 | 无（内部 Host） | 否 |
| `createProjectionCoordinator` | 画面投影协调器（Observer/CSTV/Remote 合成） | `GET /projection/current` | 是 |
| `createProgramCueCoordinator` | Cue 编排（开场、暂停、暂停解除） | `POST /cue/...` | 是（需生产控制） |
| `startProgramAutomation` | 自动化排程驱动（Director） | 无（内部 Host） | 否 |
| `connectProgramScenes` | 节目场景与 OBS、音频、媒体联动 | 无（内部 Host） | 否 |
| `registerMatchStores` | 本地赛事库读写与回滚 | `GET /api/local-tournament/...` | 是 |
| `registerMatchControl` | 比赛上下文选择与临时绑定 | `POST /api/match-context/...` | 是（token） |
| `registerOnlineMatchControl` | 在线对战列表/拉取/切换 | `GET /api/online-matches/...` | 是 |
| `registerBpRuntime` | 后台程序（BP）运行时与演示状态 | `GET /api/bp/...` | 是 |
| `registerBroadcastOwners` | 广播所有者、素材、音乐、摄像机 | `GET /api/broadcast/...` | 是 |
| `registerProgramSceneRoutes` | 节目场景切换、相位、截图 | `GET /api/program-scene/...` | 是 |
| `registerProductionRoutes` | 生产模式切换、准备就绪 | `GET /api/production-status` | 是 |
| `registerProductionReadiness` | 就绪探测（观测者/场景/OBS） | `GET /api/readiness` | 是 |
| `registerProductStartupConfirmation` | 产品启动确认（OBS 热插拔） | `POST /api/product-startup/...` | 是 |
| `registerProductStop` | 产品停止（含更新收尾） | `POST /api/product-stop` | 是（token） |
| `registerUpdateRoutes` | 更新下载与版本信息 | `GET /api/update/...` | 是 |
| `registerSupportRuntime` | 支持诊断端点、运行证据 | `GET /support/...` | 是（受限） |

### “Companion → Desktop IPC” 能力边界表
这些能力在 Companion 侧只提供 HTTP 契约与调度，真正的系统级动作需要经由 desktop IPC 执行：

| 能力 | Companion 侧表现 | 需委托的 desktop IPC | 说明 |
| --- | --- | --- | --- |
| OBS 原生窗口与原生输入 | 暴露 JSON-RPC 桥接端点与本地通道 | OBS 原生窗口 / OS 剪切板 | 由 `nativeSource` 转发至原生程序 |
| Windows ACL 校验 | `originPolicy` 决策树的一部分 | 查询本机 Windows ACL | 决定 origin 是否合法 |
| CS2 主机控制 | 在线比赛切换、回放绑定 | CS2 主机握手与端口分配 | 由 RivalHub 与操作系统辅助 |
| 安装器更新写入 | `registerUpdateRoutes` 下载/解压 | 安装包写入与替换 | 需 installer/launcher 权限 |
| OBS 进程启停与输出状态 | `obsAdapter` 封装的状态查询 | OBS RPC / native 插件 | 通过本地协议或 IPC |
| 游戏音效与 MIDI | `gameAudio` / music | 设备枚举与控制 | 依赖底层平台 API |

**小节来源**
- [app.ts:201-709](file://apps/companion/src/app.ts#L201-L709)

### 关闭流程与 Watchdog
`server.ts` 对 SIGINT/SIGTERM 注册了单一守卫函数 `shutdown`，内部维护一个 30 秒 Watchdog：若 App 关闭与 recorder 状态均为 `closed` 仍未结束，强制 `process.exit(1)`。成功关闭时置 `process.exitCode = 0`。

`app.ts` 中的 `registerCompanionShutdown` 则在 Fastify `onClose` 钩子里执行受控回收顺序：

1. 停止 Director。
2. 停止观察、取消展示订阅。
3. 关闭摄像头、音乐、游戏音效。
4. 等待 OBS 退出（带 4s 超时，避免死锁）。
5. 关闭 OBS。
6. 并行停止 CSTV 与交付消费者。
7. 关闭投影、Cues、网站投递，刷新诊断。
8. 关闭运行时、传输层、写入 HUD 配置（持久化失败抛 `hud_config_close_unconfirmed`）。
9. 刷新广播回执、最终化录制器（`assertDurableFinalized`）。
10. 关闭业务日志（写入失败抛 `business_journal_close_unconfirmed`）。
11. 关闭支持端点、网站输出、解绑比赛上下文。
12. 任一步骤失败累积为 `AggregateError('Companion 本地收尾未全部完成')`；全部通过后写入运行时 flush receipt。

其中远端数据源收尾使用 `closeWebsiteOutput`：若配置了 RivalHub 连接，会以 9 秒限时并发发起 `shutdownSource`，超出则 abort 并记 `数据源远端收尾超时`。

```mermaid
sequenceDiagram
    participant OS as "操作系统信号"
    participant Server as "server.ts shutdown()"
    participant App as "Fastify app"
    participant Shutdown as "registerCompanionShutdown"
    participant Rec as "CaptureRecorder"

    OS->>Server: SIGINT/SIGTERM
    Server->>Server: 启动 30 秒 Watchdog
    Server->>App: app.close()
    App->>Shutdown: onClose
    Shutdown->>Shutdown: stopDirector / stopObservation
    Shutdown->>Shutdown: closeCamera / closeMusic / closeGameAudio
    Shutdown->>Shutdown: waitForObsExit(≤4s)
    Shutdown->>Shutdown: closeObs
    Shutdown->>Shutdown: stopCstv + closeDeliveryConsumers (并行)
    Shutdown->>Shutdown: closeProjection / closeCues / stopWebsiteDelivery
    Shutdown->>Shutdown: closeRuntime / closeTransport
    Shutdown->>Shutdown: hudConfigStore.flush()
    Shutdown->>Rec: finalize() / assertDurableFinalized()
    Shutdown->>Shutdown: businessJournal.close()
    Shutdown->>Shutdown: flushBroadcastReceipts
    Shutdown->>App: 记录日志并设置 exitCode=0
```

**图示来源**
- [server.ts:300-354](file://apps/companion/src/server.ts#L300-L354)
- [shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)
- [website-lifecycle.ts:1-120](file://apps/companion/src/output/website-lifecycle.ts#L1-L120)

## 依赖关系分析
`server.ts` → `app.ts` 的装配链中，依赖方向单向且层层收敛：

- 外层仅依赖“接口形态”（如 `HudConfigStore.getFlightState`、`ProducerRuntime.bindContext`、`ProgramRuntime.getCurrentState`），通过对象字面量注入具体实现。
- 所有 route 注册都作用于同一个 Fastify 实例，因此注册顺序决定了闭包中可用的早期对象（例如必须先构造 `projectionCoordinator` 再注册 `registerProgramSceneRoutes`）。
- 诊断与日志均汇聚到 `sessionJournal`，便于外部收集；`performanceContext` 由 `createLocalHttpHost` 创建，用于记录被忽略的观察事件与遥测统计。

```mermaid
graph LR
    SV["server.ts"] --> AV["app.ts<br/>buildApp()"]
    AV --> FH["Fastify 实例"]
    AV --> PR["ProgramRuntime"]
    AV --> PC["ProjectionCoordinator"]
    AV --> PCC["ProgramCueCoordinator"]
    AV --> OBS["OBS Adapter"]
    AV --> RH["RivalHub Connection"]
    AV --> HUD["HudConfigStore"]
    AV --> SJ["SessionJournal"]
    SV --> CR["CaptureRecorder"]
    SV --> CHS["JsonSeriesProgressCheckpointStore"]
```

**图示来源**
- [server.ts:1-200](file://apps/companion/src/server.ts#L1-L200)
- [app.ts:1-709](file://apps/companion/src/app.ts#L1-L709)

## 性能考量
- **HTTP 输出配置在启动期一次性验证**：失败立即 `process.exitCode = 1`，避免后续昂贵初始化。
- **OffRecorder 零开销**：在无采集场景下不申请额外缓冲，`pendingFrames`/`pendingBytes` 均为 0。
- **Watchdog 保护关闭时间**：30 秒守护防止因 OBS/远端数据源死锁导致进程悬挂；内部各步骤也有独立短超时（OBS 4s、远端收尾 9s）。
- **诊断写入异步队列化**：`SessionJournal.record` 走内部序列号入队，超过 `SESSION_LIMITS.segmentBytes` 或积压上限时丢弃而非阻塞主流程。
- **并行收尾降低尾部延迟**：CSTV 停止与交付消费者关闭通过 `Promise.allSettled` 并行执行，单点失败不阻断其余 owner。
- **演示/恢复路径短路**：demo recovery 模式下部分绑定（如 `matchContextBinding`）被有意跳过，减少不必要的数据源连接。

[本节为通用性能讨论，不涉及特定源码片段]

## 常见问题排查

| 现象 | 可能原因 | 排查思路 |
| --- | --- | --- |
| 端口被占用 | `PORT` 被其他进程占用，Fastify `listen` 抛错 | 捕获 `listen` 的 reject，查看 `Companion 启动失败` 日志并改端口 |
| `GSI_TOKEN` 未设置 | 环境变量缺失 | 满足 `gsiToken !== undefined && trimmed.length > 0`，否则 exitCode=1 |
| HTTP 输出配置不合法 | `configuredHttpOutputs` 抛错 | 日志出现 `http_output_configuration` 失败事件，检查 `MIZAR_*_OUTPUT_*` 相关配置 |
| rehearsal 路径为 `undefined` | `fixtures/epl-s24/rehearsal.generated.json` 在两项候选位置都不存在 | 检查当前工作区与仓库 fixtures 是否包含该文件，或通过 `--rehearsal` 显式指定 |
| 便携模式缺少制品身份 | `MIZAR_ARTIFACT_SHA256` 或 `MIZAR_RUNTIME_TOKEN` 未设置 | 当 `MIZAR_PRODUCT_INSTANCE` 非空时会抛 `便携产品运行身份不完整` |
| Local Web LAN Mode 与 ALLOWED_ORIGINS 不符 | LAN 模式开启但来源未被列入白名单 | `LOCAL_WEB_LAN_MODE` 通过 `parseAllowedOrigins` 解析，需在 `LOCAL_WEB_ALLOWED_ORIGINS` 中添加对应 origin |

**Local Web LAN Mode 与 ALLOWED_ORIGINS 的关系**：LAN 模式本身只是向传输层传入 `lanMode` 标记；真正决定哪些来源可以访问，是 `parseAllowedOrigins` 解析后的白名单。若设置了 LAN 但未配置任何 allowed origins，则仅有环回来源会被放行。

**小节来源**
- [server.ts:27-42](file://apps/companion/src/server.ts#L27-L42)
- [server.ts:96-160](file://apps/companion/src/server.ts#L96-L160)
- [server.ts:300-354](file://apps/companion/src/server.ts#L300-L354)

## 启动诊断 SessionJournal 字段清单
`SessionJournal` 在构造时写入 `session_start`，并在服务端配置阶段写入 `service_configuration`。同一事件体的公共字段由 `enqueue` 生成，`stage` 字段来自 `kind`/`stage` 双写：

| 字段 | 含义 | 写入时机 |
| --- | --- | --- |
| `schema` | 诊断事件格式版本 | 每次写入 |
| `eventId` | `sessionId:sequence` | 每次写入 |
| `producerKind` | 固定为 `companion` | 每次写入 |
| `producerRunId` | 本次运行会话 ID | 每次写入 |
| `sequence` | 单调递增序号 | 每次写入 |
| `kind` | 与 stage 同值 | 每次写入 |
| `stage` | 阶段名称，如 `session_start`、`service_configuration` | 每次写入 |
| `time` | ISO 时间戳 | 每次写入 |
| `observedAt` | 观测时间 | 每次写入 |
| `recordedAt` | 记录时间 | 每次写入 |
| `startupSessionId` | 启动会话 ID | 每次写入 |
| `hostStartupSessionId` | 宿主机启动会话 ID | 每次写入 |
| `evidence` | 阶段具体载荷（经 `diagnosticValue` 规范化） | 每次写入 |
| `document` | 文档型诊断事件的完整证据 | 仅文档事件 |
| `appVersion` | 应用版本（优先 identity） | 构造时写入 |
| `gitSha` | Git 提交标识 | 构造时写入 |
| `artifactSha256` | 便携制品摘要 | 构造时写入 |
| `service_configuration.host/port/webRoot/captureDir` | 服务端配置快照 | 启动后写入 |
| `service_configuration.localWebLanMode/localWebAllowedOrigins` | 本地 Web 策略 | 启动后写入 |
| `service_configuration.gsiTokenConfigured/outputTokenConfigured` | 令牌存在性标志 | 启动后写入 |

此外，各子系统在初始化失败路径还会分别写入：
- `recorder_failure`（含 `code`、`operation`、`causeCode`）
- `legacy_capture_cleanup`（`removed`、`failed`）
- `series_progress_checkpoint`（`path`、`error`）
- `rivalhub_connection_load`（`stage`、`error`）
- `steam_avatar_load`（`stage`、`evidence`）
- `hud_config`（`path`、`error`）
- `update_stage`（`stage`、`code`、`version`、`diagnostic`）

**小节来源**
- [session-journal.ts:60-120](file://apps/companion/src/support/session-journal.ts#L60-L120)
- [server.ts:43-95](file://apps/companion/src/server.ts#L43-L95)
- [server.ts:96-200](file://apps/companion/src/server.ts#L96-L200)

## 可测试组合入口：buildApp
`buildApp(options)` 的返回值是完整的 Fastify 实例，配合 `app.close()` 可在单元测试中模拟一次完整启动—请求—关闭循环。`options` 接受下列可注入项：

| 选项 | 类型 | 用途 |
| --- | --- | --- |
| `localTournamentPath` | string | 演示/本地赛事库路径 |
| `recorder` | CaptureRecorder | 自定义采集器，缺省 Off |
| `programRuntime` | ProgramRuntime | 注入已有运行时 |
| `producerInstanceId` | string | 生产者实例 ID |
| `seriesProgressCheckpointStore` | 检查点 Store | 系列进度持久化 |
| `onSeriesProgressDiagnostic` | fn | 检查点诊断回调 |
| `cstvSources` | CSTV Sources | 观察源 |
| `workspaceObserver` | WorkspaceObserver | 工作台观察者 |
| `debugEvidenceStore` / `debugClock` | 证据/时钟 | 调试与压测 |
| `deliveryConsumers` | CloseAction[] | 交付消费者 |
| `matchContextBinding` | MatchContextBinding | 初始绑定 |
| `observerSettingsPath` | string | 观察者设置路径 |
| `supportJournal` / `supportLogsDirectory` | journal/dir | 支持日志 |
| `resources` | ResourceConfig | 官方素材包 |
| `updates` | UpdateManager | 更新管理器 |
| `steamAvatars` | SteamAvatars | 头像缓存 |
| `productRuntime` | ProductRuntime | 产品运行上下文 |
| `diagnosticsEndpoint` / `diagnosticsEndpointSource` | string | 诊断上报地址与来源 |
| `diagnosticsFetch` | fetch | 诊断网络请求 |
| `gsiToken` | string | GSI 令牌 |
| `programRuntime` | ProgramRuntime | 节目运行时 |
| `webRoot` | string | 静态资源根 |
| `host` / `port` | string/number | 监听地址 |
| `localWebLanMode` / `localWebAllowedOrigins` | boolean/Origin[] | 本地 Web 策略 |
| `matchManifestPath` / `localTournamentPath` / `reliableOutboxPath` | string | 各数据文件路径 |
| `onlineManifestConfig` | config | 在线榜单读取配置 |
| `hudConfigPath` / `hudConfigStore` | string/store | HUD 配置 |
| `obsConfigPath` | string | OBS 配置 |
| `mulnxBundle` / `builtinMusicPack` / `mulnxCamPacksRoot` | string | 多邻声/音乐/镜头包 |
| `rehearsalFixturePath` | string | 彩排数据集 |
| `readObsCaptureEvidence` | fn | OBS 采集证据读取 |

demo-test 与 qualification 脚本正是通过构造一份最小 `options`、调用 `buildApp()`、等待 `onReady` 钩子（恢复演示或正式赛事绑定）、再断言路由响应来验证端到端行为。这种设计让单测无需真实 OBS、CS2 或桌面环境即可完成“协议 + 路由 + 状态机”层面的回归。

**小节来源**
- [app.ts:1-709](file://apps/companion/src/app.ts#L1-L709)
- [server.ts:201-354](file://apps/companion/src/server.ts#L201-L354)

## 结论
`server.ts` 承担“配置合法性守卫 + 资源就绪 + 唯一调用点”的职责，`app.ts` 的 `buildApp()` 则以参数注入的方式把所有子系统拼装成一个可闭环测试的 Fastify 应用。整个链路的关键约束有三条：GSI_TOKEN 与 HTTP 输出配置必须在启动期通过；采集录制器根据环境开关在三态间切换，并负责清理历史自动采集；关闭阶段由 `registerCompanionShutdown` 与 `closeWebsiteOutput` 共同保证 OOM/超时不会导致僵尸资源残留。理解这三点，即可定位 Companion 最常见三类问题：启动失败（配置）、采集异常（录制器）与优雅关闭超时（OBS/远端收尾）。