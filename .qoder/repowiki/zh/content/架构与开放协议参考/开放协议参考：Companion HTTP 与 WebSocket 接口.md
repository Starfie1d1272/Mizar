# 开放协议参考：Companion HTTP 与 WebSocket 接口

<cite>
**本文引用的文件**
- [apps/companion/src/app.ts](file://apps/companion/src/app.ts)
- [apps/companion/src/output/projector.ts](file://apps/companion/src/output/projector.ts)
- [apps/comannie/src/output/routes.ts](file://apps/companion/src/output/routes.ts)
- [apps/companion/src/output/service.ts](file://apps/companion/src/output/service.ts)
- [apps/companion/src/output/reliable-outbox.ts](file://apps/companion/src/output/reliable-outbox.ts)
- [packages/protocol/src/version.ts](file://packages/protocol/src/version.ts)
- [packages/protocol/src/shared.ts](file://packages/protocol/src/shared.ts)
- [packages/protocol/src/output.ts](file://packages/protocol/src/output.ts)
- [packages/protocol/src/local-pages.ts](file://packages/protocol/src/local-pages.ts)
- [packages/protocol/src/radar.ts](file://packages/protocol/src/radar.ts)
- [packages/protocol/src/program.ts](file://packages/protocol/src/program.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细接口分析](#详细接口分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与容量约束](#性能与容量约束)
8. [错误处理与故障诊断](#错误处理与故障诊断)
9. [最小对接示例](#最小对接示例)
10. [结论](#结论)

## 简介

本参考文档面向三类对接方：

- 内部工具：需要从 Mizar Companion 中读取节目快照、可靠事件或调试信息。
- 网站输出端：负责消费本地节目快照，并渲染直播界面、计分板、雷达图等对外可见内容。
- 外部制作平台：需要可靠地接收比赛开始、小节开始等关键事件，用于回放、统计或第三方节目系统同步。

Companion 的开放协议以 HTTP 短轮询和内部通道两种形式暴露数据。对外部最常用的是 `/local/v1/live-snapshot`；对内通过 Protocol Schema 版本体系管理 `ProgramSnapshot`、`RadarFrame`、`SeriesProgressCheckpoint` 等对象契约。可靠事件通道基于幂等键、出站队列和退避重试，避免下游丢包导致状态分叉。

## 项目结构

Companion 服务在启动时构造 Fastify 应用，依次注册运行期运行时、投影协调器、输出服务、静态站点路由以及输出接口。输出服务负责把节目运行时状态投影为 `LiveSnapshotV1`，并把关键比赛事件放入可靠出站队列。

```mermaid
graph TB
    Start["进程启动"] --> Server["HTTP 服务实例"]
    Server --> OutputRoutes["输出路由<br/>/local/v1/live-snapshot"]
    OutputRoutes --> OutputService["输出服务<br/>OutputService"]
    OutputService --> Projector["投影器<br/>projectLiveSnapshotV1"]
    Projector --> ProgramRuntime["节目运行时"]
    Projector --> RadarProjection["雷达投影"]
    OutputService --> Outbox["可靠出站队列"]
    Outbox --> Sink["可靠发送目标"]
    Server --> LocalWeb["本地网页宿主"]
    LocalWeb --> LocalPages["本地页面路径"]
```

**图表来源**
- [apps/companion/src/app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)
- [apps/companion/src/output/routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)
- [apps/companion/src/output/service.ts:1-120](file://apps/companion/src/output/service.ts#L1-L120)
- [apps/companion/src/output/projector.ts:1-90](file://apps/companion/src/output/projector.ts#L1-L90)
- [packages/protocol/src/local-pages.ts:1-29](file://packages/protocol/src/local-pages.ts#L1-L29)

### 入口与配置来源

| 配置项 | 作用 | 是否必须 | 说明 |
|---|---|---:|---|
| `HOST` | HTTP 监听主机 | 否 | 默认为回环地址 |
| `PORT` | HTTP 监听端口 | 否 | 默认为 `3000` |
| `GSI_TOKEN` | GSI 采集身份令牌 | 是 | 未设置则进程无法启动 |
| `WEB_ROOT` | 本地网页根目录 | 否 | 省略后不提供静态站点 |
| `LOCAL_WEB_LAN_MODE` | 允许局域网访问 | 否 | 启用后放宽源站策略 |
| `LOCAL_WEB_ALLOWED_ORIGINS` | 本地网页允许的源站列表 | 否 | 白名单格式由本地访问策略解析 |
| `MIZAR_BUNDLE_ROOT` | 资源打包根目录 | 可选 | 提供正式资源清单、音乐包等资源 |
| `MIZAR_STATE_ROOT` | 持久化状态根目录 | 可选 | 供更新管理器使用 |
| `MIZAR_APP_VERSION` | 应用版本号 | 可选 | 产品运行模式必需 |
| `MIZAR_ARTIFACT_SHA256` | 制品摘要 | 可选 | 产品运行模式必需 |
| `MIZAR_RUNTIME_TOKEN` | 运行时控制令牌 | 可选 | 产品运行模式必需 |

**本节来源**
- [apps/companion/src/server.ts:36-130](file://apps/companion/src/server.ts#L36-L130)
- [apps/companion/src/server.ts:201-300](file://apps/companion/src/server.ts#L201-L300)

## 核心组件

### 程序运行时与投影层

程序运行时提供节目时序、比分、玩家、炸弹、时钟和光标等原始能力。投影层把这些数据组装为对外的节目快照，并通过校验函数决定是否处于“正式游戏小节”的有效区间内。

```mermaid
classDiagram
    class ProgramRuntime {
        +cursor
        +teams
        +players
        +map
        +series
        +round
        +clock
        +status
    }

    class ProjectionBundle {
        +program
        +radar
        +operator
        +identity
        +telemetryEligibleForMatch
    }

    class OutputService {
        +start()
        +setCurrent(bundle, binding)
        +afterRuntimeMutation(result, bundle, binding)
        +current(withRadar)
        +isReliableAvailable()
        +getReliableRecords()
    }

    class LiveSnapshotBuilder {
        +projectLiveSnapshotV1(input) LiveSnapshotV1|null
        +liveSnapshotBlockedReason(bundle, binding) BlockedReason|null
    }

    ProgramRuntime <.. ProjectionBundle : "作为程序快照"
    ProjectionBundle --> LiveSnapshotBuilder : "输入"
    OutputService --> LiveSnapshotBuilder : "生成节目快照"
```

**图表来源**
- [apps/companion/src/output/service.ts:1-120](file://apps/companion/src/output/service.ts#L1-L120)
- [apps/companion/src/output/projector.ts:1-150](file://apps/companion/src/output/projector.ts#L1-L150)

`LiveSnapshotBlockedReason` 明确列出阻止输出的原因，包括绑定缺失、绑定过期、赛事上下文缺失、匹配 ID 不匹配、遥测不可用或过期、身份不一致、非正式小节、身份未确认以及上下文陈旧。只有这些条件全部通过时，输出才被视为可发布。

**本节来源**
- [apps/companion/src/output/projector.ts:1-150](file://apps/companion/src/output/projector.ts#L1-L150)

## 架构总览

以下顺序图展示从 GSI 到节目画面的端到端数据流。GSI 数据进入运行时，运行时被投影为节目快照；网站端通过 `/local/v1/live-snapshot` 拉取最终镜头语言数据，并可选择附带公共雷达视图。

```mermaid
sequenceDiagram
    participant Game as "游戏客户端"
    participant Gsi as "GSI 入站"
    participant Runtime as "节目运行时"
    participant Coordinator as "投影协调器"
    participant Output as "输出服务"
    participant Client as "网站或外部工具"

    Game->>Gsi: "发送遥测帧"
    Gsi->>Runtime: "转换并写入状态"
    Runtime->>Coordinator: "运行时变更回调"
    Coordinator->>Output: "提供节目与雷达投影"
    Output->>Output: "校验正式小节资格"
    Client->>Output: "GET /local/v1/live-snapshot"
    Output-->>Client: "LiveSnapshotV1 或 503"
    Note over Output: "若未满足发布条件则返回不可用错误"
```

**图表来源**
- [apps/companion/src/app.ts:1-200](file://apps/companion/src/app.ts#L1-L200)
- [apps/companion/src/output/projector.ts:80-160](file://apps/companion/src/output/projector.ts#L80-L160)
- [apps/companion/src/output/routes.ts:8-25](file://apps/companion/src/output/routes.ts#L8-L25)
- [packages/protocol/src/output.ts:150-230](file://packages/protocol/src/output.ts#L150-L230)

## 详细接口分析

### 本地节目快照 HTTP 接口

该接口用于获取已过滤、已通过合法性判断的节目快照。它是最适合网站输出端使用的公开数据面。

| 属性 | 值 |
|---|---|
| 请求方法 | `GET` |
| URL | `/local/v1/live-snapshot` |
| 查询参数 | `radar=1` 时包含公共雷达字段 |
| 认证 | 默认无需认证 |
| 响应头 | `cache-control: no-store` |
| 成功响应码 | `200` |
| 无数据响应码 | `503` |

#### 成功响应结构

成功时服务端直接返回 `LiveSnapshotV1` 结构，而不是包装信封。因此消费者可以直接按 schema 校验整个响应体。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `schemaVersion` | 字符串字面量 | 是 | 固定为 `mizar.live-snapshot.v1` |
| `cursor` | 对象 | 是 | 表示数据来源、会话、序列、地图周期等游标 |
| `producedAt` | ISO UTC 时间戳 | 是 | 快照产出时间 |
| `matchId` | 字符串 | 是 | 当前匹配 ID |
| `competitionId` | 字符串 | 是 | 赛事实体 ID |
| `format` | `bo1` \| `bo3` \| `bo5` | 是 | 赛制 |
| `series.scoreA` | 整数或空 | 是 | A 队系列赛得分 |
| `series.scoreB` | 整数或空 | 是 | B 队系列赛得分 |
| `series.currentMapOrder` | 整数或空 | 是 | 当前地图序号 |
| `roundHistory` | 回合历史或空 | 是 | 当前小节内的回合结果 |
| `map.mapId` | 字符串或空 | 是 | 当前地图 ID |
| `map.name` | 字符串或空 | 是 | 当前地图名称 |
| `map.phase` | 字符串或空 | 是 | 当前地图阶段 |
| `map.roundNumber` | 整数或空 | 是 | 当前回合编号 |
| `map.scoreCT` | 整数或空 | 是 | CT 队得分 |
| `map.scoreT` | 整数或空 | 是 | T 队得分 |
| `roundPhase` | 字符串或空 | 是 | 回合级阶段 |
| `clock.phase` | 字符串或空 | 是 | 时钟阶段 |
| `clock.remainingSeconds` | 数字或空 | 是 | 倒计时剩余秒数 |
| `teams.ct.entryId` | 字符串或空 | 是 | CT 战队入口 ID |
| `teams.ct.name` | 字符串 | 是 | CT 战队名称 |
| `teams.t.entryId` | 字符串或空 | 是 | T 战队入口 ID |
| `teams.t.name` | 字符串 | 是 | T 战队名称 |
| `players` | 数组 | 是 | 玩家列表，最多 64 人 |
| `observedPlayerSourceId` | 字符串或空 | 是 | 当前观察者玩家标识 |
| `bomb` | 对象或空 | 是 | 炸弹状态、携带者与起爆/拆弹动作 |
| `radar` | 对象或空 | 是 | 仅在请求参数为 `1` 时可能有效 |
| `capability` | 对象 | 是 | 能力与一致性信号 |

#### 失败响应结构

当没有可用快照时，服务端返回 `503`，响应体为：

| 字段 | 类型 | 说明 |
|---|---|---|
| `error` | 字符串 | `live_snapshot_unavailable` |

`LiveSnapshotBlockedReason` 的每一种取值都解释了为什么快照不可用。建议消费方将 `503` 视为“尚未准备好”，并按指数退避轮询，而不是立即告警。

#### 校验与边界语义

`schemeVersion` 必须是字面量。`cursor` 中的每个整数都必须是非负安全整数。`players` 最多 64 项，每一项的战力、护甲、金钱和其他经济数值均在非负安全整数范围内。计时相关字段支持空值，以便在没有活跃时钟时保留结构化字段。

**本节来源**
- [apps/companion/src/output/routes.ts:8-25](file://apps/companion/src/output/routes.ts#L8-L25)
- [packages/protocol/src/output.ts:150-230](file://packages/protocol/src/output.ts#L150-L230)
- [apps/companion/src/output/projector.ts:80-200](file://apps/companion/src/output/projector.ts#L80-L200)

### 可靠输出状态接口

| 属性 | 值 |
|---|---|
| 请求方法 | `GET` |
| URL | `/local/v1/reliable-output-status` |
| 响应体 | `{ available, records }` |

| 字段 | 类型 | 说明 |
|---|---|---|
| `available` | 布尔值 | 是否具备可靠投递能力 |
| `records` | 记录数组或空 | 不可用时为 `null` |

每条记录包含幂等键、事件类型、投递状态、尝试次数、更新时间及最后一次错误。外部平台可以通过该接口进行自检，判断自己的重连和去重逻辑是否正常生效。

**本节来源**
- [apps/companion/src/output/routes.ts:25-35](file://apps/companion/src/output/routes.ts#L25-L35)
- [apps/companion/src/output/reliable-outbox.ts:140-169](file://apps/companion/src/output/reliable-outbox.ts#L140-L169)

### 可靠事件契约

可靠事件有两种主版本。V1 保留更多历史语义；V2 把 UUID 语义、会话信息和队伍 Steam64 线编加入更严格的结构中。

| 字段 | 适用版本 | 说明 |
|---|---:|---|
| `schemaVersion` | V1、V2 | V1 为 `mizar.reliable-event.v1`；V2 为 `mizar.reliable-event.v2` |
| `idempotencyKey` | V1、V2 | 幂等键，必须由调用方保证全局唯一 |
| `observedAt` | V1、V2 | 观察时间 |
| `matchId` | V1、V2 | 匹配 ID |
| `competitionId` | V1、V2 | 赛事 ID |
| `entryAId`、`entryBId` | V1、V2 | 两支队伍入口 ID |
| `mapId`、`mapName` | V1、V2 | 可选的当前地图信息 |
| `session` | 仅 V2 | 生产者实例 ID、直播会话 ID、权威修订号 |
| `payload` | V1、V2 | 由事件类型区分 |

V2 的事件类型限定为 `match_started`、`map_started`、`map_ended`。其中 `map_ended` 包含两队小局分数、CT/T 队分数、最多 10 名玩家的 Steam64 编号和可选玩家统计表。

#### 事件与命令的区别

| 维度 | 事件 | 命令 |
|---|---|---|
| 方向 | 主要由 Companion 产生并发送给下游 | 通常由控制台、操作员或外部平台发出 |
| 典型用途 | 通知业务变化，例如比赛开始 | 修改状态，例如切换场景、设置选手阵容 |
| 幂等性重点 | 必须使用 `idempotencyKey` 去重 | 通常需要提交版本、ID 或时间戳进行去重 |
| 失败语义 | 进入出站队列并自动重试 | 应由调用方明确重试或回滚 |
| 推荐处理 | 先插入本地索引，再落盘 | 先加锁，再执行，最后写操作日志 |

**本节来源**
- [packages/protocol/src/output.ts:200-370](file://packages/protocol/src/output.ts#L200-L370)
- [apps/companion/src/output/service.ts:120-200](file://apps/companion/src/output/service.ts#L120-L200)

### 本地频道协议

本地频道协议使用统一的信封结构。信封包含类型、协议版本、频道名、Schema 版本、频道序列号、游标和负载。Protocol 模块同时定义了快照频道和瞬态频道。

| 分类 | 频道 |
|---|---|
| 快照频道 | `program`、`radar`、`operator`、`assist` |
| 瞬态频道 | `program-cue` |
| 所有本地频道 | 快照频道与瞬态频道的合并 |

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `type` | 字符串字面量 | 是 | `snapshot` |
| `protocolVersion` | 数字 | 是 | 本地协议主版本 |
| `channel` | 字符串 | 是 | 频道名 |
| `schemaVersion` | 正整数 | 是 | 负载对应的 Schema 版本 |
| `channelSeq` | 正整数 | 是 | 频道内递增序列 |
| `cursor` | 投影游标 | 是 | 来源、会话和游标 |
| `payload` | 任意 | 是 | 频道专用负载 |

本地频道的主协议版本为 `1`。节目 Schema 版本为 `10`，雷达 Schema 版本为 `2`，运营位 Schema 版本为 `4`，辅助 Schema 版本为 `5`，节目提示 Cue Schema 版本为 `1`。

**本节来源**
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [packages/protocol/src/shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [packages/protocol/src/radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

### Program、Radar 与 SeriesProgress 的数据契约

#### Program 快照

`ProgramSnapshot` 由程序 Schema 定义。其核心包括游标、团队、玩家、武器、生命状态、回合计数、地图状态、系列赛、劫选、回合历史和玩家统计数据。

| 分组 | 重要字段 | 类型与取值范围 | 必填性 |
|---|---|---|---|
| 基础游标 | `producerInstanceId` | 非空字符串 | 是 |
| 基础游标 | `runtimeSeq` | 非负安全整数 | 是 |
| 基础游标 | `mapEpoch` | 非负安全整数 | 是 |
| 玩家 | `sourcePlayerId` | 字符串 | 是 |
| 玩家 | `side` | `CT`、`T`、`unknown` | 是 |
| 玩家 | `lifeState` | `alive`、`dead`、`unknown` | 是 |
| 玩家 | `identityEvidence` | `canonical`、`observed`、`unresolved` | 是 |
| 玩家 | `lineupEvidence` | `current`、`retained` | 是 |
| 玩家状态 | `health` | 整数或空 | 否 |
| 玩家状态 | `armor` | 整数或空 | 否 |
| 玩家状态 | `hasHelmet` | 布尔或空 | 否 |
| 玩家状态 | `hasDefuser` | 布尔或空 | 否 |
| 玩家状态 | `money` | 整数或空 | 否 |
| 武器 | `state` | `active`、`holstered`、`reloading`、`unknown` | 是 |
| 炸弹 | `state` | `carried`、`dropped`、`planting`、`planted`、`defusing`、`exploded`、`defused`、`unknown` | 是 |
| 系列赛状态 | `status` | `planned`、`live`、`completed` | 是 |
| 系列赛绑定 | `bindingState` | `bound`、`unbound`、`needs_operator` | 是 |
| 回合 | `winCondition` | `elimination`、`bomb`、`defuse`、`time`、`unknown` | 是 |

#### Radar 帧

雷达载荷描述遥测覆盖情况、地图名称、观测玩家、玩家位置向量、炸弹状态和投掷物火焰。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `telemetryFreshness` | `awaiting`、`fresh`、`stale` | 是 | 遥测新鲜度 |
| `identityState` | `unbound`、`resolving`、`matched`、`degraded`、`mismatch` | 是 | 身份一致性状态 |
| `mapName` | 字符串或空 | 是 | 地图名称 |
| `coverage.allPlayers` | `present`、`absent`、`degraded` | 是 | 全员覆盖质量 |
| `coverage.bomb` | `present`、`absent`、`degraded` | 是 | 炸弹覆盖质量 |
| `coverage.grenades` | `present`、`absent`、`degraded` | 是 | 投掷物覆盖质量 |
| `players` | 玩家数组 | 是 | 至少可为空数组 |
| `bomb` | 炸弹对象或空 | 是 | 位置和持有者 |
| `grenades` | 投掷物数组 | 是 | 位置、速度和火焰列表 |

雷达帧中的三维向量统一为 `{ x, y, z }`，支持空值。火焰列表同样支持空元素，便于渲染器在帧之间逐步收敛。

**本节来源**
- [packages/protocol/src/program.ts:1-200](file://packages/protocol/src/program.ts#L1-L200)
- [packages/protocol/src/radar.ts:1-98](file://packages/protocol/src/radar.ts#L1-L98)

### Snapshot Acceptance 验证时机与作用

Protocol 中的解析函数采用字节大小上限与 zod Schema 校验相结合的策略。`parseLiveSnapshotV1` 和 `parseReliableEventV2` 会先把输入序列化为字节，再检查是否超过最大长度，随后执行 Schema 校验。

| 校验阶段 | 触发点 | 作用 |
|---|---|---|
| 字节上限检查 | JSON 序列化之后 | 防止超大负载挤占内存或阻塞解码 |
| 类型校验 | zod strict 对象 | 拒绝未知字段并强制枚举集合 |
| 自定义校验 | `superRefine` | 捕获跨字段矛盾，例如雷达图层失效、回合历史与地图次序不一致 |
| 应用侧资格校验 | `liveSnapshotBlockedReason` | 决定快照是否可以对外发布 |
| 播放侧接受校验 | 网站端加载 snapshot 时 | 应再次按自身版本需求判定是否丢弃旧字段 |

这意味着“接受”不是单一时刻的动作，而是链式过程。即使传输层成功，下游仍应在本地完成一次轻量接受判断，从而在升级过程中快速降级异常结构。

**本节来源**
- [packages/protocol/src/output.ts:300-370](file://packages/protocol/src/output.ts#L300-L370)
- [apps/companion/src/output/projector.ts:40-90](file://apps/companion/src/output/projector.ts#L40-L90)

## 依赖关系分析

```mermaid
graph LR
    Version["version.ts<br/>协议主版本"] --> Shared["shared.ts<br/>信封与游标"]
    Version --> ProgramSchema["program.ts<br/>ProgramSchema"]
    Version --> RadarSchema["radar.ts<br/>RadarPayload"]
    Shared --> OutputSchema["output.ts<br/>LiveSnapshotV1"]
    OutputSchema --> Routes["routes.ts<br/>HTTP 路由"]
    Projector["projector.ts<br/>投影与资格判断"] --> OutputSchema
    OutputService["service.ts<br/>输出服务"] --> Outbox["reliable-outbox.ts<br/>可靠出站"]
    OutputService --> Projector
```

**图表来源**
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [packages/protocol/src/shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [packages/protocol/src/output.ts:1-370](file://packages/protocol/src/output.ts#L1-L370)
- [apps/companion/src/output/service.ts:1-120](file://apps/companion/src/output/service.ts#L1-L120)
- [apps/companion/src/output/routes.ts:1-35](file://apps/companion/src/output/routes.ts#L1-L35)

### 幂等性与去重机制

可靠事件的核心是 `idempotencyKey`。出站队列在执行前会先解析事件，然后通过仓库插入记录。如果同一个幂等键已经存在，后续投递不会重复进入待发送队列。发送失败时，队列按尝试次数做指数退避，但不超过最大间隔。

| 行为 | 实现要点 |
|---|---|
| 插入去重 | 同一 `idempotencyKey` 不应重复进入出站表 |
| 接收去重 | 外部平台应在数据库中以 `idempotencyKey` 建立唯一约束 |
| 重试间隔 | 初始 1 秒，每次翻倍，上限 60 秒 |
| 超时 | 单次发送最多等待固定超时 |
| 过期 | 普通事件与 `map_ended` 分别按不同保留窗口处理 |

**本节来源**
- [apps/companion/src/output/reliable-outbox.ts:1-169](file://apps/companion/src/output/reliable-outbox.ts#L1-L169)

## 性能与容量约束

| 指标 | 限制 | 设计意图 |
|---|---|---|
| `LiveSnapshotV1` 最大字节数 | `262144` | 控制 HTTP 响应体体积，防止大地图火焰和玩家数据拖慢连接池 |
| 玩家数量 | 最多 64 | 与 CS2 服务器常见规模一致 |
| 公共雷达最大玩家 | 64 | 保持渲染器内存可控 |
| 公共雷达投掷物 | 128 | 限制爆炸效果列表 |
| 火焰总数 | 512 | 防止多烟雾叠加导致解析超限 |
| 可靠事件 V2 最大字节数 | `32768` | 保证稳定投递消息不超过主流缓冲区 |
| 可靠事件 V1 解析上限 | `16384` | 对旧版 payload 施加保护 |
| 刷新定时器间隔 | 约 2 秒 | 在不阻塞投影的前提下批量化落盘 |
| 每轮最大尝试次数 | 最多计入 6 次指数增长 | 使网络抖动尽快回归合理间隔 |

这些数值来自 protocol 包的常量定义和 Zod 数组上限。生产对接方不应为了“更安全”而忽略它们；一旦超出，解析阶段就会抛出负载过大错误。

**本节来源**
- [packages/protocol/src/output.ts:1-200](file://packages/protocol/src/output.ts#L1-L200)
- [apps/companion/src/output/service.ts:40-60](file://apps/companion/src/output/service.ts#L40-L60)

## 错误处理与故障诊断

### 错误分类与建议处理

| 错误类别 | 典型原因 | 表现 | 客户端建议 |
|---|---|---|---|
| 连接失败 | GSI 未启动或网络中断 | `LiveSnapshotV1` 始终不可用 | 使用指数退避；达到上限后再告警 |
| 版本不匹配 | 下游解析的 `schemaVersion` 不被接受 | Schema 校验失败 | 缓存最近成功版本，拒绝新版本并上报 |
| 参数校验失败 | 缺少必填字段、超出长度或枚举非法 | zod 报出字段错误 | 记录请求样本，缩小到单字段复现 |
| 资源不存在 | 首次运行无绑定或尚未就绪 | HTTP `503`，错误为 `live_snapshot_unavailable` | 继续轮询，不将其视为生产故障 |
| OBS 下游异常 | 场景连接断开或渲染失败 | 网站输出不可用 | 隔离投放，保留历史帧并提示恢复 |
| WebSocket 下游异常 | 外部平台断线或反压 | 推送停止或延迟增大 | 按幂等键重新订阅，并检测最近 `cursor` |
| 遥测不可用 | 玩家或身份数据未确认 | 输出被 `telemetry_unavailable` 阻止 | 只读轮询健康度，不下发强命令 |
| 上下文陈旧 | 赛事绑定过期 | 输出被 `context_stale` 阻止 | 重新建立匹配绑定或赛事上下文 |
| 正式小节不成立 | 非 live 阶段、地图游标不一致 | 输出被 `outside_formal_map` 阻止 | 跳过舞台，等待下一小节 |
| 身份不匹配 | 身份证据不一致 | 输出被 `identity_mismatch` 阻止 | 冻结画面而非显示误绑信息 |

### 503 与可用性判断

`/local/v1/live-snapshot` 在投影结果为空时返回 `503`。这是协议设计的一部分，不是瞬时错误。建议消费方维护一个最小重试窗口，并在窗口内累积失败率阈值后再上报。

### 可靠事件失败链路

当发送目标返回非接受结果时，出站队列会把事件标记为重试或拒绝。若发送过程中出现异常，也会归入重试分支。记录会保留错误消息、尝试次数和下次尝试时间，方便外部监控抓取。

```mermaid
flowchart TD
    Start(["事件进入队列"]) --> Validate["解析并校验"]
    Validate --> Insert{"插入成功?"}
    Insert -->|否| Discard["丢弃并记录"]
    Insert -->|是| CheckDue{"到期且未关闭"}
    CheckDue -->|否| End(["等待下一轮"])
    CheckDue -->|是| Retention{"是否在保留窗口"}
    Retention -->|否| Expired["标记过期"]
    Retention -->|是| Send["发送到下游"]
    Send --> Accepted{"是否接受"}
    Accepted -->|是| MarkAccepted["标记已接受"]
    Accepted -->|否| RetryBackoff["计算退避间隔"]
    RetryBackoff --> UpdateNext["写入下次尝试时间"]
    UpdateNext --> End
```

**图表来源**
- [apps/companion/src/output/reliable-outbox.ts:60-140](file://apps/companion/src/output/reliable-outbox.ts#L60-L140)

### 本地通道协议版本校验

所有本地快照信封都带有 `protocolVersion` 和 `schemaVersion`。协议主版本由 `version.ts` 导出。消费者应先比较主协议版本，再比较频道 Schema 版本，最后才解析负载。这样可以在早期丢弃未知信封，降低复杂结构的解析成本。

**本节来源**
- [packages/protocol/src/shared.ts:1-44](file://packages/protocol/src/shared.ts#L1-L44)
- [packages/protocol/src/version.ts:1-29](file://packages/protocol/src/version.ts#L1-L29)
- [apps/companion/src/output/reliable-outbox.ts:60-140](file://apps/companion/src/output/reliable-outbox.ts#L60-L140)

## 最小对接示例

### 端到端数据流伪代码

以下为网站输出端的端到端流程说明，不对应具体实现类，仅表示调用顺序。

```text
1. 启动页面加载
2. 初始化心跳定时器
3. GET /local/v1/live-snapshot
4. 校验 schemaVersion 是否为 mizar.live-snapshot.v1
5. 校验 cursor.producerInstanceId 是否与上次一致
6. 更新地图阶段、回合编号、比分和时钟
7. 渲染玩家生命值、武器、站位与炸弹状态
8. 若有 radar=1，解析雷达映射层，再根据 activeLayer 选择二维或三层投影
9. 若收到 503，按指数退避重试
10. 若解析失败，记录错误并暂停渲染，直到再次获得完整快照
```

### 可靠事件接入伪代码

```text
1. 订阅可靠事件通道
2. 收到 ReliableEventV2 后先存入只读缓冲区
3. 以 idempotencyKey 查询本地唯一索引
4. 若存在则丢弃重复事件
5. 否则写入事务并提交
6. 再交给播放器、回放器或统计聚合器
7. 若下游写入失败，等待队列自动重试
8. 定期读取 /local/v1/reliable-output-status 核对积压
```

### 常见报错诊断步骤

| 现象 | 第一步 | 第二步 | 第三步 |
|---|---|---|---|
| 页面始终白屏或只显示标题 | 检查 HTTP `503` 是否持续出现 | 查看是否有新的遥测帧到达 | 检查赛事绑定和地图绑定是否新鲜 |
| 玩家名称为空 | 查看 `identityEvidence` 是否为 `canonical` | 检查 `displayNameSource` | 若仅为 `observed`，说明选手身份尚未确证 |
| 雷达图为空 | 检查 `radar.telemetryFreshness` | 检查 `radar.identityState` | 检查 `capability.radarCurrent` |
| 比分不更新 | 检查 `program.map.phase` 是否为 `live` | 检查 `program.series.status` | 查看 `LiveSnapshotBlockedReason` 的具体原因 |
| 外部平台重复播放 map_ended | 检查接收端是否使用 `idempotencyKey` 去重 | 查看出站记录的 `attempts` 和 `lastError` | 核查下游数据库唯一约束 |
| 大负载解析失败 | 确认响应字节数是否超过 `262144` | 减少玩家附加字段 | 开启 `radar` 前评估火焰数量 |

**本节来源**
- [apps/companion/src/output/routes.ts:8-35](file://apps/companion/src/output/routes.ts#L8-L35)
- [packages/protocol/src/output.ts:150-370](file://packages/protocol/src/output.ts#L150-L370)
- [apps/companion/src/output/projector.ts:40-160](file://apps/companion/src/output/projector.ts#L40-L160)

## 结论

Companion 的开放协议以明确的 Schema 版本体系和稳定的校验边界为基础。对外暴露的最小接口是 `/local/v1/live-snapshot`；对内则由本地信封、游标与可靠出站共同维持事件一致性。对接方应把 `503` 视为准备期状态，把 `idempotencyKey` 作为可靠投递的唯一真实约束，并分别在传输层、Schema 层和业务层完成三次拒绝：先拒绝未知协议主版本，再拒绝新版或畸形负载，最后拒绝与自身期望不符的业务数据。

对于内部工具和网站输出端，优先采用“低开销轮询 + 增量游标比对”的模式；对于外部制作平台，应以幂等落盘、指数重试和健康检查构成闭环。只要遵循本协议的版本规则、字段契约和错误语义，Companion 就可以成为从 GSI 到节目画面的稳定桥梁。