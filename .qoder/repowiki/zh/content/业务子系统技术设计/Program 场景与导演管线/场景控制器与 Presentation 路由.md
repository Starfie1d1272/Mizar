# 场景控制器与 Presentation 路由

<cite>
**本文档引用的文件**
- [controller.ts](file://apps/companion/src/program-scenes/controller.ts)
- [director.ts](file://apps/companion/src/program-scenes/director.ts)
- [presentation.ts](file://apps/companion/src/program-scenes/presentation.ts)
- [presentation-routes.ts](file://apps/companion/src/program-scenes/presentation-routes.ts)
- [readiness.ts](file://apps/companion/src/program-scenes/readiness.ts)
- [program-scenes.ts](file://packages/protocol/src/program-scenes.ts)
- [adapter.ts](file://apps/companion/src/obs/adapter.ts)
- [program-director.test.ts](file://apps/companion/test/program-director.test.ts)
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

`ProgramSceneController` 是 Mizar Companion 的节目场景编排中枢。它把「Web 操作」「自动编排（Director）」「OBS 外部动作」三类输入统一到同一个串行队列中，同时维护受管场景集合、revision 版本号、自动切换 AbortController、资源激活挂起、更新保护、BP 紧凑模式回退标记以及 OBS 观测丢失的回退状态。

Presentation 层则面向 `programs-viewer` / HUD 等只读消费者，暴露一份比实时 Program 投影更窄的契约：半时统计、已完成地图摘要、上一场与下一场比赛信息。`ProgramPresentationStore` 以 `producerInstanceId/liveSessionId/mapEpoch` 作为执行期键值，在进程/直播会话/地图轮次变化时清空，从而保证历史数据不会跨执行混叠。

本文将逐字段解释控制器的数据契约、各生命周期的边界条件，并给出 Web 调用 setManual → controller.select → director.takeOver 的典型时序与 OBS 外部切回的重新接管流程。

## 项目结构

本主题涉及的文件集中在 Companion 端的 `program-scenes` 模块：

```mermaid
graph TB
  subgraph "Companion 程序场景编排"
    CTRL["ProgramSceneController<br/>controller.ts"]
    DIR["ProgramDirector<br/>director.ts"]
    PREP["ProgramPresentationStore<br/>presentation.ts"]
    ROUTES["registerProgramPresentation<br/>presentation-routes.ts"]
    PROT["协议契约<br/>program-scenes.ts"]
    OBS["ObsProgramObservation<br/>adapter.ts"]
  end

  DIR --> CTRL
  ROUTES --> PREP
  PREP --> PROT
  OBS --> CTRL
  CTRL --> PROT
  ROUTES --> CTRL
```

**图表来源**
- [controller.ts:1-200](file://apps/companion/src/program-scenes/controller.ts#L1-L200)
- [director.ts:1-120](file://apps/companion/src/program-scenes/director.ts#L1-L120)
- [presentation.ts:1-80](file://apps/companion/src/program-scenes/presentation.ts#L1-L80)
- [presentation-routes.ts:1-119](file://apps/companion/src/program-scenes/presentation-routes.ts#L1-L119)
- [program-scenes.ts:1-177](file://packages/protocol/src/program-scenes.ts#L1-L177)
- [adapter.ts:91-94](file://apps/companion/src/obs/adapter.ts#L91-L94)

**本节来源**
- [controller.ts:1-200](file://apps/companion/src/program-scenes/controller.ts#L1-L200)
- [program-scenes.ts:1-177](file://packages/protocol/src/program-scenes.ts#L1-L177)

## 核心组件

### ProgramSceneController

职责概述：

| 成员 | 类型 | 职责 |
|---|---|---|
| `updatePending` | `boolean` | 升级准备保护，阻止除 waiting 外的所有场景变更 |
| `resourceActivationPending` | `boolean` | 官方素材激活期间挂起非 waiting 场景切换 |
| `deferredResourceScene` | `ProgramSceneId \| undefined` | 素材激活完成后补发的延迟目标 |
| `setResourceActivationPending` | `(pending: boolean)` | 设置挂起标志并在恢复后自动触发 `forceScene` |
| `setUpdatePending` | `(pending: boolean)` | 设置升级保护标志 |
| `controlGeneration` | `number` | 中断递增，配合 `controlValid()` 判断本次请求是否已失效 |
| `revision` | `string` | 每次有效状态变更后生成新 UUID，作为乐观锁校验 |
| `preparing` | `{ target, revision } \| undefined` | 记录正在执行的准备阶段，供 introRevision 继承使用 |
| `automaticSwitch` | `AbortController \| undefined` | 自动编排中的可取消 OBS 切换 |
| `obsSceneUnknown` | `boolean` | OBS 观测丢失时的回退标记，使 `get()` 返回 `observedActive: null` |
| `blockedReason(...)` | `(id, automatic?)` | 按 waiting/gameplay/bp/matchup 等分支计算阻塞原因 |

关键方法生命周期：

- **`selectSerial(id, expectedRevision, automaticValid, replayBp, exiting, current)`**：真实落地的串行入口。先拒绝非 waiting 的 `updatePending/resourceActivationPending`，再校验 `obsWritesAllowed()`、`valid()`、`expectedRevision === this.revision` 和 `blockedReason(id)`；成功之后进入 OBS 取子树，处理 BP compact/fallback、撤销路径、`preparing` 与 `introRevision` 语义。
- **`select(id, expectedRevision)`**：外层 `await selectSerial(...)` 成功后调用 `this.director?.takeOver()`，把结果包装为 `{ ok: true, state }`。
- **`setManual(expectedRevision)`**：若处于 update/resource 保护或 revision 不一致则立即返回 `false`；否则 `interruptAutomatic()` → `director.hold()` → 刷新 revision。
- **`resumeAutomatic(expectedRevision)`**：同样要求不处于保护且 revision 一致才真正调用 `director.resume()` 并刷新 revision。
- **`cancelAutomatic()`**：仅对 `automaticSwitch` 发 abort。
- **`interruptAutomatic()`**：递增 `controlGeneration`、`director.interrupt()`、取消自动切换信号。
- **`holdAutomatic()`**：复用 `interruptAutomatic()`，语义上表示“人工接管并阻止后续自动 cue”。
- **`reconcileObs(productionValid, now)`**：当 BP 紧凑模式处于 `unknown` 且 `switchBpCompact` 可用时，尝试关闭底栏并清理 fallback 原因；用 `nextObsReconciliation` 做 5 秒冷却避免频繁抖动。
- **`setWarmupScene(scene, expectedRevision)`**：若 revision 一致则中断自动流；入队后先写持久化偏好，再通过 `selectSerial('waiting'|'gameplay', ...)` 提交到 OBS；成功后若 `obsWritesAllowed()` 且 director 可应用热身画面，则 `director.takeOver()`。
- **`obsProgramChanged(kind, scene)`**：收到 OBS 外部事件。`disconnected/suspended` → 置 `obsSceneUnknown = true`；`manual` → `director.takeOver()`；scene 变化则更新 `active`。
- **`forceScene(id)`**：若处于 `resourceActivationPending` 则仅记录 `deferredResourceScene`；否则完成 BP 紧凑退出、写入 `active/revision`，进入 matchup 时提升 `introRevision`。
- **`compactDisconnected(preservePlayback)`**：用于 OBS 断线场景，置 `bpCompactTarget` 与 fallback 原因，并在非 preserve 时调用 `bpSession.finishSceneExit()`。
- **`selectWaitingForExit(expectedRevision, current)`**：通过 `enqueueSerial(() => selectSerial('waiting', ...))` 构造“等待退出”的特殊取。
- **`setCompact(visible, expectedRevision, target)`**：串行地打开/关闭 BP 紧凑底栏，带多重前置检查（target 冲突、OBS 未配置、当前不在 gameplay、BP 正播放中等），失败时退回 `unknown` 并输出可读错误消息。

**本节来源**
- [controller.ts:20-200](file://apps/companion/src/program-scenes/controller.ts#L20-L200)
- [controller.ts:200-500](file://apps/companion/src/program-scenes/controller.ts#L200-L500)
- [controller.ts:500-799](file://apps/companion/src/program-scenes/controller.ts#L500-L799)

### ProgramDirector

`ProgramDirector` 负责「播出阶段判定 → 下一个取目标 → 时间门控」。它不直接驱动 OBS，而是通过 `scenes.selectAutomatic(...)` 发起取，拿到成功后再调整内部计时状态。

- **`currentPhase(program)`**：基于 `programPhase()` 的结果，结合 `sceneMatchScope` / `sceneExecutionScope` 判断是否需要保留上一阶段的 phase（遥测不 fresh 时的过渡期）。
- **`decide(p, active, phase)`**：产出 `Decision { scene, condition, take, replayBp? }`。涵盖 prematch/warmup/intermap/postmatch 的路径选择、首次 BP 播放、map_result 展示窗、halftime/overtime_break 的边界就绪、首回合 freeze time 的对阵板时机、以及 bp recap fits 的条件判断。
- **`tick()`**：每帧更新视图、决定是否需要取、计算下次重试退避（`retryable=false` 为 8 秒，否则 1 秒）。真正的 OBS 取通过 `this.scenes.selectAutomatic(target, scenes.get().revision, valid, decision.replayBp)` 执行；成功后回填 `firstBpPlayed` / `introStarted` / `resultShown` / `warmupChanged`。
- **`takeOver()`**：将 mode 改为 manual 并置 `temporaryTakeover = true`，不进入 `manual` 锁定分支，因此会在 phase 离开时自然解除。
- **`hold()` / `resume()` / `interrupt()` / `clearRetryDelay()`**：分别设置 `manual = true`、清除手动态、递增 generation 与重置重试点、清除重试延迟。

**本节来源**
- [director.ts:120-260](file://apps/companion/src/program-scenes/director.ts#L120-L260)
- [director.ts:260-523](file://apps/companion/src/program-scenes/director.ts#L260-L523)

### ProgramPresentationStore

存储格式由 `programPresentationSchema` 定义，字段包括 `match`、`series`、`seriesWinner`、`halftime`、`completed`、`eventLogoUrl`、`scheduledAt`、`previous`、`next`。

- **`key`**：由 `producerInstanceId + liveSessionId + match.matchId + series.format + entrants.a.entryId + entrants.b.entryId` 组成；一旦改变即清空 value 与 `finalLineups`。
- **`update(p, _contextRevision, lineupMismatchContext)`**：普通元数据刷新不丢弃冻结的地图摘要；mid-half 检测依赖 `coreBreakReady` 与 `cursor.mapEpoch` 是否匹配；已完成地图使用 `summarizeMap`，并以 `finalScore` 判定终局；当 telemetry 非 fresh 且非 coreBreakReady 时提前 return。
- **`get(document?, schedule?)`**：序列化 value，填充 eventLogoUrl / scheduledAt，并用 `deriveScheduleNeighborhood` 计算前/后场次。
- **`getBreakStatistics()`**：暴露已结算 halftime 快照。
- **`summarizeMap(p, mapOrder, finalScore?, lineupMismatchContext)`**：从 team/entry 推导 CT/T 侧，挑选最多 5 名 `lineupEvidence === 'current'` 选手，必要时替换为 `matchPlayerDisplayName` 并补充 `identityPending`。
- **`hasFrozenMapResult(p, presentation)`**：校验 `status.context === 'fresh'`、`identity !== 'mismatch'`、`bindingState === 'bound'`、matchId/entrants 一致、地图序+名称+比分一致，以及 cursor 三个字段完全相等。
- **`settledRegulationBreak(p)`**：常规半场（ct+t===12）或加时暂停（ct===12 && t===12），并要求 round 处于 `settled` 或 `settled-1`，且在 roundHistory 中存在该轮次的 settled 证明。

**本节来源**
- [presentation.ts:1-200](file://apps/companion/src/program-scenes/presentation.ts#L1-L200)
- [presentation.ts:200-435](file://apps/companion/src/program-scenes/presentation.ts#L200-L435)

### registerProgramPresentation 与 API 路由

| 路由 | 行为 |
|---|---|
| `GET /local/v1/program-presentation` | 返回 `presentation.get(document, schedule)`，头带 `cache-control: no-store` |
| `GET /local/v1/program-scenes` | 由 `registerProgramSceneRoutes` 注册，返回 controller.get() 加 `productionActive` |
| `POST /operator/program-director` | 接受 `warmup` / `manual` / `resume`，通过 `expectedRevision` 校验 |
| `POST /operator/bp-compact` | 传入 `visible`、`expectedRevision`、可选 `target` |
| `POST /operator/program-scene` | 传入 `sceneId` 与 `expectedRevision`，走 `controller.select()` |

`registerProgramPresentation` 内创建 `ProgramPresentationStore`，订阅 `projections.subscribePresentation(bundle => ...)`：

- 每次更新携带 `binding.manifest.revision` 作为 context revision（仅供占位，不影响 frozen 摘要）。
- 若产生新的 halftime 且 `record` 存在，输出 `program_break_statistics_generated` 证据，包含 a/b 双方的 kills/assists/deaths/completed。
- `getProgram()` 通过 `options.readTrialActive()` 决定走 local schedule 还是 RivalHub schedule；source 为 `local` 时才读取本地赛程。
- 额外注册 `registerHistoricalStatsPresentationRoute`、`registerHistoricalStatsProgramRoute`、`registerBroadcastStatsRoutes`，并把 `getBinding`、`getProgram`、`getScene` 注入下游路由。

**本节来源**
- [presentation-routes.ts:1-119](file://apps/companion/src/program-scenes/presentation-routes.ts#L1-L119)
- [program-scenes.ts:60-140](file://packages/protocol/src/program-scenes.ts#L60-L140)

## 架构总览

```mermaid
sequenceDiagram
    participant Web as "Web 操作端"
    participant Routes as "operator 路由"
    participant Ctrl as "ProgramSceneController"
    participant Dir as "ProgramDirector"
    participant Obs as "OBS Adapter"
    participant Store as "ProgramPresentationStore"

    Web->>Routes: POST /operator/program-scene (sceneId, expectedRevision)
    Routes->>Ctrl: controller.select(id, expectedRevision)
    Ctrl->>Ctrl: enqueueSerial(selectSerial)
    Ctrl->>Dir: takeOver()   // 成功分支
    Ctrl->>Obs: switchObs(id, options)
    Obs-->>Ctrl: scene changed
    Ctrl->>Ctrl: obsSceneUnknown = false; revision++
    Ctrl-->>Routes: { ok: true, state }

    Note over Store,Web: 并行侧
    Obs-->>Ctrl: obsProgramChanged(manual, scene)
    Ctrl->>Dir: takeOver()
    Store->>Store: get(document,schedule)
    Store-->>Web: program-presentation.json
```

**图表来源**
- [controller.ts:420-460](file://apps/companion/src/program-scenes/controller.ts#L420-L460)
- [controller.ts:260-300](file://apps/companion/src/program-scenes/controller.ts#L260-L300)
- [presentation-routes.ts:55-119](file://apps/companion/src/program-scenes/presentation-routes.ts#L55-L119)
- [program-scenes.ts:60-177](file://packages/protocol/src/program-scenes.ts#L60-L177)

## 详细组件分析

### blockedReason/id 分支详解

`blockedReason(id, automatic = false)` 的决策顺序如下：

```mermaid
flowchart TD
  Start(["blockedReason(id, automatic)"]) --> CheckRes["resourceActivationPending<br/>且 id !== 'waiting' ?"]
  CheckRes --> ResYes["返回素材激活中"]
  CheckRes --> ResNo["继续"]
  ResNo --> Load["读取 operator.program/operator.runtime/operator.identity"]
  Load --> Fresh["telemetryFreshness === 'fresh' ?"]
  Fresh --> Bound["series.bindingState === 'bound'<br/>或 isRehearsal(origin===fixture) ?"]
  Bound --> Identity["operator.identity.state !== 'mismatch' ?"]
  Identity --> Branch{"id 分支"}
  Branch --> Waiting["waiting → null（永不阻塞）"]
  Branch --> Gameplay["gameplay → !automatic || fresh || rehearsal"]
  Branch --> Bp["bp → BpAssessment.ready && bpSession.projection !== null"]
  Branch --> MatchupAuto["not automatic && matchup && program.match → null"]
  Branch --> MatchupBlocked["contextReady ? : 请先选择比赛资料"]
  Branch --> ResultCheck["match_result / map_result / intermap 系列约束"]
  Branch --> IdentitySafe["identitySafe ? : 名单不一致"]
  Branch --> BoundCheck["bound ? : 未对应比赛地图"]
  Branch --> AutoGate["automatic → halftime 可信 gate"]
  Branch --> Null(["返回 null（允许）"])
```

各分支的就绪约束要点：

- **`waiting`**：始终放行，因为它是退出与热身的目标场景，也是 OBS 重连后的稳定终点。
- **`gameplay`**：自动模式下要求 `telemetryFreshness === 'fresh'` 或运行于 rehearsal（`origin === 'fixture'`）；手动模式无此限制。
- **`bp`**：要求 `getBpAssessment().readiness === 'ready'` 且 `bpSession.get().projection !== null`。
- **`matchup`**：非自动且已有 `program.match` 即可放行；否则会因 `contextReady` 而阻塞。
- **`match_result`**：非自动放行；自动模式需 `series.status === 'completed'` 或 rehearsal。
- **`map_result` / `intermap`**：非自动且有任一地图 completed 且含 finalScore 即可放行；自动模式另有 intermap 未完成/已结束的附加校验。
- **身份与绑定**：`operator.identity.state !== 'mismatch'` 与 `bindingState === 'bound'` 是全局前置条件。
- **`halftime`（仅自动）**：要求 `telemetryFreshness === 'fresh'` 且 `settledRegulationBreak(program) !== null`，rehearsal 放宽。

**图表来源**
- [controller.ts:200-300](file://apps/companion/src/program-scenes/controller.ts#L200-L300)

**本节来源**
- [controller.ts:200-300](file://apps/companion/src/program-scenes/controller.ts#L200-L300)

### selectSerial：完整串行逻辑

`selectSerial` 承担最复杂的落盘与回滚：

1. **exiting 分支**：当 `exiting = true` 时，优先使用 `switchObsForExit`；只有目标为 `waiting` 才用 exit 专用接口。
2. **保护检查**：非 exiting 场景下 `!obsWritesAllowed()` 直接返回 `cancelled` 提示回到「Mizar 制播」。
3. **有效性检查**：`valid()` 由 `current()` 与 `automaticValid()` 组合而成；revision 必须等于期望值。
4. **阻塞检查**：`blockedReason(id, automatic)`；注意 `automatic` 参数会带入 game-data / halftime 等宽松规则。
5. **同场景自恢复**：当 `active === id` 且需要重assert（`automaticReassertNeeded()`）或 `replayBp` 时，走 restore 分支，确保 OBS 状态对齐且不覆盖 presentation identity。
6. **BP compact**：若处于 compact 未知或需要全屏时，先关底栏、重试；物理目标是 `gameplay` 时才实际切到 `gameplay`。
7. **abort 与回滚**：当 `active !== id` 时使用 `new AbortController()`，若为自动切换则缓存到 `automaticSwitch`；`rollback` 会先尝试关闭 compact，再以 Cut 方式切回 `this.active`。
8. **紧凑模式优先路径**：对 `bp` 且 `bpPresentationMode() === 'compact'` 的场景，先发 `gameplay` 切，再调 `switchBpCompact(true)`；失败则退回 `fallback` 使用全屏 `bp`。
9. **成功后分支**：若目标为 `bp`，根据是否重启过 BP 决定是否 `replay()` 或 `command('play')`；清空 `obsSceneUnknown`、生成新 revision、`matchup` 时更新 `introRevision`。
10. **异常回收**：捕获 `ObsExitSafetyError` / `ObsVideoError` / `ObsActionError`，结构性错误 `retryable = false`，其余错误可重试；最终统一调用 `rollback()`。

**本节来源**
- [controller.ts:500-799](file://apps/companion/src/program-scenes/controller.ts#L500-L799)

### presentation 数据结构与冻结策略

```mermaid
classDiagram
  class ProgramSceneState {
    +string schemaVersion
    +ProgramSceneId active
    +ProgramSceneId? observedActive
    +boolean? productionActive
    +string? bpCompact
    +string? bpCompactTarget
    +string revision
    +string? introRevision
    +object? preparing
    +ProgramSceneId[] available
    +ProgramSceneState_director? director
    +partialRecord blocked
  }

  class ProgramPresentation {
    +string schemaVersion
    +string packageId
    +ProgramPayload_match? match
    +ProgramPayload_series? series
    +("a"|"b")? seriesWinner
    +MapSummary? halftime
    +MapSummary? intermap
    +MapSummary[] completed
    +string? eventLogoUrl
    +string? scheduledAt
    +ScheduleCard? previous
    +ScheduleCard? next
  }

  class MapSummary {
    +string matchId
    +int mapOrder
    +string mapName
    +ProjectionCursor cursor
    +"halftime"|"overtime_break"? boundary
    +{a:number|null,b:number|null} score
    +{a:Player[], b:Player[]} players
  }

  ProgramSceneState ..> ProgramSceneId : "引用"
  ProgramPresentation --> MapSummary : "包含"
  MapSummary --> ProjectionCursor : "引用"
```

**图表来源**
- [program-scenes.ts:1-177](file://packages/protocol/src/program-scenes.ts#L1-L177)

冻结规则汇总：

- **执行期隔离**：`ProducerPresentationStore.key` 由 `producerInstanceId/liveSessionId/matchId/series.format/entrants.a/b.entryId` 构成，任一变即整体重建。
- **半时冻结**：仅在 `coreBreakReady` 时写入 `halftime`，且会剔除含 `identityPending` 的记录以保证十人完备性。
- **已完成地图冻结**：通过 `hasFrozenMapResult` 判断；比较项包含 mapOrder、mapName、score.a/b，以及 `cursor.producerInstanceId/liveSessionId/mapEpoch`。
- **半图（intermap）放宽**：在 `lineupMismatchContext` 存在、当前图为 completed、`finalScore === null`、`p.map.phase === 'gameover'` 时生成 intermap，但 score 被显式置空。
- **KAD 保活**：当后续帧缺失证据时，依据 `finalLineups` 白名单合并旧条目，并按 scoreboard/completed/includingCurrentRound/currentRound 的 key-value 是否为 null 保留旧值。

**本节来源**
- [presentation.ts:1-200](file://apps/companion/src/program-scenes/presentation.ts#L1-L200)
- [presentation.ts:200-435](file://apps/companion/src/program-scenes/presentation.ts#L200-L435)

### 典型交互示例

#### Web 调用 setManual → controller.select → director.takeOver

```mermaid
sequenceDiagram
  participant UI as "Web 操作界面"
  participant OP as "Operator 路由"
  participant C as "ProgramSceneController"
  participant D as "ProgramDirector"
  participant O as "OBS"

  UI->>OP: POST /operator/program-director {action:"manual", expectedRevision}
  OP->>C: controller.setManual(expectedRevision)
  C->>C: interruptAutomatic(); revision++
  C->>D: director.hold()
  OP-->>UI: { revision }

  UI->>OP: POST /operator/program-scene {sceneId, expectedRevision}
  OP->>C: controller.select(sceneId, expectedRevision)
  C->>C: enqueueSerial(selectSerial)
  alt 切换成功
    C->>D: director.takeOver()
    C->>O: switchObs(id, transition=fade/cut, valid)
    O-->>C: 场景已切
    C-->>OP: { ok: true, state }
  else 仍停留在同一场景
    C->>O: switchObs(active, transition=idem=true)
    C-->>OP: { ok: true, state }
  end
```

关键点：

- `setManual` 本身不改 `active`，只是让 Director 进入 `mode=manual, intent=manual, temporaryTakeover=false`。
- `select(...)` 成功分支才会调用 `director.takeOver()`。
- 同场景重assert 路径使用 `programTransition(id, id, true)` 触发一次验证性切回，用于清理外部 OBS 影响而不换画面。

**图表来源**
- [controller.ts:420-460](file://apps/companion/src/program-scenes/controller.ts#L420-L460)
- [controller.ts:20-60](file://apps/companion/src/program-scenes/controller.ts#L20-L60)
- [program-scenes.ts:60-90](file://packages/protocol/src/program-scenes.ts#L60-L90)

**本节来源**
- [controller.ts:420-460](file://apps/companion/src/program-scenes/controller.ts#L420-L460)

#### OBS 外部切回导致 obsProgramChanged('manual') 的临时接管

`obsProgramChanged` 的语义要点：

1. 无条件 `interruptAutomatic()` 并刷新 revision，意味着任何自动编排在此刻都被中止。
2. `disconnected` / `suspended` 置 `obsSceneUnknown = true`，此时 `get()` 返回 `observedActive: null`，向调用方明示“实际屏幕可能并非 active”。
3. 其他情况把 `scene == null` 归为 unknown。
4. scene 变化时，若原来在 BP 则调用 `bpSession.finishSceneExit()` 释放底栏播放。
5. `kind === 'manual'` 时调用 `director?.takeOver()`，进入 `temporaryTakeover` 模式。

`ProgramDirector.takeOver()` 与 `ProgramDirector.tick()` 的配合：

- `takeOver()` 只在 `manual === false` 时生效，记录 `takeover = currentPhase(program)` 并 `interrupt()`。
- `tick()` 中当 `takeover !== null && takeover !== phase` 时将其置空，即 phase 离开临时接管目标后会回归自动。
- `isHeld()` 同时判定 `manual` 与 `takeover`；`choose/held` 路径下 `readyToTake` 被阻断。

```mermaid
stateDiagram-v2
  [*] --> 自动
  自动 --> 人工暂停 : "obsProgramChanged(manual)"
  自动 --> 人工锁定 : "setManual(expectedRevision)"
  人工暂停 --> 自动 : "phase 离开 takeover 目标"
  人工锁定 --> 人工暂停 : "obsProgramChanged(manual)"
  人工暂停 --> 人工锁定 : "setManual()"
  人工锁定 --> 自动 : "resumeAutomatic(expectedRevision)"
```

**图表来源**
- [controller.ts:260-300](file://apps/companion/src/program-scenes/controller.ts#L260-L300)
- [director.ts:201-240](file://apps/companion/src/program-scenes/director.ts#L201-L240)

**本节来源**
- [controller.ts:260-300](file://apps/companion/src/program-scenes/controller.ts#L260-L300)
- [director.ts:201-240](file://apps/companion/src/program-scenes/director.ts#L201-L240)

### BP Compact Fallback 与 reconcileObs

- `setCompact` 成功时：`bpCompact = on` 且 `bpCompactTarget = target`；关闭时调用 `bpSession.finishSceneExit()`。
- 切换失败时：`bpCompact = actualTarget === 'managed' ? 'unknown' : 'off'` 并写入 fallback 原因。
- `setWarmupScene` 与 `selectSerial` 中都会调用 `switchBpCompact(false, valid)`，再令 `bpCompact = off`。
- `reconcileObs` 在 `bpCompactTarget === 'managed' && bpCompact === 'unknown'` 时尝试回滚，并使用 `nextObsReconciliation` 抑制 5 秒内重复。
- `obsProgramChanged` 在从 BP 切出时也会调用 `bpSession.finishSceneExit()`。

`reconcileObs` 流程图：

```mermaid
flowchart TD
  Start(["reconcileObs(productionValid, now)"]) --> InFlight{"obsReconciliation 存在?"}
  InFlight -->|是| ReturnEarly["直接返回 Promise.resolve"]
  InFlight -->|否| NeedClean{"needsCleanup()?"}
  NeedClean -->|否| ReturnResolve["返回已决 Promise"]
  NeedClean -->|是| Allowed{"obsWritesAllowed() ?"}
  Allowed -->|否| ReturnResolve
  Allowed -->|是| ProdValid{"productionValid() ?"}
  ProdValid -->|否| ReturnResolve
  ProdValid -->|是| Cooldown{"now < nextObsReconciliation ?"}
  Cooldown -->|是| ReturnResolve
  Cooldown -->|否| Enqueue["enqueueSerial(...)"]
  Enqueue --> Switch["try switchBpCompact(false, valid)"]
  Switch --> Success["bpCompact = off; fallbackReason = null"]
  Success --> Finally["finally: 清除 obsReconciliation<br/>nextObsReconciliation += 5s if current"]
  Finally --> Done(["返回 Promise<void>"])
```

**图表来源**
- [controller.ts:240-260](file://apps/companion/src/program-scenes/controller.ts#L240-L260)
- [controller.ts:460-520](file://apps/companion/src/program-scenes/controller.ts#L460-L520)

**本节来源**
- [controller.ts:240-260](file://apps/companion/src/program-scenes/controller.ts#L240-L260)
- [controller.ts:460-520](file://apps/companion/src/program-scenes/controller.ts#L460-L520)

### ProductionGuidance 与 Readiness

`registerProductionReadiness` 提供 `/local/v1/readiness`，聚合以下项目：

| 指标 | 就绪条件 |
|---|---|
| match | `operator.matchContext.summary !== null` |
| gameplay | `scenes.available.includes('gameplay')` |
| radar | `radar.telemetryFreshness === 'fresh'` 且 `mapName` 非空且有玩家 |
| matchup | `scenes.available.includes('matchup')` |
| bp | `scenes.available.includes('bp')` |
| identity | `operator.identity.state === 'matched'` |
| game-data | `operator.runtime.telemetryFreshness === 'fresh'` |
| obs | `obsFindingReadiness(status.findings).blockingFindings.length === 0` 且 `connection === 'connected'` 且当前场景匹配 |

其中 `obsReadiness` 会把 `collectionState === 'external'` 视为 `suspended`（受管场景与音频暂停），把 `connection === 'password_required' / 'invalid_password' / not_found / listener_refused` 转为相应 reason。

**本节来源**
- [readiness.ts:1-147](file://apps/companion/src/program-scenes/readiness.ts#L1-L147)

## 依赖关系分析

```mermaid
graph LR
  A["controller.ts"] --> B["director.ts"]
  A --> C["presentation.ts"]
  A --> D["program-scenes.ts"]
  A --> E["adapter.ts"]
  F["presentation-routes.ts"] --> C
  F --> D
  F --> B
  G["readiness.ts"] --> A
```

- `controller.ts` 依赖 `ProgramDirector`（`attachDirector`）、`program-scenes.ts` 的 `PROGRAM_SCENES` / `programSceneIdSchema` / `programTransition` / `programSceneStateSchema`、以及 OBS 相关 adapter 与 reconcile 错误类型。
- `program-director.test.ts` 中通过 `controller.setManual(controller.get().revision)` 与 `controller.obsProgramChanged('manual', 'waiting')` 双向验证手动接管行为。

**图表来源**
- [controller.ts:1-20](file://apps/companion/src/program-scenes/controller.ts#L1-L20)
- [program-director.test.ts:193-238](file://apps/companion/test/program-director.test.ts#L193-L238)

**本节来源**
- [controller.ts:1-20](file://apps/companion/src/program-scenes/controller.ts#L1-L20)
- [program-director.test.ts:193-238](file://apps/companion/test/program-director.test.ts#L193-L238)

## 性能考虑

- **串行队列**：所有场景切换、compact 切换、热身画面提交都经过 `enqueueSerial`，保证 OBS 命令不被并发打乱；失败时用 `.catch(() => undefined)` 保持队列不断链。
- **重试退避**：Director 中 `retryable === false` 使用 8 秒退避，否则 1 秒，避免快速抖动。
- **OBS 协调节流**：`reconcileObs` 通过 `nextObsReconciliation` 限制 5 秒间隔。
- **预览优化**：切换到 BP 前先 `gameBackgroundReady()`，避免慢速截图占用 steps。
- **广播统计证据**：break 统计通过 `breakKey` 去重，同一执行期内的相同 halftime 事件只输出一次；异常会被 try/catch 吞掉，不阻塞主流程。

[本节未直接分析具体代码段，仅提供通用指导]

## 故障排查指南

| 现象 | 可能原因 | 定位位置 |
|---|---|---|
| 切换返回「播出状态已变化，请核对后重试」 | expectedRevision 不匹配 | `selectSerial` 中 revision 校验 |
| 提示「请先在 OBS 切回「Mizar 制播」」 | `obsWritesAllowed()` 为假 | `selectSerial` 开头保护分支 |
| `observedActive` 为 null | `obsSceneUnknown === true` | `get()` 组装逻辑 |
| `bpCompact` 长期停留在 `unknown` | `switchBpCompact` 不可用或被抛错 | `reconcileObs` / `setCompact` |
| BP 画面无法显示 | BP assessment 非 ready 或 projection 为 null | `blockedReason('bp')` |
| gameplay 被阻塞 | telemetry 非 fresh 或非 rehearsal | `blockedReason('gameplay')` |
| halftime 提示「尚无可信的半场阶段信息」 | `settledRegulationBreak` 返回 null | `presentation.ts` |
| map_result 一直 pending | 尚未确认的单图结果 | `blockedReason('map_result'|'intermap')` |

常见调试手段：

1. 调 `/local/v1/program-scenes` 观察 `available`、`blocked`、`preparing`、`director.reason`。
2. 查看 `controller.get()` 的 `observedActive` 与实际 OBS 画面是否一致。
3. 检查 `/local/v1/readiness` 的 `obs` 条目，关注 `collectionState` 与 `blockingFindings`。
4. 通过测试用例 `program-director.test.ts` 中关于 `setManual` 与 `obsProgramChanged` 的组合复现。

**本节来源**
- [controller.ts:200-300](file://apps/companion/src/program-scenes/controller.ts#L200-L300)
- [controller.ts:420-520](file://apps/companion/src/program-scenes/controller.ts#L420-L520)
- [readiness.ts:20-80](file://apps/companion/src/program-scenes/readiness.ts#L20-L80)

## 结论

`ProgramSceneController` 通过 `revision` 乐观锁、`controlGeneration` 中断号、`automaticSwitch` AbortController、`updatePending`/`resourceActivationPending` 双重保护、以及 `preparing/{target,revision}` 的状态传播，形成了一套对 WEB 指令、自动编排、OBS 外部动作都统一的串行控制面。`blockedReason` 把 waiting/gameplay/bp/matchup/result 四类场景的就绪门槛集中表达，rehearsal 在 identity/context/telemetry 三条线上给予一致放宽。

`ProgramDirector` 负责「应当切到哪里」和「什么时候能切」，并把可取的决策交给 controller，自己只负责计时、退避与视图；`takeOver` 以临时模式承接 OBS 外部切换，随后按 phase 回归自动。

Presentation 层的 `ProgramPresentationStore` 用 `producerInstanceId/liveSessionId/mapEpoch` 冻结单执行期数据，`hasFrozenMapResult` / `settledRegulationBreak` / `summarizeMap` 共同保证只向只读消费方暴露可信的已完成图与半时边界，并通过 `registerProgramPresentation` 暴露 `/local/v1/program-presentation` 及历史/广播统计路由。