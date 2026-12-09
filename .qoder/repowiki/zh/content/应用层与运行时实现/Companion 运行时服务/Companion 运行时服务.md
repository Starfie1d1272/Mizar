# Companion 运行时服务

<cite>
**本文档引用的文件**   
- [apps/companion/src/server.ts](file://apps/companion/src/server.ts)
- [apps/companion/src/app.ts](file://apps/companion/src/app.ts)
- [apps/companion/src/app-options.ts](file://apps/companion/src/app-options.ts)
- [apps/companion/src/runtime/program-runtime.ts](file://apps/companion/src/runtime/program-runtime.ts)
- [apps/companion/src/runtime/observation-commit.ts](file://apps/companion/src/runtime/observation-commit.ts)
- [apps/companion/src/runtime/shutdown.ts](file://apps/companion/src/runtime/shutdown.ts)
- [apps/companion/src/output/service.ts](file://apps/companion/src/output/service.ts)
- [apps/companion/src/output/website-lifecycle.ts](file://apps/companion/src/output/website-lifecycle.ts)
- [apps/companion/src/hud-config/store.ts](file://apps/companion/src/hud-config/store.ts)
- [apps/companion/src/match-context/rivalhub-connection.ts](file://apps/companion/src/match-context/rivalhub-connection.ts)
- [apps/companion/src/telemetry/gsi-ingress.ts](file://apps/companion/src/telemetry/gsi-ingress.ts)
- [packages/protocol/src/desktop-ipc.ts](file://packages/protocol/src/desktop-ipc.ts)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：配置与能力边界](#附录配置与能力边界)

## 介绍

Mizar Companion 运行时服务是一个 Fastify 5 HTTP 与 WebSocket 后端，负责将 CS2 通过 GSI 上报的遥测数据转换为直播、回放和网页可消费的投影输出。它不是直接驱动 OBS 视频引擎，而是通过 OBI WebSocket 与桌面端 IPC 共同完成场景切换、音频路由、资源管理和生产会话生命周期控制。

本文从启动入口 `server.ts` 出发，按真实执行顺序说明环境变量解析、采集记录器装配、系列进度检查点读取、HudConfigStore 加载、ProgramRuntime 装配、RivalHub 连接以及 Fastify 路由挂载。随后分析 `app.ts` 中各业务模块的组织方式，重点解释观察提交链如何经 `ProgramRuntime.reduce` 生成快照，并驱动 Director、SceneController、WebsiteOutput 与音乐系统。最后给出安全退出流程、环境清单、故障定位方法和对外集成者能力边界。

## 项目结构

Companion 位于 monorepo 的 `apps/companion`，按职责分为运行时核心、GSI 入站、匹配上下文、OBS 适配、投影协调、网站输出、HUD 配置、Telemetry 和更新等子目录。顶层入口只负责任务初始化与进程级关闭；`app.ts` 通过 `buildApp` 装配所有业务域；协议定义在 `packages/protocol`，被桌面端与运行时代码共享。

```mermaid
graph TB
    Server["服务器启动<br/>server.ts"] --> App["应用装配<br/>app.ts"]
    Server --> Runtime["程序运行时<br/>runtime/program-runtime.ts"]
    Server --> RivalHub["RivalHub 连接<br/>match-context/rivalhub-connection.ts"]
    Server --> Checkpoint["系列进度检查点<br/>series-progress/checkpoint-store.ts"]
    Server --> HudStore["HUD 配置存储<br/>hud-config/store.ts"]
    App --> GSI["GSI 观测入站<br/>telemetry/gsi-ingress.ts"]
    App --> Output["网站输出服务<br/>output/service.ts"]
    App --> Obs["OBS 运行时<br/>obs/runtime.ts"]
    App --> ProgramScenes["节目场景与导演<br/>program-scenes"]
    App --> Music["音乐调度<br/>music/*"]
    Output --> Website["可靠输出与直播流"]
    Obs --> Desktop["桌面端 IPC<br/>packages/protocol/src/desktop-ipc.ts"]
```

**图示来源** 
- [apps/companion/src/server.ts:20-120](file://apps/companion/src/server.ts#L20-L120)
- [apps/companion/src/app.ts:60-160](file://apps/companion/src/app.ts#L60-L160)
- [apps/companion/src/runtime/program-runtime.ts:80-150](file://apps/companion/src/runtime/program-runtime.ts#L80-L150)
- [apps/companion/src/match-context/rivalhub-connection.ts:35-130](file://apps/companiaon/src/match-context/rivalhub-connection.ts#L35-L130)
- [packages/protocol/src/desktop-ipc.ts:1-12](file://packages/protocol/src/desktop-ipc.ts#L1-L12)

**本节来源**
- [apps/companion/src/server.ts:20-120](file://apps/companion/src/server.ts#L20-L120)
- [apps/companion/src/app.ts:60-160](file://apps/companion/src/app.ts#L60-L160)
- [packages/protocol/src/desktop-ipc.ts:1-12](file://packages/protocol/src/desktop-ipc.ts#L1-L12)

## 核心组件

### 启动与装配入口

`server.ts` 首先解析主机、端口、WEB_ROOT、GSI_TOKEN、CAPTURE_DIR、HUD_CONFIG_PATH、SERIES_PROGRESS_CHECKPOINT_PATH 等环境变量，并决定是否需要启用录制、诊断日志和生产更新管理。只有当 GSI_TOKEN 非空且 HTTP 输出配置成功时，才继续构建应用实例。

关键初始化顺序如下：

| 阶段 | 动作 | 失败影响 |
|---|---|---|
| 环境变量解析 | 解析 HOST、PORT、GSI_TOKEN、CAPTURE_DIR、HUD_CONFIG_PATH 及本地 Web 策略 | GSI_TOKEN 为空会使进程以退出码 1 终止 |
| HTTP 输出 | 调用 `configuredHttpOutputs(process.env)` | 配置错误立即拒绝启动 |
| 采集记录器 | 根据 MIZAR_ENABLE_CAPTURE 创建采集、离线或禁用记录器 | 采集器异常不会中断启动 |
| 系列进度检查点 | 创建 JSON 检查点存储并注册诊断回调 | 写入失败作为诊断告警 |
| RivalHub 连接 | 从 rivalhub-connection.json 载入安装上下文 | 未配对仅限制在线可靠投递 |
| Steam 头像 | 从本地缓存目录载入头像 | 头像读取失败记录诊断 |
| HUD 配置存储 | 若 broadcast-config.json 不存在则主动载入默认文档 | 缺少文件由持久化层处理 |
| ProgramRuntime | 使用 producerInstanceId 与 liveSession 初始化运行时 | 运行时构造参数不完整会抛出错误 |
| 应用装配 | 把 recorder、rivalhubConnection、updates 等资源传入 `buildApp` | 网络不可用不阻断 Fastify 监听 |
| HTTP 监听 | 绑定 host 和 port | 监听失败后调用 `app.close()` 并退出 |
| 信号关闭 | 注册 SIGINT、SIGTERM 处理器 | 监视器超时强制退出 |

### 应用装配

`app.ts` 的 `buildApp` 接受 `CompanionAppOptions`，统一创建证据存储、本地 Web 主机、OBS 观察者、业务日志、网站输出服务、HUD 配置运行时、投影协调器和播放提示协调器。HTTP 路由由各自模块的 register 函数挂载，而跨模块状态则由运行时对象持有。

| 模块 | 职责 | 外部可见性 |
|---|---|---|
| match-context | 本地赛事、RivalHub 事件传输与匹配上下文绑定 | 部分通过 API 暴露 |
| hud-config | HUD 预设、布局、主题与激活态编辑 | 通过 `/hud/config` 相关接口 |
| obs | OBS WebSocket 连接、场景集合、音频路由、导出 | 主要受桌面 IPC 调度 |
| music | 音乐包与设备路由 | 通常由节目管线或桌面层触发 |
| orchestration | 编排状态与节目指令协调 | 多受内部生产者驱动 |
| output | 投影快照转换、可靠投递与网站同步 | 提供输出健康与重投接口 |
| telemetry | GSI 接入、CSTV 源、观测者工作空间、产品遥测 | `/gsi` 为入站端点 |
| updates | 发布产物校验与更新阶段记录 | 仅产品模式可用 |

**本节来源**
- [apps/companion/src/server.ts:20-190](file://apps/companion/src/server.ts#L20-L190)
- [apps/companion/src/server.ts:201-354](file://apps/companion/src/server.ts#L201-L354)
- [apps/companion/src/app.ts:1-160](file://apps/companion/src/app.ts#L1-L160)
- [apps/companion/src/app-options.ts:35-91](file://apps/companion/src/app-options.ts#L35-L91)

## 架构总览

CS2 并不直接与 Companion 通信，而是通过 Observer 配置的 GSI 向本地端口 POST 结构化数据。Companion 验证令牌后进入快速异步路径：可选写入采集记录、暴露原始接受值、适配语义数据、发出诊断，最终交由观察提交处理器并入队到 ProgramRuntime。

```mermaid
sequenceDiagram
    participant CS2 as "CS2 Observer"
    participant GSI as "GSI 入站控制器<br/>telemetry/gsi-ingress.ts"
    participant Commit as "观察提交链<br/>runtime/observation-commit.ts"
    participant Runtime as "ProgramRuntime<br/>runtime/program-runtime.ts"
    participant Projector as "投影协调器<br/>app.ts"
    participant Output as "网站输出服务<br/>output/service.ts"
    participant Obs as "OBS 运行时"

    CS2->>GSI: POST /gsi
    GSI->>GSI: 校验内容与内容类型
    GSI->>GSI: 验证 GSI_TOKEN
    GSI->>GSI: 清理敏感字段并适配语义
    GSI->>Commit: onObservation(observation)
    Commit->>Runtime: acceptObservation
    Runtime-->>Commit: ProgramCommitResult
    Commit->>Projector: publish(result)
    Projector->>Output: setCurrent(bundle, binding)
    Output->>Obs: 场景与音频变更
    Output->>GSI: 204 响应
```

**图示来源** 
- [apps/companion/src/telemetry/gsi-ingress.ts:120-200](file://apps/companion/src/telemetry/gsi-ingress.ts#L120-L200)
- [apps/companion/src/runtime/observation-commit.ts:10-52](file://apps/companion/src/runtime/observation-commit.ts#L10-L52)
- [apps/companion/src/output/service.ts:120-200](file://apps/companion/src/output/service.ts#L120-L200)

## 详细组件分析

### 启动与环境变量解析

`server.ts` 中的端口是 `Number.parseInt(process.env.PORT ?? '3000', 10)`，默认监听 `127.0.0.1:3000`。Web 静态根由 `WEB_ROOT` 显式指定，否则使用 local-web 层的默认实现。GSI 令牌是启动强约束；即使其他资源缺失，只要没有有效的 GSI_TOKEN，进程也会提前设置退出码并结束。

| 环境变量 | 用途 | 默认值或行为 |
|---|---|---|
| HOST | HTTP 监听主机 | `127.0.0.1` |
| PORT | HTTP 监听端口 | `3000` |
| WEB_ROOT | 网站静态根路径 | 未提供时使用内置默认 |
| LOCAL_WEB_LAN_MODE | 是否允许局域网访问 | 仅匹配 `1` 或 `true` |
| LOCAL_WEB_ALLOWED_ORIGINS | 本地 Web 允许来源白名单 | 解析为空数组 |
| GSI_TOKEN | CS2 观测认证令牌 | 必须为非空字符串 |
| CAPTURE_DIR | 录制、媒体与中间文件根目录 | 当前目录下的 `recordings/gsi` |
| HUD_CONFIG_PATH | HUD 配置文件位置 | `captureDir/../hud-config.json` |
| SERIES_PROGRESS_CHECKPOINT_PATH | 系列进度检查点文件 | `captureDir/../series-progress.json` |
| MIZAR_COMMIT | Git 提交标识 | `unknown` |
|MIZAR_ENABLE_CAPTURE | 是否启用采集记录 | 仅匹配 `1` 或 `true` |
| MIZAR_PRODUCT_INSTANCE | 产品实例标识 | 仅在携带制品和令牌时有效 |
| MIZAR_RUNTIME_TOKEN | 产品停止令牌 | 产品模式必填之一 |
| MIZAR_ARTIFACT_SHA256 | 制品摘要 | 产品模式必填之一 |
| MIZAR_DIAGNOSTICS_ENDPOINT | 诊断上报端点 | 产品模式下有默认值 |
|RIVALHUB_MANIFEST_URL_TEMPLATE | RivalHub 在线 Manifest 模板 | 可选 |
|RIVALHUB_BROADCAST_READ_TOKEN | RivalHub 广播读取令牌 | 可选 |

**本节来源**
- [apps/companion/src/server.ts:26-60](file://apps/companion/src/server.ts#L26-L60)
- [apps/companion/src/server.ts:310-354](file://apps/companion/src/server.ts#L310-L354)

### 采集记录器与健康降级

采集记录器遵循“尽量可用、失败降级”的原则：

1. 若开启录制，尝试创建带 GSI 生产配置的采集记录器。
2. 如果创建失败，返回禁用记录器并打印诊断。
3. 若未开启录制，返回离线记录器并异步清理旧自动捕获目录。

录制健康信息会在关闭阶段检查；即使采集器不可用，仍可进行普通 HTTP、WebSocket 和投影计算。因此，GSI 帧丢失会导致后续快照陈旧检测生效，但不会表现为整个服务崩溃。

**本节来源**
- [apps/companion/src/server.ts:78-120](file://apps/companion/src/server.ts#L78-L120)
- [apps/companion/src/telemetry/gsi-ingress.ts:120-200](file://apps/companion/src/telemetry/gsi-ingress.ts#L120-L200)

### 系列进度检查点

`JsonSeriesProgressCheckpointStore` 在启动阶段构造，并接收检查点文件路径和诊断回调。之后由 `createProgramRuntime` 注入 ProgramRuntime。运行时在绑定新 MatchContext 时读取检查点；如果检查点兼容当前比赛，则以恢复模式推进；否则增加进度问题并继续重建。

这种设计保证重启后仍能延续系列进度，同时避免用过期 checkpoint 污染新比赛。

**本节来源**
- [apps/companion/src/server.ts:120-145](file://apps/companion/src/server.ts#L120-L145)
- [apps/companion/src/runtime/program-runtime.ts:250-340](file://apps/companion/src/runtime/program-runtime.ts#L250-L340)

### HUD 配置存储

`HudConfigStore` 维护 HUD 预设、布局和主题三种资源的文档状态、激活预设、编辑器版本以及持久化错误标记。它内部使用串行提交队列，确保多个页面或后端请求不会并发覆盖同一个修订。

启动时：

- 存在自定义持久化实现时会读取已应用文档。
- 没有持久化但指定了文件路径时会走文件加载分支。
- `broadcast-config.json` 不存在时触发初始载入，使 HUD 拥有默认文档。
- 每次提交都会重新计算 ETag、活动修订号和编辑器修订号。

**本节来源**
- [apps/companion/src/hud-config/store.ts:1-170](file://apps/companion/src/hud-config/store.ts#L1-L170)
- [apps/companion/src/server.ts:145-175](file://apps/companion/src/server.ts#L145-L175)

### ProgramRuntime 与观察提交链

`ProgramRuntime` 是可变运行时状态的唯一所有者。它保存 `RuntimeState`、最近转换、身份解析、系列进度以及连续性策略。观察提交链的作用是保持输入顺序，并在遇到陈旧帧时提升程序源生成代次，从而避免把远落帧当作最新画面。

`createObservationCommit` 的主要流程包括：

1. 从运行时获取当前 `ProgramSourceGeneration`。
2. 判断最近接受的时序戳是否超过 `continuityPolicy.staleAfterMs`。
3. 若超出阈值，调用 `advanceProgramSourceGeneration` 并先发布一次断代结果。
4. 调用 `acceptObservation` 生成 `ProgramCommitResult`。
5. 示例图绑定只在样本场景下追加命令快照。
6. 通过 `publish` 将结果推送给上层。

```mermaid
flowchart TD
    Start["收到观察帧"] --> ReadCurrent["读取当前程序源代数"]
    ReadCurrent --> Stale{"是否超过陈旧窗口？"}
    Stale -->|是| Advance["推进程序源代数"]
    Advance --> PublishAdvance["发布断代快照"]
    Stale -->|否| Accept["acceptObservation"]
    PublishAdvance --> Accept
    Accept --> Disposition{"结果是否被忽略？"}
    Disposition -->|是| ReportIgnored["上报忽略原因"]
    Disposition -->|否| Next
    ReportIgnored --> Next["组装并调用 publish"]
    Next --> Acceptance{"是否实际接受？"}
    Acceptance -->|是| Success["下游消费者可获得新快照"]
    Acceptance -->|否| Wait["保持原有投影"]
```

**图示来源** 
- [apps/companion/src/runtime/observation-commit.ts:10-52](file://apps/companion/src/runtime/observation-commit.ts#L10-L52)

**本节来源**
- [apps/companion/src/runtime/program-runtime.ts:80-150](file://apps/companion/src/runtime/program-runtime.ts#L80-L150)
- [apps/companion/src/runtime/observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)

### 运行时生命周期三个阶段

Companion 的核心运行时概念可以抽象为三个阶段，对应业务生命周期方法语义：

| 阶段 | 典型调用方 | 主要目的 |
|---|---|---|
| prepare | 采集初始化与 HUD 预渲染准备 | 建立数据结构、加载 HUD、预热观察者辅助，但不承诺实时直播 |
| beginProduction | 站点输出 ready 钩子和在线匹配绑定 | 开始将 ProjectionBundle 提交为 LiveSnapshot，打开可靠投递缓冲和输出消费者 |
| finishProduction | 关闭 hook、产品停止端点或 SIGTERM/SIGINT | 停止导播、释放 OBS、清空输出投递、写出检查结果 |

在生产阶段，`OutputService.afterRuntimeMutation` 会合并当前 projection、匹配上下文、地图名册缓存和 map_started/map_ended 可靠事件；若直播尚未就绪、仍在试跑或 outbox 未就绪，则暂缓投递，避免产生无效竞争。

**本节来源**
- [apps/companion/src/output/service.ts:100-200](file://apps/companion/src/output/service.ts#L100-L200)
- [apps/companion/src/output/website-lifecycle.ts:120-192](file://apps/companion/src/output/website-lifecycle.ts#L120-L192)
- [apps/companion/src/runtime/program-runtime.ts:200-250](file://apps/companion/src/runtime/program-runtime.ts#L200-L250)

### 网站输出与 OBI 交互

`OutputService` 不仅承担投影快照序列化，还维护可靠事件投递。它的出站路径有两种：

- 通过 RivalHub 连接发送可靠事件和直播快照。
- 退回本地 sink 或重试队列。

RivalHub 断开时，RivalHub 事件传输会使用执行键、匹配 ID、live session ID 和 authorityRevision 进行去重与故障定位；`closeWebsiteOutput` 对远端收尾设置了 9 秒超时，并把超时错误交给远程失败处理器，而不是让关闭本身无限阻塞。

```mermaid
sequenceDiagram
    participant Runtime as "ProgramRuntime"
    participant Output as "OutputService"
    participant Website as "网站输出路由"
    participant Hub as "RivalHub 连接"
    participant Client as "网站客户端"

    Runtime->>Output: afterRuntimeMutation
    Output->>Output: 缓存 bundle 与 map 名册
    Output->>Hub: sendLive(snapshot)
    Hub->>Client: WebSocket 直播流
    Client->>Hub: 可靠事件确认
    Hub->>Output: delivery result
    Output->>Output: 清理出队记录
    Note over Output,Hub: 网络失败时保留可靠队列供下次间隔刷新
```

**图示来源** 
- [apps/companion/src/output/website-lifecycle.ts:40-140](file://apps/companion/src/output/website-lifecycle.ts#L40-L140)
- [apps/companion/src/output/service.ts:80-200](file://apps/companion/src/output/service.ts#L80-L200)
- [apps/companion/src/match-context/rivalhub-connection.ts:130-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L130-L200)

**本节来源**
- [apps/companion/src/output/service.ts:1-200](file://apps/companion/src/output/service.ts#L1-L200)
- [apps/companion/src/output/website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)

### HUD 配置、音乐与节目管线的耦合点

HUD 配置存储在编译后由 `createHudConfigStore` 或直接使用选项提供的 store 参与装配。投影协调器会把 HUD document 纳入控制面视图；节目 SceneController 与 Director 读取舞台元信息；音乐系统则通过 OBI 或桌面通道控制播放设备与曲目。这些子系统不直接修改 GSI 流，而是消费运行时提供的状态：

- 节目阶段和地图名称来自 `current` 运行时快照。
- 地图执行重置来自 `resetMapExecution`。
- 队伍侧映射来自 identity 解析。
- 音乐播放由节目 cue 或编排指令触发，而非每帧 GSI 推送。

**本节来源**
- [apps/companion/src/app.ts:60-120](file://apps/companion/src/app.ts#L60-L120)
- [apps/companion/src/hud-config/store.ts:1-120](file://apps/companion/src/hud-config/store.ts#L1-L120)
- [apps/companion/src/runtime/program-runtime.ts:190-240](file://apps/companion/src/runtime/program-runtime.ts#L190-L240)

### Shutdown 安全退出流程

`registerCompanionShutdown` 在 Fastify 的 `onClose` hook 中执行。关闭步骤按以下顺序收敛：

1. 停止 Director。
2. 停止观察观察者和演示层订阅。
3. 关闭摄像头、音乐和游戏音频。
4. 等待 OBS 退出，最多约 4 秒，防止永久阻塞。
5. 关闭 OBS。
6. 并行停止 CSTV 消费者和交付消费者。
7. 关闭投影、播放提示和网站投递。
8. 刷新网站诊断。
9. 关闭运行时和传输。
10. 写入 HUD 配置。
11. 刷写播报收据与录制器最终状态。
12. 关闭业务日志与支持日志。
13. 关闭网站输出。
14. 取消匹配绑定订阅。
15. 任一闭合约失败会收集错误，并在结束时抛出 `AggregateError`。
16. 成功后再写入运行时 flush receipt。

```mermaid
flowchart TD
    Signal["SIGINT 或 SIGTERM"] --> Hook["Fastify onClose 钩子"]
    Hook --> Director["停止导播"]
    Director --> Observation["停止观察者"]
    Observation --> Media["关闭镜头与音频"]
    Media --> ObsExit["等待 OBS 退出"]
    ObsExit --> CloseObs["关闭 OBS"]
    CloseObs --> Delivery["停止 CSTV 与投递消费者"]
    Delivery --> Projections["关闭投影和提示"]
    Projections --> FlushDiag["刷新诊断"]
    FlushDiag --> RuntimeClose["关闭运行时与传输"]
    RuntimeClose --> FlushHud["写出 HUD 配置"]
    FlushHud --> FlushReceipts["刷新录制与收据"]
    FlushReceipts --> Business["关闭业务与支持日志"]
    Business --> OutputClose["关闭网站输出"]
    OutputClose --> Unbind["取消匹配绑定"]
    Unbind --> Failures{"是否有关闭失败？"}
    Failures -->|是| Aggregate["抛出组合错误"]
    Failures -->|否| Receipt["写入运行时 flush receipt"]
    Receipt --> Exit["正常退出"]
```

**图示来源** 
- [apps/companion/src/runtime/shutdown.ts:20-125](file://apps/companion/src/runtime/shutdown.ts#L20-L125)
- [apps/companion/src/server.ts:310-354](file://apps/companion/src/server.ts#L310-L354)

**本节来源**
- [apps/companion/src/runtime/shutdown.ts:1-125](file://apps/companion/src/runtime/shutdown.ts#L1-L125)
- [apps/companion/src/server.ts:310-354](file://apps/companion/src/server.ts#L310-L354)

## 依赖关系分析

Companion 的外部依赖可以分为三类：

| 依赖 | 作用 | 边界约束 |
|---|---|---|
| CS2 + GSI | 提供比赛、地图、统计和阶段变化 | 通过 `/gsi` POST 与 `GSI_TOKEN` 鉴权 |
| OBS | 承载场景集合、媒体源、录制和音频 | 通过 OBI WebSocket 或由桌面端调度 |
| RivalHub | 提供在线选手名册、赛程窗口和广播数据 | 需要安装上下文和在线令牌 |
| 桌面 IPC | 管理窗口、安装过程、OBS 原生能力 | 协议类型由 `desktop-ipc.generated.ts` 生成 |
| 本地文件系统 | 保存检查点、HUD 配置、可靠事件和业务日志 | 使用替换式 JSON 与序列化提交 |
| Local Web | 支持 operator、HUD、资源预览和调试页 | 受 LAN 模式和白名单限制 |

```mermaid
graph LR
    CS2["CS2 Observer"] -- "GSI POST" --> Companion["Companion 服务端"]
    Companion -- "OBI 指令" --> OBS["OBS WebSocket"]
    Companion -- "API 与 WS" --> LocalWeb["Local Web"]
    Companion -- "可靠事件与直播快照" --> Website["网站客户端"]
    Companion -- "读取在线清单" --> RivalHub["RivalHub"]
    Companion -- "桌面命令" --> Desktop["桌面端 IPC"]
    Companion -- "检查点与日志" --> Disk["本地磁盘"]
```

**图示来源** 
- [apps/companion/src/telemetry/gsi-ingress.ts:120-200](file://apps/companion/src/telemetry/gsi-ingress.ts#L120-L200)
- [apps/companion/src/output/website-lifecycle.ts:60-140](file://apps/companion/src/output/website-lifecycle.ts#L60-L140)
- [packages/protocol/src/desktop-ipc.ts:1-12](file://packages/protocol/src/desktop-ipc.ts#L1-L12)

**本节来源**
- [apps/companion/src/app.ts:1-160](file://apps/companion/src/app.ts#L1-L160)
- [apps/companion/src/output/website-lifecycle.ts:1-192](file://apps/companion/src/output/website-lifecycle.ts#L1-L192)
- [packages/protocol/src/desktop-ipc.ts:1-12](file://packages/protocol/src/desktop-ipc.ts#L1-L12)

## 性能考虑

Companion 的关键路径设计尽量避免阻塞 HTTP 响应：

1. GSI 路径只做令牌校验、payload 清洗、适配和同步派发；I/O 如录制发生在 catch block 或独立回调中。
2. 观察提交仅修改内存状态并调用 `publish`，真正的 I/O 由下游输出服务和 OBI 驱动。
3. 网站输出使用定时器刷新可靠队列，并在 `setInterval` 上调用 `unref()`，使残留定时器不影响进程退出。
4. 陈旧检测以 20 秒为默认窗口，超过阈值会提升源代数并重新投影，避免旧地图或旧阶段持续显示。
5. 关闭阶段对 OBS 出口设置 4 秒等待，防止 OBI 挂起拖慢整个进程退出。
6. RivalHub 远端收尾超时设为 9 秒，避免 `shutdown` 在远端无应答时长期停滞。

优化建议包括：

- 不要将 GSI payload 大小接近 64KB 上限持续推送。
- 不要在 `onAcceptedRaw`、`onObservation`、`onGsiDiagnostics` 中执行重量级 I/O。
- 避免在高频率投影下重复开启大量网站消费者。
- 合理复用 `ProjectionCoordinator`，而不为每个帧重建协调器。
- 在低吞吐环境中调大 `staleAfterMs`，减少频繁断代造成的抖动。

[本节未直接引用具体代码片段]

## 故障排查指南

### GoTV 或 GSI 连接超时

症状：`/gsi` 无法收到数据，或者收到 401、415、204。

排查步骤：

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| 返回 401 | `root.auth.token` 与 `GSI_TOKEN` 不一致 | 核对 cs2_observer_cfg 或 GSI 客户端配置 |
| 返回 415 | Content-Type 不是 JSON | 确保 GSI 发送 `application/json` |
| 返回 400 | root 不是对象 | 修正 GSI 输出格式 |
| 一直 204 | 已接受、源被 drop 或 `canAccept` 返回 false | 检查 observer 负载、source 分类和接受开关 |
| 无 204 也没有日志 | 请求未在 Fastify 内完成 | 检查上游代理、网关超时和安全组 |

GSI body 限制为 64KB，单请求超时语义由调用环境控制，内部自适应时钟采样使用 `performance.now()`。

**本节来源**
- [apps/companion/src/telemetry/gsi-ingress.ts:1-110](file://apps/companion/src/telemetry/gsi-ingress.ts#L1-L110)

### OBS WebSocket 断开后自动恢复

OBS 断开不会立即终止整个进程，因为 `OutputService` 会将投递失败归入下一次刷新循环。关闭阶段的 OBS 等待有 4 秒保护；如果 adapter 关闭后立即再次安排未确认状态，关闭逻辑会先 clearTimeout 再重新等待，避免死锁。

如果仍然无法正常恢复，应检查：

1. OBS WebSocket URL 和口令是否在 `obs.json` 中正确更新。
2. 是否处于 `finishProduction` 或 demo trial quarantine 状态。
3. 是否在关闭过程中出现 `waitForObsExit` 未确认警告。
4. 音频调度器是否在 `closeMusic` 之前被关闭。

**本节来源**
- [apps/companion/src/runtime/shutdown.ts:40-100](file://apps/companion/src/runtime/shutdown.ts#L40-L100)
- [apps/companion/src/output/service.ts:60-120](file://apps/companion/src/output/service.ts#L60-L120)

### 生产会话残留

如果服务重启后仍看到上一场地图或系列结果，可能是：

1. `SERIES_PROGRESS_CHECKPOINT_PATH` 指向旧的 series-progress.json。
2. 检查点与新 matchId 不兼容，导致初始化进度被拒绝。
3. `resetSession(transient = false)` 保留了前一轮运行时序列。
4. Demo 恢复模式启用了隔离 trial，但 `quarantineRecoveredTrial` 未能设置隔离标记。

建议：

- 清理 `series-progress.json` 并重新建立匹配上下文。
- 检查 `restoreDeliveryContinuity` 仅能在 `runtimeSeq === 0` 时调用。
- 在测试场景中验证 `fixtureTelemetrySuppressed` 是否与 `fixtureSeriesProgressActive` 同步清除。

**本节来源**
- [apps/companion/src/runtime/program-runtime.ts:170-240](file://apps/companion/src/runtime/program-runtime.ts#L170-L240)
- [apps/companion/src/output/website-lifecycle.ts:160-192](file://apps/companion/src/output/website-lifecycle.ts#L160-L192)

### 窗口与场景集合未关闭

典型泄漏点是：

- Director 未被 `stopDirector` 停止。
- Presentation 订阅未取消。
- Camera、Music、GameAudio 未依次关闭。
- OBS 适配器在 `waitForObsExit` 超时后关闭，但没有重新确认 exit status。
- Website output 的可靠投递 timer 未进入 unref 分支。
- HUD 配置 `flush` 后仍有 `persistenceError`，关闭时抛出 `hud_config_close_unconfirmed`。
- Business journal 因 `write_failed` 或未提交变更而被判定未完成。

排查顺序应为：关闭顺序日志 → OBS exit status → reliable outbox 记录 → business journal 状态 → HUD persistence error。

**本节来源**
- [apps/companion/src/runtime/shutdown.ts:20-125](file://apps/companion/src/runtime/shutdown.ts#L20-L125)

### RivalHub 远端收尾超时

当网站需要同步时，`closeWebsiteOutput` 会发起 `shutdownSource`，并用 AbortController 控制信号；若 9 秒无响应则主动 abort 并向上抛出“数据源远端收尾超时”。此错误会被 `catch(onRemoteFailure)` 吸收，但仍会影响 close promise 的最终完成顺序。运维侧应在远端加入监控指标：`pairing_state`、`sync_health.status`、`control_failure.execution_key`。

**本节来源**
- [apps/companion/src/output/website-lifecycle.ts:16-40](file://apps/companion/src/output/website-lifecycle.ts#L16-L40)
- [apps/companion/src/match-context/rivalhub-connection.ts:130-200](file://apps/companion/src/match-context/rivalhub-connection.ts#L130-L200)

## 结论

Companion 是一个面向 CS2 比赛运行的本地后端：它以 Fastify 服务形态暴露 GSI、本地 Web 和输出管理接口，使用 ProgramRuntime 统一管理比赛状态，再通过 WebsiteOutput 和 OBS 适配将状态投射到外部系统。其设计重点在于：

- 明确区分 prepare、beginProduction 与 finishProduction。
- 用陈旧检测和源代数保证投影不会回退。
- 在关闭阶段按严格顺序回收 Director、观察者、OBS、输出和日志资源。
- 在网络和设备不可用时优先记录诊断，而非阻塞主线程。
- 通过环境变量和产品运行元数据提供灵活部署方案。

理解这条主线后，可以在不修改核心运行时的前提下，扩展新输出目标、接入新的 RivalHub 数据源或为桌面端新增 IPC 命令。

## 附录：配置与能力边界

### 进程与网络

| 配置项 | 默认值 | 说明 |
|---|---:|---|
| HOST | `127.0.0.1` | 本地监听地址 |
| PORT | `3000` | HTTP 监听端口 |
| GSI_BODY_LIMIT_BYTES | 65536 | GSI body 限制 |
| GSI_REQUEST_TIMEOUT_MS | 5000 | GSI 请求超时语义参考值 |
| COMPANION_SHUTDOWN_WATCHDOG_TIMEOUT_MS | 30000 | 关闭监视器超时 |
| 录制目录 | `./recordings/gsi` | 由 CAPTURE_DIR 推断 |
| HUD 配置路径 | 录制目录父目录的 `hud-config.json` | 可通过 HUD_CONFIG_PATH 覆盖 |
| 系列进度检查点 | 录制目录父目录的 `series-progress.json` | 可通过 SERIES_PROGRESS_CHECKPOINT_PATH 覆盖 |

### 对外能力边界表

以下表格说明哪些能力由 Companion 直接提供，哪些必须由桌面 IPC 介入。

| 功能 | Companion 直接实现 | 需要桌面 IPC |
|---|---|---|
| CS2 GSI 接入 | 是，提供 `/gsi` 端点 | 否 |
| 匹配上下文装载 | 是，支持本地和 RivalHub | RivalHub Manifest 下载由自身处理 |
| HUD 配置读写 | 是，包含资源列表、激活与版本控制 | 否 |
| 网站输出 | 是，包含可靠投递与快照转换 | 否 |
| OBS WebSocket | 部分，连接与场景操作通过 OBI | 窗口、原生进程、安装包管理通过 IPC |
| 音乐播放 | 部分，路由与设备管理 | 包加载与系统音频策略常需桌面层协助 |
| 节目 Director | 部分，基于运行时状态与 cue | 桌面层可注入更高优先级控制 |
| 诊断与服务发现 | 部分，支持本地日志、产品遥测 | 诊断端点和分发由产品壳层管理 |
| 更新流程 | 部分，记录 stage 和版本信息 | 安装、签名与权限在桌面侧 |
| 屏幕与窗口 | 否 | 是 |
| 原生采集日志 | 否 | 是 |
| 本地赛事试运行恢复 | 是，但输出需进入 quarantine | 由桌面触发恢复 |

`desktop-ipc.ts` 暴露的类型来自生成的命令描述；Companion 不应假设命令返回值结构，应由协议层统一契约驱动。

**本节来源**
- [apps/companion/src/server.ts:26-120](file://apps/companion/src/server.ts#L26-L120)
- [apps/companion/src/telemetry/gsi-ingress.ts:120-200](file://apps/companion/src/telemetry/gsi-ingress.ts#L120-L200)
- [packages/protocol/src/desktop-ipc.ts:1-12](file://packages/protocol/src/desktop-ipc.ts#L1-L12)