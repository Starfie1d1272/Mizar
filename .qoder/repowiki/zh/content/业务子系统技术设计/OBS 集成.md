# OBS 集成

<cite>
**本文档引用的文件**
- [runtime.ts](file://apps/companion/src/obs/runtime.ts)
- [connection.ts](file://apps/companion/src/obs/connection.ts)
- [reconcile.ts](file://apps/companion/src/obs/reconcile.ts)
- [video-transaction.ts](file://apps/companion/src/obs/video-transaction.ts)
- [adapter.ts](file://apps/companion/src/obs/adapter.ts)
- [audio-policy-controller.ts](file://apps/companion/src/obs/audio-policy-controller.ts)
- [managed-resources.ts](file://apps/companion/src/obs/managed-resources.ts)
- [capture-initialization.ts](file://apps/companion/src/obs/capture-initialization.ts)
- [config.ts](file://apps/com companion/src/obs/config.ts)
- [diagnostics.ts](file://packages/protocol/src/diagnostics.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [obser ver-diagnostics.test.ts](file://apps/companion/test/observer-diagnostics.test.ts)
- [obs-video-transaction.test.ts](file://apps/companion/test/obs-video-transaction.test.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与模块定位](#项目结构与模块定位)
3. [OBS 运行时入口与生命周期](#obs-运行时入口与生命周期)
4. [连接、认证与重连策略](#连接认证与重连策略)
5. [视频事务与画布同步](#视频事务与画布同步)
6. [场景切换幂等性与来源管理](#场景切换幂等性与来源管理)
7. [音频通道与静音控制](#音频通道与静音控制)
8. [诊断探测与健康指标](#诊断探测与健康指标)
9. [典型问题排查流程](#典型问题排查流程)
10. [依赖关系分析](#依赖关系分析)
11. [生产环境与退出清理要求](#生产环境与退出清理要求)
12. [结论](#结论)

## 引言

本仓库采用「前端展示 + 控制台应用」分层设计，`apps/companion` 负责与本地 OBS Studio 建立 WebSocket 控制通路。Mizar 并不直接创建全局 UI，而是在名为 `Mizar 制播` 的专用场景集合中维护游戏采集来源、浏览器来源、程序化场景以及受管音频资源；运行期再把程序画面切换到目标场景，从而实现可自动化的赛事画面编排。

本文围绕以下问题展开：`obs/runtime.ts` 如何装配适配器、音频控制器与连接监控；Mizar 如何通过 `ObsConnection` 维护连接生命周期，通过 `ObsAdapter` 与 `reconcile.ts` 管理场景、来源和切换；视频设置如何通过带持久化日志的视频事务安全修改或恢复；认证失败、超时、断连后如何重试；以及诊断组件如何报告可用性、发现项和连接事实。最后给出面向运维和开发人员的调用示例、排查流程图，并强调生产环境必须恢复 OBS 原始场景集合。

## 项目结构与模块定位

```mermaid
graph TB
  subgraph "控制台应用层"
    App["应用进程"]
    Runtime["obs/runtime.ts"]
  end

  subgraph "OBS 适配层"
    Adapter["obs/adapter.ts"]
    Connection["obs/connection.ts"]
    Reconcile["obs/reconcile.ts"]
    VideoTransaction["obs/video-transaction.ts"]
    AudioPolicy["obs/audio-policy-controller.ts"]
    Config["obs/config.ts"]
  end

  subgraph "OBS 实际状态"
    ObsScenes["OBS 场景集合"]
    ObsInputs["OBS 输入来源"]
    ObsOutputs["OBS 流输出"]
  end

  App --> Runtime
  Runtime --> Adapter
  Runtime --> AudioPolicy
  Runtime --> Config
  Adapter --> Connection
  Adapter --> Reconcile
  Reconcile --> VideoTransaction
  Connection --> ObsScenes
  Connection --> ObsInputs
  Connection --> ObsOutputs
```

**图表来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [adapter.ts:1-100](file://apps/companion/src/obs/adapter.ts#L1-L100)
- [connection.ts:1-80](file://apps/companion/src/obs/connection.ts#L1-L80)
- [reconcile.ts:1-60](file://apps/companion/src/obs/reconcile.ts#L1-L60)

`runtime.ts` 是 Mizar 与 OBS 的装配点；当未提供配置文件时返回空对象，避免在无 OBS 环境下加载不必要的资源。它依次构造配置存储、音频路由、适配器、游戏音频策略，并在应用启动钩子中尝试恢复视频和节目场景。

**本节来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)

## OBS 运行时入口与生命周期

`createObsRuntime` 根据是否传入 `configPath` 决定完整模式还是降级模式。完整模式下它会创建：

| 组件 | 职责 |
| --- | --- |
| `ObsConfigStore` | 读取主机地址、端口、密码，并提供订阅器驱动配置变更重置 |
| `ObsAudioRouting` | 保存当前播放会话下的音频路由状态，并确认旧路由配置的退役 |
| `ObsAdapter` | 封装连接、场景校验、修复、切换、录制/直播输出与资源清理 |
| `GameAudioController` | 在游戏音频策略上下文中协调受控麦克风与业务音频 |
| `stopEvidence` 订阅 | 记录 OBE 场景集合变化、节目场景变化等观测事件 |

适配器接收四个副作用回调：错误日志回调、音频路由对象、视频事务实例、采集预热对象，以及构建版本号。适配器自身会构造输出控制器、音频协调器和 BP Overlay 所有者；其中输出控制器在输出空闲时会主动触发恢复任务。

运行时在 `onReady` 阶段执行 `restoreVideo()`，随后执行 `restoreProgram()`。如果恢复阶段抛出异常，则不会阻断应用就绪，而是将 `production_recovery` 诊断记录为待处理状态。这意味着生产环境可能处于「尚未完全恢复」的可观察状态，而非立即失败退出。

`confirmStartup` 使用 `Promise.allSettled` 并发确认：

- 受管资源的旧配置需要退役；
- 音频路由的新会话已确认；
- 游戏音频策略（若存在）已完成确认。

任何被拒绝的操作都不会阻塞其他确认步骤；最终仅把失败的环节按诊断事件上报，并把清理延迟到下次启动。这种设计适合多进程重启或上游服务尚未就绪的场景。

```mermaid
stateDiagram-v2
  [*] --> 未初始化 : 未提供配置路径
  [*] --> 等待就绪 : 提供配置路径
  等待就绪 --> 恢复视频 : onReady 钩子
  恢复视频 --> 恢复节目 : 视频恢复成功
  恢复视频 --> 恢复待办 : 视频恢复失败
  恢复节目 --> 运行中 : 恢复完成
  恢复待办 --> 运行中 : 应用继续运行但需人工关注
  运行中 --> 配置更新 : 配置文件变化
  配置更新 --> 重新连接 : reset()
  重新连接 --> 运行中 : reconnect
```

[该状态图描述运行时与连接的抽象生命周期，不直接对应单一源码行，因此不提供图表来源]

**本节来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)

## 连接、认证与重连策略

`ObsConnection` 是底层 WebSocket 的生命周期中心。它的内部状态包括 `disconnected`、`connecting`、`initializing`、`ready` 和 `switching`。连接建立前必须经过 `open(epoch)`：检查配置、分配新的 epoch、转发订阅、连接并进入初始化序列。

### 超时

代码对多种操作使用有界超时：

| 操作 | 默认超时 | 语义 |
| --- | --- | --- |
| 基础 RPC | 约 4 秒 | 常规请求 |
| 场景集合命令 | 约 15 秒 | 切换或创建场景集合 |
| 初始化准备 | 约 6 秒 | 获取版本、场景列表并稳定就绪 |
| 订阅变更 | 可变 | 随退避递增到最大 15 秒 |

每个请求都通过 `bounded` 与截止时间比较，避免因单个消息丢失而长期挂起。

### 认证失败

永久性失败包含固定码 `4008`、`4009`、`4010`、`4011` 与字符串 `AuthenticationFailed`。遇到这些状态时，连接不再安排指数退避重试，从而防止反复提交无效凭据。非永久错误会通过退避队列继续重连。

### 重连时序

```mermaid
sequenceDiagram
  participant App as "应用"
  participant Connection as "ObsConnection"
  participant Client as "RequestSocket"
  participant Obs as "OBS"

  App->>Connection: connect()
  Connection->>Client: open(epoch)
  Client->>Obs: 连接地址并传入密码
  Obs-->>Client: 连接关闭或认证成功
  alt 认证成功
    Client->>Connection: ensureReady()
    Connection->>Obs: GetVersion
    Connection->>Obs: GetSceneCollectionList
    Connection-->>App: ready
  else 认证失败或其他永久错误
    Client-->>Connection: 连接关闭原因
    Connection->>Connection: retire()、invalidate()
    Connection-->>App: reject 且不排入重试队列
  else 普通网络或超时错误
    Client-->>Connection: 连接关闭原因
    Connection->>Connection: scheduleRetry()
    Note over Connection: 指数退避再次尝试
  end
```

**图表来源**
- [connection.ts:1-80](file://apps/companion/src/obs/connection.ts#L1-L80)
- [connection.ts:201-320](file://apps/companion/src/obs/connection.ts#L201-L320)
- [connection.ts:320-420](file://apps/companion/src/obs/connection.ts#L320-L420)

### 调用方视角的连接可用性

上层通常不直接判断 socket 是否打开，而是查看：

- `ObsAdapter.collectionState`：`disconnected`、`switching`、`managed`、`external`。
- `ObsAdapter.rpcState`：来自 `ObsConnection.state`。
- `ObsStatus.connection`：`connected`、`unavailable`、`password_required`、`invalid_password`。
- `findings`：用于说明场景集合、转场、来源布局等资源状态。

若连接进入 `invalid_password` 或 `unavailable`，应停止新的切换操作；对于已经处于 `managed` 状态的集合，仍可依赖已有资源进行有限的只读诊断。

**本节来源**
- [connection.ts:1-80](file://apps/companion/src/obs/connection.ts#L1-L80)
- [connection.ts:201-420](file://apps/companion/src/obs/connection.ts#L201-L420)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)

## 视频事务与画布同步

`ObsVideoTransaction` 负责安全地修改 OBS 画布、输出分辨率与帧率，并通过临时日志文件保证跨进程崩溃、请求中断和回滚都能恢复。

它使用的持久结构包含：

| 字段 | 含义 |
| --- | --- |
| `id` | 唯一事务 ID |
| `endpoint` | 发起修改的连接端点 |
| `profile` | OBS 配置档名称 |
| `before` | 修改前的画布与帧率元组 |
| `applied` | 希望写入的目标画布与帧率 |
| `phase` | `prepared`、`sent`、`confirmed` |

### 幂等与复用

`preflight` 先判断是否存在未完成的事务。若上次事务的端点或配置档已变化，则直接提示用户回到原配置档；否则会在写视频变更前检查没有活跃视频输出。

`prepare` 的阶段推进顺序为：

1. 读取当前视频状态；
2. 若已存在 `confirmed` 日志且状态仍可用，跳过重复修改；
3. 检查当前视频状态与期望帧率的等价分母，避免把有效帧率误判为漂移；
4. 再次验证无活跃输出；
5. 以原子方式写入临时 JSON 并链接/命名到持久路径；
6. 通过 `valid()`、最新 profile 和视频参数三重校验后标记为 `sent`；
7. 发出 `SetVideoSettings`；
8. 读回结果，匹配后才标记为 `confirmed`；
9. 失败分支会尝试恢复，而不是盲重重放写入。

### 恢复策略

`restore` 支持显式传入 `id` 来恢复特定事务。对于 `prepared` 阶段，只需删除日志即可撤销。对于已发送但未确认的状态，会计算需要还原的宽/高、数值对，并只在必要时再发送一次恢复写入。如果恢复过程中出现活跃输出，异常会保留 `video_output_active` 信息，便于运维看到具体是哪个输出阻止了恢复。

```mermaid
flowchart TD
  Start([开始 prepare]) --> Read["读取持久日志与当前视频状态"]
  Read --> HasConfirmed{"存在 confirmed 日志且仍适用"}
  HasConfirmed -->|是| CheckValid["验证 valid() 与最新状态"]
  CheckValid -->|通过| ReturnId["返回原有事务 id"]
  CheckValid -->|失败| ThrowChanged["抛出版本或视频已变错误"]
  HasConfirmed -->|否| Patch["计算 before 与目标帧率的差异"]
  Patch --> NoPatch{"无需更改"}
  NoPatch -->|是| ReturnNull["返回 null"]
  NoPatch -->|否| OutputCheck["检查当前无活跃视频输出"]
  OutputCheck --> WriteLog["原子写入 prepared 日志"]
  WriteLog --> Recheck["再次读取最新状态并校验"]
  Recheck --> Send["提交 SetVideoSettings"]
  Send --> Confirm{"结果已确认"}
  Confirm -->|是| Done(["返回新事务 id"])
  Confirm -->|否| Restore["尝试恢复并提交 restore_pending"]
```

**图表来源**
- [video-transaction.ts:1-200](file://apps/companion/src/obs/video-transaction.ts#L1-L200)
- [video-transaction.ts:201-320](file://apps/companion/src/obs/video-transaction.ts#L201-L320)

视频事务中的常见错误包括：

| 错误语义 | 触发条件 |
| --- | --- |
| `outputs_unknown` | 无法解析输出列表或输出项 |
| `video_output_active` | 存在正在运行的视频输出 |
| `profile_changed` | 修改期间 OBS 配置档已切换 |
| `video_changed` | 期望修改前后状态不一致，或外部又改了视频设置 |
| `restore_unconfirmed` | 恢复后的视频设置未读回一致 |
| `restore_pending` | 恢复过程发生错误，需要人工介入 |

**本节来源**
- [video-transaction.ts:1-320](file://apps/companion/src/obs/video-transaction.ts#L1-L320)
- [obs-video-transaction.test.ts](file://apps/companion/test/obs-video-transaction.test.ts)

## 场景切换幂等性与来源管理

场景逻辑集中在 `reconcile.ts` 中，由 `ObsAdapter` 在更高层组合资源创建、来源身份冲突检查和采集窗口修复。

### 幂等的准备目标

`switchObsScene` 在真正发送切换请求之前：

1. 检查信号是否已中止；
2. 校验当前 `valid()` 条件；
3. 确认当前仍使用 `Mizar 制播` 场景集合；
4. 对目标场景执行视觉契约检查；
5. 若当前节目场景已是目标名称，则只读取过渡游标；
6. 若游标已到达 1，直接视为完成；
7. 查找目标转场；
8. 可选地为淡入淡出注册 `onTransitionVideoEnded`；
9. 调用 `SetCurrentProgramScene`；
10. 对于淡入淡出，用最长 `durationMs + 1000` 毫秒的兜底等待验证最终场景和游标。

因此，如果调用者已经切换到同一场景，第二次调用不会重复触发 OBS 切换，也不会重复覆盖转场。这是典型的幂等优化，可降低上游重试造成的叠加切换成本。

### 目标不可用时的快速失败

`switchObsScene` 在切换前先调用 `checkSceneVisual`，扫描所需场景、浏览器源位置缩放、采集来源类型与层级等。只要发现一项不可用，就会立即抛出 `scene_target_unavailable`，而不是让切换在 OBS 侧静默部分生效。

```mermaid
sequenceDiagram
  participant Caller as "上层调用者"
  participant Reconcile as "switchObsScene"
  participant Obs as "OBS"
  participant Transition as "过渡监听"

  Caller->>Reconcile: switchObsScene(sceneId, baseUrl, options)
  Reconcile->>Reconcile: 校验信号与 valid()
  Reconcile->>Obs: GetSceneCollectionList
  Reconcile->>Obs: GetSceneList、GetInputList
  Reconcile->>Reconcile: checkSceneVisual()
  alt 场景不可用
    Reconcile-->>Caller: 抛出 scene_target_unavailable
  else 场景可用
    Reconcile->>Reconcile: 判断当前节目场景是否已是目标
    Reconcile->>Obs: GetSceneTransitionList
    Reconcile->>Obs: SetSceneSceneTransitionOverride
    Reconcile->>Obs: SetCurrentProgramScene
    opt 选择淡入淡出
      Reconcile->>Transition: 注册 onTransitionVideoEnded
      Transition-->>Reconcile: 通知过渡结束
    end
    Reconcile->>Obs: 校验当前节目场景
    Reconcile-->>Caller: onStarted / onCompleted
  end
```

**图表来源**
- [reconcile.ts:740-882](file://apps/companion/src/obs/reconcile.ts#L740-L882)

### 来源管理与退役边界

虽然本次分析的仓库中不存在名为 `source-retirement.ts` 的文件，但测试 `apps/companion/test/managed-source-retirement.test.ts` 表明来源退役能力位于受管来源路由中，并被运行时 `confirmStartup` 纳入后续清理。其核心要点包括：

- `prepare` 生成带 `ticket` 和 `sourceId` 的待提交项；
- 提交前可因会话改变而返回 `409 managed_source_selection_changed`；
- `rebind` 允许把 pending、未激活 active、已被 GSI 激活的 active 三种态重新绑定到新会话；
- `retire` 使用 `prepare`、`settle`、`confirm` 三阶段协议，防止旧来源与新来源同时存活；
- 退役完成后旧 `sourceId` 被分类为 `drop`，不能再被恢复或重新绑定；
- 活动来源切换时应报告 `activeSourceId`，使宿主能够携带该标识发起退役。

因此，受管来源的生命周期不是简单新建或删除，而是一个“准备 → 激活 → 切换 → 退役”的四段协议，退役可以跨越应用重启，并由 `confirmStartup` 在下一次启动后继续清理。

**本节来源**
- [reconcile.ts:740-882](file://apps/companion/src/obs/reconcile.ts#L740-L882)
- [managed-source-retirement.test.ts](file://apps/companion/test/managed-source-retirement.test.ts)
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)

## 音频通道与静音控制

`runtime.ts` 在创建 `ObsAdapter` 的同时创建 `GameAudioController`，并传入 `() => adapter.collectionState === 'managed'` 作为启用条件。也就是说，只有在受管场景集合稳定为 `managed` 之后，游戏音频策略才被加载，从而减少对外部 OBS 场景的不必要干预。

音频相关的主要职责分为三层：

| 层次 | 文件 | 职责 |
| --- | --- | --- |
| 设备与策略 | `audio-policy-controller.ts` | 决定是否接管麦克风、如何在暂停/切换时调整权限 |
| 路由与会话 | `audio-routing.ts` | 在受管场景下记录、恢复并退役音频路由 |
| 观察与协程 | `audio-coordinator.ts`、`audio-mixer*.ts`、`audio-device-settings.ts` | 串行化对音频设置的写操作，保持与观察者一致性 |

`audioControl.setMute()` 的典型行为是：

1. 在受管模式下，优先通过受管音频路由影响当前播放会话；
2. 对麦克风静音状态进行去抖和幂等比较；
3. 将写操作交给串行列，防止多个请求交错造成 OBS 中间态；
4. 如果当前不在 `managed` 集合，应避免破坏用户手动设置，或仅在明确允许的前提下操作。

若音频通道与场景切换不同步，常见原因是：

- 场景切换已执行，但受管音频来源未被纳入 `prepareManagedCollection` 保护；
- 录制或直播输出仍处于运行状态，`guardedPreparationWrites` 拦截了音频相关的受管写入；
- 订阅了 `InputVolumeMeters` 的重标识过程未完成；
- 上一个静音操作的响应缺失，导致后续判断基于过期的本地快照。

**本节来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)

## 诊断探测与健康指标

`d iagnostics.ts` 定义了共享的诊断事件契约。关键点是诊断数据本身与业务流程枚举解耦，并使用 `mizar-diagnostic-event/2` 作为 schema，同时提供严格的 `isDiagnosticEvent` 校验。这使诊断可以在 companion、host、document 等多个生产者之间传递，而不互相耦合。

诊断数据结构包括：

| 字段 | 用途 |
| --- | --- |
| `schema` | 固定为 `mizar-diagnostic-event/2` |
| `kind` | 诊断类别，例如 `obs` 相关阶段 |
| `phase` | 操作所处阶段 |
| `outcome` | 成功、失败或待处理 |
| `recordedAt` | 记录时间 |
| `monotonicMs` | 单调时间戳 |
| `evidence` | 原始错误证据 |
| `coverage` | 包含 `durability`、`occurrences`、未知键与排除键 |

在 OBS 集成中，诊断主要通过以下方式产生：

1. **连接失败**：`ObsAdapter` 使用 `connectFailures` 包装错误，避免短时间连续刷屏；
2. **恢复失败**：`recoveryFailures` 报告恢复流程的错误；
3. **置信度失败**：`confidenceFailures` 反映多次观察后仍无法稳定接受的画面；
4. **输出状态**：输出控制器向诊断管道发送 `obs_output`；
5. **场景集合变化**：`runtime.ts` 订阅 `CurrentSceneCollectionChanging` 和 `CurrentSceneCollectionChanged`，记录连接 epoch 与集合名称；
6. **节目场景变化**：订阅 `CurrentProgramSceneChanged`，记录节目级观察结果；
7. **配置校验**：`ObsAdapter.findings` 携带 `collection_missing`、`transition_missing`、`source_missing`、`order_drift`、`url_drift` 等可读发现。

健康指标可以从 `ObsStatus` 暴露：

| 字段 | 健康含义 |
| --- | --- |
| `connection` | 连接状态、密码缺失或密码错误 |
| `rpcState` | 底层 WebSocket 状态 |
| `collectionState` | 是否进入 `managed` |
| `currentScene` | 节目场景名称 |
| `streaming`、`recording` | 直播与录制开关 |
| `outputPending` | 输出命令是否仍在进行中 |
| `facts` | 底层连接事实，可用于追踪重连次数与地址 |
| `findings` | 资源级配置偏差 |

`obser ver-diagnostics.test.ts` 的存在说明系统对诊断输出具备单元测试保障，重点验证事件是否以结构化格式产出，以及异常情况也能进入诊断通道。

```mermaid
classDiagram
  class DiagnosticEvent {
    +string schema
    +string eventId
    +string producerKind
    +string kind
    +string phase
    +string outcome
    +string recordedAt
    +number monotonicMs
    +DiagnosticCoverage coverage
  }

  class DiagnosticCoverage {
    +string durability
    +string[] unknown
    +string[] excluded
    +number replayCount
    +number occurrences
  }

  class ObsStatus {
    +string connection
    +boolean configured
    +string rpcState
    +string collectionState
    +string currentScene
    +boolean streaming
    +boolean recording
    +array findings
  }

  class ObsAdapter {
    +ObsStatus getStatus()
    -RepeatedDiagnostic connectFailures
    -RepeatedDiagnostic recoveryFailures
    -RepeatedDiagnostic confidenceFailures
  }

  DiagnosticEvent --> DiagnosticCoverage : "包含"
  ObsAdapter --> DiagnosticEvent : "上报"
```

**图表来源**
- [diagnostics.ts:1-105](file://packages/protocol/src/diagnostics.ts#L1-L105)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)

**本节来源**
- [diagnostics.ts:1-105](file://packages/protocol/src/diagnostics.ts#L1-L105)
- [obser ver-diagnostics.test.ts](file://apps/companion/test/observer-diagnostics.test.ts)

## 典型问题排查流程

### OBS 黑屏

建议按以下顺序检查：

1. 从 `findings` 中寻找 `collection_inactive`、`collection_missing`、`source_kind_conflict` 或 `source_missing`。
2. 若集合正确但画面为空，检查 `checkSceneVisual` 中是否为游戏画面检查出 `capture_drift`，即采集模式不是 `window`、来源不是 `game_capture`、窗口目标无效或优先级不为 2。
3. 检查浏览器来源 URL 是否仍是 `url_drift` 报出的地址，分辨率是否为 1920×1080。
4. 检查 `transform_drift`，确认浏览器来源和游戏采集图层位置、缩放符合 `BROWSER_TRANSFORM` 或 `CAPTURE_TRANSFORM`。
5. 如果采集窗口不唯一，`cs2CaptureWindow` 会把来源标记为 `unresolved`，此时不应自动写入，以避免误改用户窗口。
6. 若采集窗口发生变化，应在停止所有视频输出后重新准备，否则 `assertNoVideoOutput` 会阻止修改。

### 音画不同步

排查顺序如下：

1. 确认 `collectionState` 是否为 `managed`。若在 `switching` 或 `external`，不要假定受管音频策略正在执行。
2. 检查是否仍有活跃视频输出；`ObsPreparationWriteBlocked` 会被包装成准备阶段受阻，常见于录制或直播未停止。
3. 核对 `OnTransitionVideoEnded` 是否确实回调；淡入淡出场景中，若过渡监听失效，会使用 `durationMs + 1000` 超时做兜底验证。
4. 检查音频录制轨道是否仍与受管麦克风保持一致；音频协调器会串行化设置，但如果上游重试覆盖了最后一次静音结果，需要重新比对真实设备电平。
5. 如果画面分辨率或帧率被外部改动，`checkObsConfiguration` 的 `video_settings` 会报告偏离 1920×1080 或 60fps。

### 场景残留

残留场景常出现在手动切回用户场景、录制输出中断或受管来源退役未完成时：

1. 检查 `collectionState` 是否为 `external`。若是，说明当前节目集合已离开 `Mizar 制播`。
2. 使用 `restoreVideo()` 与 `restoreProgram()` 让应用重新对齐视频设置与当前节目场景。
3. 调用 `repairObsConfiguration` 让系统在保留冲突受管来源的前提下补齐缺失场景与来源。
4. 若历史来源退役停留在 `prepared` 或 `sent` 阶段，应读取视频事务日志并调用 `restore`，或通过 `confirmStartup` 的清理流程完成退役。
5. 对受管来源，应携带 `expectedSourceId` 与 `activeSourceId`，使退役能准确定位旧来源，避免新来源替换成功后旧来源仍然残留。

### 认证失败与超时

| 现象 | 建议动作 |
| --- | --- |
| 状态显示 `invalid_password` | 检查 `config.ts` 中的密码，勿依赖已缓存连接；认证失败属于永久错误，不应反复重试 |
| 状态显示 `password_required` | 确保已配置密码，且密码在配置文件中可被读取 |
| `OBS request timeout` | 检查 OBS 是否正在处理耗时 RPC；场景切换已发出但响应缺失时，`switchObsScene` 会以 `GetCurrentProgramScene` 二次确认 |
| `OBS RPC is not ready` | 连接刚建立或刚切换集合，`ensureReady` 会轮询版本与场景列表直到稳定 |
| `video_output_active` | 必须先停止所有 video 输出，才能写入视频设置或恢复旧设置 |

**本节来源**
- [reconcile.ts:60-220](file://apps/companion/src/obs/reconcile.ts#L60-L220)
- [reconcile.ts:601-882](file://apps/companion/src/obs/reconcile.ts#L601-L882)
- [video-transaction.ts:1-320](file://apps/companion/src/obs/video-transaction.ts#L1-L320)
- [connection.ts:201-420](file://apps/companion/src/obs/connection.ts#L201-L420)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)

## 依赖关系分析

```mermaid
graph LR
  Config["obs/config.ts<br/>ObsConfigStore"]
  Connection["obs/connection.ts<br/>ObsConnection"]
  Runtime["obs/runtime.ts<br/>createObsRuntime"]
  Adapter["obs/adapter.ts<br/>ObsAdapter"]
  Reconcile["obs/reconcile.ts"]
  VideoTx["obs/video-transaction.ts<br/>ObsVideoTransaction"]
  AudioPolicy["obs/audio-policy-controller.ts"]
  Diagnostics["packages/protocol/src/diagnostics.ts"]

  Runtime --> Config
  Runtime --> Adapter
  Runtime --> AudioPolicy
  Adapter --> Connection
  Adapter --> Reconcile
  Adapter --> Diagnostics
  Reconcile --> VideoTx
  Reconcile --> Diagnostics
  Connection --> Config
```

**图表来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [adapter.ts:1-100](file://apps/companion/src/obs/adapter.ts#L1-L100)
- [reconcile.ts:1-60](file://apps/companion/src/obs/reconcile.ts#L1-L60)
- [video-transaction.ts:1-40](file://apps/companion/src/obs/video-transaction.ts#L1-L40)
- [connection.ts:1-30](file://apps/companion/src/obs/connection.ts#L1-L30)
- [diagnostics.ts:1-20](file://packages/protocol/src/diagnostics.ts#L1-L20)

依赖方向总体是从上到下：运行时装配适配器和策略，适配器封装连接与资源协调，协作层专注于场景与来源合同，视频事务专注画布写入安全性，诊断合约保持横向通用。

**本节来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [adapter.ts:1-100](file://apps/companion/src/obs/adapter.ts#L1-L100)

## 生产环境与退出清理要求

在生产环境中，Mizar 不应假设自己是 OBS 的唯一所有者。`runtime.ts` 在应用关闭前会清理观测订阅，但不再自动执行 `restoreVideo()` 或 `restoreProgram()` 这类全局恢复。这样做的原因在于：退出时未必确定哪个进程拥有受管场景集合，也不应盲目覆盖用户可能正在手工操作的节目场景。

因此，生产部署应遵循以下原则：

1. **收集运行期证据**：利用 `ObsStatus.findings`、`currentScene`、`collectionState`、`outputPending` 和诊断事件形成运行快照。
2. **正常退出路径**：在确认直播与录制输出已停止后，再退出应用进程。输出空闲钩子会自动触发恢复任务。
3. **强制退出路径**：应由运维脚本查询视频事务日志；若 `preflight` 或 `restore` 返回 `restore_pending`，再由管理员确认恢复后再终止进程。
4. **受管来源退役**：必须完成 `prepare` → `settle` → `confirm` 三阶段，避免残留来源导致新比赛启动时发现 `managed_source_selection_changed` 等 409 冲突。
5. **集合同步**：退出前应确保节目集合仍为 `Mizar 制播`。一旦切换到外部集合，`ObsAdapter` 的集合状态将变为 `external`，后续的自动恢复将不再被视为期望切换。
6. **重启恢复**：下次 `onReady` 会再次执行 `restoreVideo()` 与 `restoreProgram()`；由于恢复失败只记录 `production_recovery`，必须把该事件接入告警或仪表盘。

**本节来源**
- [runtime.ts:1-123](file://apps/companion/src/obs/runtime.ts#L1-L123)
- [video-transaction.ts:1-320](file://apps/companion/src/obs/video-transaction.ts#L1-L320)
- [adapter.ts:100-240](file://apps/companion/src/obs/adapter.ts#L100-L240)
- [managed-source-retirement.test.ts](file://apps/companion/test/managed-source-retirement.test.ts)

## 结论

Mizar 与 OBS 的集成采用了明确的分离：

- `obs/runtime.ts` 负责任务装配与应用钩子，不对具体切换细节做强耦合；
- `ObsConnection` 集中处理 WebSocket、超时、认证失败与指数退避；
- `ObsAdapter` 管理受管集合、资源冲突、录制输出与恢复任务；
- `reconcile.ts` 实现场景集合修复、来源可视化契约与幂等切换；
- `video-transaction.ts` 用带阶段日志的交易模型保护画布写入；
- 诊断体系以独立事件契约向上汇报运行事实。

从调用角度，一次完整的节目编排通常包括：

1. 通过配置创建 `ObsConfigStore`，并初始化 `ObsAdapter`；
2. 在 `onReady` 等待 `collectionState` 达到 `managed`；
3. 如需调整画布，先检查输出状态并调用视频事务 `prepare` 与 `restore`；
4. 切换节目场景时使用 `switchObsScene`，依靠幂等检查与游标验证保证同场景不重复切入；
5. 使用音频策略接口协调静音与受管麦克风；
6. 退出前停止直播、录制、退役旧来源，并在下次启动确认遗留配置已清理。

对于生产运维，最值得记住的三条规则是：永不盲目覆盖用户集合；始终用诊断事件替代纯文本日志；退出时把 OBS 原始场景集合与运行状态纳入可验证恢复流程。