# Program 节目生命周期

<cite>
**本文引用的文件 **
- [observation-commit.ts](file://apps/companion/src/runtime/observation-commit.ts)
- [program-runtime.ts](file://apps/companion/src/runtime/program-runtime.ts)
- [observation-driver.ts](file://apps/companion/src/runtime/observation-driver.ts)
- [reducer.ts](file://packages/core/src/runtime/reducer.ts)
- [transitions.ts](file://packages/core/src/runtime/transitions.ts)
- [types.ts](file://packages/core/src/runtime/types.ts)
- [projection-coordinator.ts](file://apps/companion/src/projections/projection-coordinator.ts)
- [operator-projection.ts](file://apps/companion/src/projections/operator-projection.ts)
- [program-cue-coordinator.ts](file://apps/companion/src/projections/program-cue-coordinator.ts)
- [context-input.ts](file://apps/companion/src/projections/context-input.ts)
- [observer-assist.ts](file://packages/core/src/projection/observer-assist.ts)
- [public-projection.ts](file://packages/radar/src/public-projection.ts)
- [frame.ts](file://packages/radar/src/frame.ts)
- [checkpoint-store.ts](file://apps/companion/src/series-progress/checkpoint-store.ts)
- [index.ts](file://packages/core/src/series-progress/index.ts)
- [production.ts](file://apps/companion/src/program-scenes/production.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

Program 节目生命周期负责把游戏服务器通过 GSI 推送的观察事件，转化为稳定的运行时状态、可审计的过渡记录，以及面向导播界面、雷达、操作员和观战辅助的多个投影。该路径需要同时满足三个要求：一是按严格单调顺序合并输入；二是保证断连、重连或换图后状态仍可恢复；三是控制高吞吐下的计算与输出频率。

完整调用链条从外部观测入口开始：GSI 适配器或回放驱动把 `TelemetryObservation` 交给 `createObservationCommit`，再进入 `ProgramRuntime.acceptObservation`；后者最终调用核心 `reduceRuntime`，由 `reducer.ts` 生成新的 `RuntimeState`、`transition` 以及接受或忽略结果；随后 ProjectionCoordinator 以 snapshot 为输入，分别产出节目投影、RadarFrame、OperatorProjection 和 ObserverAssistProjection；ProgramCueCoordinator 则在另一条观察事件通道上维护 Cue 基线并发布适用的游戏事件。会话模式边界由 Production 控制器维护；系列进度检查点由 JsonSeriesProgressCheckpointStore 在写入时串行提交。

## 项目结构

端到端链路分布在四个层次中：

| 层次 | 职责 | 代表性实现 |
|---|---|---|
| 观测接入层 | 过滤陈旧数据、推进来源代次、执行操作员命令并发布提交结果 | `observation-commit.ts`、`observation-driver.ts` |
| 运行时核心 | 将输入归一化、更新 RuntimeState、生成 transition 和 disposition | `program-runtime.ts`、`reducer.ts`、`transitions.ts`、`types.ts` |
| 投影分发层 | 读取 snapshot，生成稳定投影并节流输出 | `projection-coordinator.ts`、`operator-projection.ts` |
| Cue 与检查点层 | 维护程序 Cue 流和系列进度持久化 | `program-cue-coordinator.ts`、`checkpoint-store.ts` |

```mermaid
graph TB
    GSI["GSI 或回放观测源"] --> Commit["观测提交入口<br/>observation-commit.ts"]
    Commit --> Runtime["节目运行时<br/>program-runtime.ts"]
    Runtime --> Reduce["运行时归约器<br/>reducer.ts"]
    Reduce --> Transitions["过渡生成器<br/>transitions.ts"]
    Reduce --> Snapshot["快照"]
    Snapshot --> Coordinator["投影协调器<br/>projection-coordinator.ts"]
    Coordinator --> Program["节目投影"]
    Coordinator --> Radar["雷达帧<br/>public-projection.ts"]
    Coordinator --> Operator["操作员投影<br/>operator-projection.ts"]
    Coordinator --> Assist["观战辅助投影<br/>observer-assist.ts"]
    Runtime --> CueCoordinator["Cue 协调器<br/>program-cue-coordinator.ts"]
    Runtime --> Checkpoint["系列进度检查点<br/>checkpoint-store.ts"]
    Production["制作会话控制器<br/>production.ts"] --> Coordinator
    Production --> Runtime
```

**图示来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-200](file://packages/core/src/runtime/reducer.ts#L1-L200)
- [transitions.ts:180-217](file://packages/core/src/runtime/transitions.ts#L180-L217)
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [production.ts:1-200](file://apps/companion/src/program-scenes/production.ts#L1-L200)

**本节来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)

## 核心组件

### 观测提交函数

`createObservationCommit` 是单例式入口封装，它在同一序列中同步处理直播与回放输入。关键行为如下：

1. 读取当前 `ProgramRuntime` 的状态及上一个已接受时间戳。
2. 若新观测距离上次接受的单调时间超过 `continuityPolicy.staleAfterMs`，先推进节目来源代次并发布一次变更；这用于标记旧来源已失效。
3. 调用 `acceptObservation` 完成真正的状态归约。
4. 如果是被忽略的结果，则通过 `onIgnored` 暴露给诊断层。
5. 当附带示例地图绑定参数时，执行操作员命令并把其快照回填到返回结果中。
6. 最终把结果发送给订阅者，并返回是否真正被接受。

该设计使陈旧数据不会静默进入业务状态，同时保持“一次输入 → 一次发布”的一致性。

**本节来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)

### 节目运行时

`ProgramRuntime` 持有唯一的可变 `RuntimeState`，并提供以下对外能力：

| 方法 | 作用 |
|---|---|
| `getCurrentState` | 供提交前判断来源代数、上一次接受时间 |
| `getSnapshot` | 提供给诊断、调试、外部消费者查看不可变快照 |
| `advanceProgramSourceGeneration` | 显式切换来源代数，清空统计目标时钟 |
| `acceptObservation` | 统一接受 GSI、试播或回放中的观察事件 |
| `executeOperatorCommand` | 执行系列级操作员命令并重新提交进度 |

构造时会创建初始状态，并在绑定时机更新身份解析、队形证据与系列进度。`resetSession` 会生成新 `liveSessionId`，递增 `runtimeSeq`，保留上一代数以便后续对齐，但不再保留旧观测数据。

**本节来源 **
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)

### 运行时归约器

核心归约逻辑位于 `reducer.ts`。输入类型包括程序回合事件、程序遥测、来源代数推进和地图执行重置。对遥测的主要流程是：

1. 通过连续性分类决定接受、间隔同步还是陈旧恢复。
2. 判断是否需要增加 map epoch，例如发现真实地图名称变化、同地图重启、或非竞技热身边界。
3. 构造新的 `RuntimeState`，递增 `runtimeSeq`、更新 `lastAccepted` 光标、写入 player stats 与目标时钟。
4. 如果 map epoch 发生变化，产出 `map_execution_changed`；否则按阶段生成 `round_started`、`round_ended`、`map_ended`。
5. 返回状态、transition 数组与 disposition。

`buildTelemetryTransitions` 只在满足以下条件时才产生过渡：序列连续、未处于陈旧恢复、已有稳定 map 执行上下文，并且确实发生了比赛阶段跨越。否则返回空数组，避免在无确定性边界的每一帧都产生冗余信息。

**本节来源 **
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [transitions.ts:180-217](file://packages/core/src/runtime/transitions.ts#L180-L217)

### 运行时刻面

`RuntimeState` 包含生产者实例标识、实时会话绑定、单调序列号、节目来源状态、地图 epoch、玩家统计累计器、目标时钟、最近遥测观测等字段。`RuntimeInput` 是一个联合类型，所有输入都必须通过单一 `reduceRuntime` 分支处理，从而避免分散的副作用。`RuntimeTransition` 仅表示可被回放、日志和 UI 消费的阶段变更记录，不承载完整状态。

| 类别 | 说明 |
|---|---|
| `accepted` | 基准、连续、间隔同步、陈旧恢复、来源代次推进、地图重置、程序回合事件等 |
| `ignored` | 重复、乱序、非单调时间、陈旧代数、代数越界、地图未建立、不受信事件等 |

**本节来源 **
- [types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)

### 投影协调器

`ProjectionCoordinator` 在每次运行时变更后读取一次 snapshot，然后构建四种投影：

1. **ProgramProjection**：玩家状态、队伍、比分、时钟、覆盖情况和可选中立游戏画面。
2. **RadarFrame**：由雷达包中的帧模型和公开投影组合而成，仅保留渲染所需的安全子集。
3. **OperatorProjection**：面向操作员的运行时健康度、历史 transition、序列、队形、身份与来源健康信息。
4. **ObserverAssistProjection**：观战延迟窗口、提示清单、配置和健康指标。

它还提供 `refresh` 防重入锁、`subscribePresentation` 立即回调 + 异步订阅者、按通道发布的 LocalChannelPublisher 集合，以及针对 operator 的一秒心跳节流。

**本节来源 **
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)

### 雷达投影

`RadarFrame` 描述玩家、手雷、炸弹和覆盖性信息，而 `projectPublicRadarFrame` 负责将其转为前端可消费的只读形式。当遥测新鲜度不是 `fresh` 或身份校验不一致时直接返回 null，避免显示过期位置。活跃楼层默认依据观看视角玩家判定，回退到活体玩家数量比较；无法确定楼层时使用 unknown。

**本节来源 **
- [frame.ts:1-59](file://packages/radar/src/frame.ts#L1-L59)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)

### 观战辅助投影

`ObserverHintTimeline` 缓冲玩家死亡事件，并按设置的延迟时间窗口生成提示。它有明确的容量上限、过期驱逐统计、上下文重置追踪以及最新来源健康摘要。`project()` 每次刷新都会剔除已过期事件，并同步保存本次使用的程序光标、地图 epoch、来源代次和接收序列。这样，即使外部暂停或断开，Cue 队列仍能与最后一次成功发布的来源保持一致。

**本节来源 **
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)

### Cue 协调器

`ProgramCueCoordinator` 从 CSTV program 频道订阅原生游戏事件，并与节目运行时解耦：它不修改 RuntimeState，只根据 snapshot 中的 producerInstanceId、liveSessionId、mapEpoch 和来源 generation 建立 lane cursor。发布 Cues 前会检查 freshness 是否为 fresh、mapName 是否与 runtime 一致、cursor 是否属于本代和本序列；对重复或乱序观测直接丢弃并报告诊断。

**本节来源 **
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)

### 外部人工输入合并

`ContextInput` 把匹配上下文、绑定状态、来源权威、失败代码和新鲜度转换为投影上下文。`projectionContextFromBinding` 支持三种权威来源：本地服务端、_fixture_ 夹具、以及 RivalHub。OperatorProjection 会将这个上下文连同运行时健康状况一起暴露，让操作员能够手动纠正、确认或补充击杀、阵容、地图选择等信息，而这些外部事实会被回溯到系列进度和身份解析层。

**本节来源 **
- [context-input.ts:1-55](file://apps/companion/src/projections/context-input.ts#L1-L55)
- [operator-projection.ts:1-200](file://apps/companion/src/projections/operator-projection.ts#L1-L200)

### 系列进度检查点

`JsonSeriesProgressCheckpointStore` 使用 SHA256 按 matchId、format、双方条目 ID 和 map plan 指纹派生历史记录文件名，当前选择与历史选择分开落盘。写入遵循固定顺序：先把可能更换的历史事实写入历史文件，再写入主 checkpoint，最后删除已完成的历史缓存条目。所有写操作经过 `SerialCommitQueue`，以避免并发磁盘竞争。`flush` 会在写入失败时继续重试待处理项，并通过 `onDiagnostic` 上报无效、读取失败、写入失败三类情况。

**本节来源 **
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [index.ts:1-41](file://packages/core/src/series-progress/index.ts#L1-L41)

## 架构总览

```mermaid
sequenceDiagram
    participant Driver as "观测驱动"
    participant Commit as "观测提交"
    participant Runtime as "节目运行时"
    participant Reducer as "运行时归约器"
    participant Coord as "投影协调器"
    participant Radar as "雷达投影"
    participant Operator as "操作员投影"
    participant Assist as "观战辅助"
    participant Cue as "Cue 协调器"

    Driver->>Commit: "提交观测"
    Commit->>Runtime: "接受观测或推进来源代数"
    Runtime->>Reducer: "reduceRuntime(状态, 输入)"
    Reducer-->>Runtime: "新状态、transition、disposition"
    Runtime-->>Commit: "提交结果"
    Commit->>Coord: "通知 afterRuntimeMutation"
    Coord->>Coord: "读取 snapshot"
    Coord->>Reducer: "按需生成 program / radar / operator / assist"
    Coord-->>Driver: "投影产物"
    Driver->>Cue: "广播节目 Cue 基线或事件"
```

**图示来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)

## 详细组件分析

### 端到端数据流：从 GSI 到投影

```mermaid
flowchart TD
    Start["收到 TelemetryObservation"] --> Validate["判断是否超过陈旧阈值"]
    Validate --> Stale{"是否陈旧?"}
    Stale -->|"是"| Advance["推进节目来源代数并发布"]
    Stale -->|"否"| Accept["ProgramRuntime.acceptObservation"]
    Advance --> Accept
    Accept --> Reduce["reducer.reduceRuntime"]
    Reduce --> MapCheck{"地图执行是否变化?"}
    MapCheck -->|"是"| MapTransition["生成 map_execution_changed"]
    MapCheck -->|"否"| PhaseCheck{"比赛阶段是否跨越?"}
    PhaseCheck -->|"是"| StageTransitions["生成 round_started / round_ended / map_ended"]
    PhaseCheck -->|"否"| NoTransition["无过渡"]
    MapTransition --> Result["接受或忽略结果"]
    StageTransitions --> Result
    NoTransition --> Result
    Result --> Project["ProjectionCoordinator.refresh"]
    Project --> Publish["发布 program / radar / operator / assist"]
```

**图示来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [transitions.ts:180-217](file://packages/core/src/runtime/transitions.ts#L180-L217)
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)

#### 真实源码调用路径

1. 外部观察者调用 `observationCommit.commit({ player })`，实际传入的是完整 `TelemetryObservation`。
2. `observation-commit.ts` 判断单调时间戳，必要时推进来源代数并发布。
3. 进入 `ProgramRuntime.acceptObservation`，最终调用 `reduceRuntime(snapshot.current, input, continuityPolicy)`。
4. `reducer.ts` 生成新 `state`、`transitions` 和 `disposition`。
5. `afterRuntimeMutation(result)` 被调用，`ProjectionCoordinator` 基于 `result.snapshot` 重建投影并发布。
6. Cue 通道由 `ProgramCueCoordinator` 独立处理，不在 runtime mutation 路径上产生副作用。

**本节来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)

### 会话模式边界

Production 控制器内部使用 `preparation`、`live`、`hidden` 三个模式维护展示与资源生命周期。关键边界包括：

| 模式 | 含义 | 典型动作 |
|---|---|---|
| `preparation` | 录制准备或未正式播出 | 加载场景、预热资源、确认 OBS 安全状态 |
| `live` | 正式播出 | 禁止退出未完成事务，允许切镜头、Cue、统计数据 |
| `hidden` | 暂停播出或隐藏 | 保留运行时，释放部分资源并等待恢复 |

关闭路径要求：正在活动 Demo 试播且尚未本地恢复时，不能直接停止服务；需要先结束试玩并恢复游戏配置。如果退出流程中 OBS 播出状态发生变化，任务会被视为未确认，并记录 `unconfirmed`，防止错误状态被持久化。

**本节来源 **
- [production.ts:1-200](file://apps/companion/src/program-scenes/production.ts#L1-L200)

### 系列进度检查点读写时机

系列进度通常伴随以下时机进行持久化：

| 时机 | 操作 |
|---|---|
| 读取启动期 | 优先返回指定身份的历史 checkpoint，否则回退到当前选择 |
| 应用操作员命令 | 先暂存 pending，再串行提交历史和当前 checkpoint |
| 换地图或切换匹配身份 | 通过哈希派生不同历史路径，避免冲突 |
| 退出或收尾 | flush 所有待提交条目；失败时抛出原始写入错误 |
| 文件损坏 | 记录 `checkpoint_invalid` 并跳过异常条目 |

历史文件在主 checkpoint 选择变更时被迁移，确保“历史事实先于当前选择”的原子性语义。

**本节来源 **
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [index.ts:1-41](file://packages/core/src/series-progress/index.ts#L1-L41)

### 高吞吐路径下的去重与节流

| 层级 | 策略 | 位置与作用 |
|---|---|---|
| 观测提交 | 按单调时间检测陈旧并推进来源代数 | 避免旧数据长期滞留业务状态 |
| 运行时代数 | 拒绝非法代数差，递增后清空统计和目标时钟 | 防止跨代数据混合 |
| 运行时刻序 | 拒绝重复、乱序和非单调时间 | 保证因果一致性 |
| 过渡生成 | 仅在线程连续且已建立 map 执行时产出 stage transition | 降低每帧冗余 |
| 投影刷新 | `refreshing` 防重入 + `setInterval` 200ms 的 assist 刷新 | 避免递归投影 |
| 操作员输出 | 1000ms 心跳节流 | 减少高频网络压力 |
| Cue 流 | 按 generation 与 sequence 去重和排序检测 | 防止重复或乱序事件污染 Cue 列表 |
| 检查点写入 | `SerialCommitQueue` 串行提交 | 避免并发 IO 竞态 |

```mermaid
stateDiagram-v2
    [*] --> 空闲
    空闲 --> 进行中 : "收到 accepted 观测"
    进行中 --> 陈旧 : "超出 staleAfterMs"
    陈旧 --> 新来源 : "推进节目来源代数"
    新来源 --> 进行中 : "继续接受观测"
    进行中 --> 停滞 : "忽略重复/乱序/非单调"
    停滞 --> 进行中 : "接收到下一个有效序列"
    进行中 --> 结束 : "finishProduction 或 shutdown"
```

[该图为概念性状态示意，不对应单一源码文件，故不附加图示来源]

**本节来源 **
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)

## 依赖关系分析

```mermaid
graph LR
    OC["observation-commit.ts"] --> PR["program-runtime.ts"]
    PR --> RT["reducer.ts"]
    RT --> TR["transitions.ts"]
    RT --> TY["types.ts"]
    PR --> PC["projection-coordinator.ts"]
    PC --> OP["operator-projection.ts"]
    PC --> RC["public-projection.ts"]
    PC --> OA["observer-assist.ts"]
    PC --> CI["context-input.ts"]
    PR --> CS["checkpoint-store.ts"]
    PR --> CU["program-cue-coordinator.ts"]
```

**图示来源 **
- [observation-commit.ts:1-52](file://apps/companion/src/runtime/observation-commit.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [transitions.ts:180-217](file://packages/core/src/runtime/transitions.ts#L180-L217)
- [types.ts:1-186](file://packages/core/src/runtime/types.ts#L1-L186)
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)
- [operator-projection.ts:1-200](file://apps/companion/src/projections/operator-projection.ts#L1-L200)
- [public-projection.ts:1-75](file://packages/radar/src/public-projection.ts#L1-L75)
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)
- [context-input.ts:1-55](file://apps/companion/src/projections/context-input.ts#L1-L55)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [program-cue-coordinator.ts:1-270](file://apps/companion/src/projections/program-cue-coordinator.ts#L1-L270)

依赖特点：

- `program-runtime.ts` 是唯一拥有可变 `RuntimeState` 的中心组件。
- `reducer.ts` 不引用 Companion 层，保持核心纯函数特性。
- `projection-coordinator.ts` 聚合多种外部协议和资产解析，但仍以 snapshot 作为唯一数据来源。
- Cue 协调器反向引用运行时快照和来源健康状态，但不改变核心状态，形成单向依赖。
- 检查点存储使用持久化合集，避免与运行时主循环形成回调依赖。

**本节来源 **
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [projection-coordinator.ts:200-450](file://apps/companion/src/projections/projection-coordinator.ts#L200-L450)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)

## 性能考虑

- 使用单调时间戳进行陈旧判定，而不是 UTC 时间，避免因系统时间跳转导致误判。
- `refreshing` 标志避免在一次高频率更新期间多次重建投影。
- Operator 输出采用 1000ms 节流，避免导出面板和网络总线被每帧淹没。
- Cue 的 baseline 仅在 producerInstanceId、liveSessionId、mapEpoch 或来源代数变化时才强制刷新，相同 lane cursor 下直接复用。
- `ObserverHintTimeline` 最多保留 4096 条击杀缓冲，超限后弹出最早项并统计驱逐原因。
- 检查点写入全部走 `SerialCommitQueue`，保证并发场景下也不会交叉覆盖主 checkpoint。

## 故障排查指南

| 现象 | 可能原因 | 诊断手段 |
|---|---|---|
| GSI 断连导致状态停滞 | 陈旧阈值到达后未收到新序列；或 CSTV 来源未回到 live | 查看 `lastAccepted.receivedMonotonicMs`、来源 health 的 reconnecting/failed 状态；确认已触发来源代数推进 |
| Transition 丢失 | 非连续序列、陈旧恢复、map epoch 未建立、或没有发生真实阶段跨越 | 检查 recent transitions 长度与 `contiguous`/`gap-resync`/`stale-recovery` reason；确认 `buildTelemetryTransitions` 条件 |
| Snapshot 版本不一致 | 多线程或递归刷新导致读取中间状态 | 通过 `getSnapshot` 只读快照；确认 projection `refreshing` 锁生效 |
| 重复或乱序 Cue | 上层重放、网络重发或订阅者未按 sequence 排序 | 查询 `program-cue-source-duplicate`、`program-cue-source-out-of-order` 诊断 |
| 检查点损坏 | JSON 解析失败或 schema 不兼容 | 检查 `checkpoint_invalid`、`checkpoint_read_failed`、`checkpoint_write_failed` 回调 |
| 试播结束但未恢复 | 桌面端 Demo 仍处 active 状态 | 通过 `/operator/runtime/stop` 前的本地检查返回 409，要求先结束 Demo 并恢复游戏配置 |
| 身份不匹配 | 观看玩家标识与队伍映射不一致 | 查看 operator identity state、sideMapping 以及 `identityState === 'mismatch'` 时对 radar 的短路保护 |

常用定位入口：

- `ProgramRuntime.getSnapshot().recentTransitions` 查看最近 32 条 transition。
- `ProgramRuntime.getSnapshot().lastDisposition.reason` 判断接受或忽略原因。
- `ObserverHintTimeline.getDiagnostics()` 查看缓冲区大小、超时原因和源健康状态。
- `JsonSeriesProgressCheckpointStore.onDiagnostic` 捕获写入失败和读取失败。
- `/health` 汇总 recorder、cstv、产品实例信息与退化标志。

**本节来源 **
- [observation-driver.ts:1-52](file://apps/companion/src/runtime/observation-driver.ts#L1-L52)
- [program-runtime.ts:1-200](file://apps/companion/src/runtime/program-runtime.ts#L1-L200)
- [reducer.ts:1-290](file://packages/core/src/runtime/reducer.ts#L1-L290)
- [product-runtime.ts:1-142](file://apps/companion/src/runtime/product-runtime.ts#L1-L142)
- [checkpoint-store.ts:1-126](file://apps/companion/src/series-progress/checkpoint-store.ts#L1-L126)
- [observer-assist.ts:1-200](file://packages/core/src/projection/observer-assist.ts#L1-L200)

## 结论

Program 节目生命周期把不可靠的外部观察事件，转换成单调、可审计、可回放的状态机。`observation-commit.ts` 负责第一道去陈旧和来源对齐；`reducer.ts` 负责生成确定性的状态和阶段 transition；`ProjectionCoordinator` 负责把快照稳定分发给各投影；`ProgramCueCoordinator` 提供独立的游戏事件 Cue 流；`JsonSeriesProgressCheckpointStore` 在关键节点保证系列进度落盘的顺序与可靠性。理解这些模块的输入契约、接受规则和节流策略，就能在处理 GSI 断连、transition 缺失、snapshot 错乱和检查点异常时快速定位问题根因。