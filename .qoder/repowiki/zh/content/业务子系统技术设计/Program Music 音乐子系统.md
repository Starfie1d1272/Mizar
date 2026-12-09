# Program Music 音乐子系统

<cite>
**本文档引用的文件**
- [director.ts](file://apps/companion/src/music/director.ts)
- [store.ts](file://apps/companion/src/music/store.ts)
- [archive.ts](file://apps/companion/src/music/archive.ts)
- [cues.ts](file://apps/companion/src/music/cues.ts)
- [device.ts](file://apps/companion/src/music/device.ts)
- [failure.ts](file://apps/companion/src/music/failure.ts)
- [monitor-journal.ts](file://apps/companion/src/music/monitor-journal.ts)
- [preview.ts](file://apps/companion/src/music/preview.ts)
- [routes.ts](file://apps/companion/src/music/routes.ts)
- [music.ts](file://packages/protocol/src/music.ts)
- [mixer.ts](file://packages/protocol/src/mixer.ts)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键流程与调用示例](#关键流程与调用示例)
6. [依赖关系分析](#依赖关系分析)
7. [性能与资源管理](#性能与资源管理)
8. [故障恢复与排错](#故障恢复与排错)
9. [结论](#结论)

## 介绍

Program Music 是 Mizar Companion 中的节目级音频子系统。它负责为比赛直播节目提供背景音乐、战术暂停音效、半场音效以及开场音效，并将这些音频安全地交给 OBS 的媒体来源播放。系统不是自行实现解码器和播放器管线，而是以“配置 + 状态”为中心：`MusicStore` 维护七组音乐资源、当前播放进度和音量；`MusicDirector` 根据节目阶段决定应播放哪个曲目，再把实际的音频加载、停止、淡入淡出、游标定位等指令交给被包装后的 OBS 设备接口；`MusicPreview` 提供与正式曲目隔离的试听通道；协议层 `@mizar/protocol/music` 定义群组、轨道、配置、预览请求和公共运行状态。

这种设计的核心价值是：把“应该播放什么”和“如何驱动 OBS”分开，让自动化规则、人工接管、OBS 手动操作三者能够相互识别，并在中断与恢复过程中避免声音突然静音或重复播放。

## 项目结构

音乐相关源码集中在 `apps/companion/src/music` 目录下，外部类型由 `packages/protocol/src/music.ts` 提供。

```mermaid
graph TB
    Routes["routes.ts<br/>本地算机路由"] --> Director["director.ts<br/>曲目导演"]
    Routes --> Store["store.ts<br/>配置与播放态"]
    Director --> Cues["cues.ts<br/>场景到曲目的映射"]
    Director --> Preview["preview.ts<br/>试听通道"]
    Director --> Device["device.ts<br/>OBS 设备抽象"]
    Store --> Archive["archive.ts<br/>ZIP 包与音频格式验证"]
    Store --> Cues
    Preview --> Cues
    Director --> Failure["failure.ts<br/>错误到故障码"]
    Director --> Mixer["mixer.ts<br/>混音器通道"]
```

**图表来源**
- [routes.ts:1-235](file://apps/companion/src/music/routes.ts#L1-L235)
- [director.ts:1-200](file://apps/companion/src/music/director.ts#L1-L200)
- [store.ts:1-120](file://apps/companion/src/music/store.ts#L1-L120)
- [cues.ts:1-40](file://apps/companion/src/music/cues.ts#L1-L40)
- [archive.ts:1-40](file://apps/companion/src/music/archive.ts#L1-L40)
- [failure.ts:1-29](file://apps/companion/src/music/failure.ts#L1-L29)
- [mixer.ts:1-20](file://packages/protocol/src/mixer.ts#L1-L20)

各模块职责如下：

| 文件 | 职责 |
|---|---|
| `director.ts` | `MusicDirector` 实现自动曲目解析、分层切换、淡入淡出、外部控制探测、手动暂停与恢复、seek、监听同步以及错误归并。 |
| `store.ts` | `MusicStore` 持有持久化的音乐配置、轨道 ID、当前播放记录、全局音量、静音状态、暂停标记和资源位索引。 |
| `archive.ts` | 对传入的 ZIP 进行零文件系统提取校验，验证 `music.json` 清单与实际音频文件的哈希、大小与头部签名。 |
| `cues.ts` | 将节目投影、活跃场景、暂停信息转换为统一 `MusicCue`，并提供结束尾音音量计算与停止等待逻辑。 |
| `device.ts` | 声明 OBS 设备接口、设备提供者、监听模式、媒体状态和混音器控制契约。 |
| `failure.ts` | 将内部错误消息映射为 `MusicFailureCode` 和面向用户的中文化提示。 |
| `monitor-journal.ts` | 在旧版 OBS 枚举常量与现代监听模式之间做兼容转换。 |
| `preview.ts` | `MusicPreview` 实现独立于正式曲目的临时试听，包含令牌、租约、会话限流和混音值确认。 |
| `routes.ts` | Fastify 本地只回环路由，暴露查询、预览、导入、内置加载、配置、播放和修复端点。 |
| `music.ts` | 协议中关于音乐群组、曲目、配置、预览、失败码和公共状态的 Zod schema 及默认值。 |

**章节来源**
- [director.ts:1-200](file://apps/companion/src/music/director.ts#L1-L200)
- [store.ts:1-120](file://apps/companion/src/music/store.ts#L1-L120)
- [archive.ts:1-40](file://apps/companion/src/music/archive.ts#L1-L40)
- [cues.ts:1-40](file://apps/companion/src/music/cues.ts#L1-L40)
- [device.ts:1-58](file://apps/companion/src/music/device.ts#L1-L58)
- [failure.ts:1-29](file://apps/companion/src/music/failure.ts#L1-L29)
- [monitor-journal.ts:1-24](file://apps/companion/src/music/monitor-journal.ts#L1-L24)
- [preview.ts:1-120](file://apps/companion/src/music/preview.ts#L1-L120)
- [routes.ts:1-235](file://apps/companion/src/music/routes.ts#L1-L235)
- [music.ts:1-140](file://packages/protocol/src/music.ts#L1-L140)

## 核心组件

### 七组音乐资源

协议定义了七个固定群组：`waiting`、`tactical`、`technical`、`halftime`、`mapVictory`、`matchVictory`、`opening`。每个群组可包含最多 64 首轨道，并单独配置启用标志、顺序、默认音量、淡入时间与淡出时间。`Mizar` 使用条目标识 `entryId` 来关联同一物理音频文件的多个轨道引用，同时要求全局轨道总数不超过 128，且固定主题群组只允许一首曲目。

| 群组 | 用途 | 播放特征 |
|---|---|---|
| `waiting` | 赛前或空闲等待 | 循环播放 |
| `tactical` | CT 方战术暂停 | 按暂停上下文保留 |
| `technical` | T 方技术暂停 | 按暂停上下文保留 |
| `halftime` | 中场休息 | 非循环 |
| `mapVictory` | 地图胜利 | 非循环，带完成标记 |
| `matchVictory` | 全场胜利 | 非循环 |
| `opening` | 开场引导 | 不通过普通播放 API 触发，由节目 Take 注入 |

群组体积从配置中的 `volume` 出发，再乘以轨道级的 `gain`，最后与主音量相乘，得到每层最终目标增益。

### 资源存储与预加载

`MusicStore` 负责读取或写入 `state.json` 及其运行期快照，并缓存已安装的物理轨道。新增轨道时先做 `audioBytes` 头签校验、创建 256 位 SHA 文件名、写入临时文件，再用原子重命名落盘；Windows 上若目标已被 OBS 占用，会复用同完整性校验结果的同路径文件。归档导入时采用 `readMusicPack`，只解析 ZIP 目录项与解压内容，不做任意文件系统展开，并对压缩方式、长度、循环引用和 CRC 做边界检查。

`prepareBuiltin()` 返回一个共享 Promise，因此内置清单只会解析一次；失败时会清空缓存并抛出异常，使上层可以区分“尚未尝试加载”和“确实加载失败”。

**章节来源**
- [music.ts:1-140](file://packages/protocol/src/music.ts#L1-L140)
- [store.ts:120-260](file://apps/companion/src/music/store.ts#L120-L260)
- [store.ts:380-551](file://apps/companion/src/music/store.ts#L380-L551)
- [archive.ts:1-173](file://apps/companion/src/music/archive.ts#L1-L173)

### 当前曲目与播放态

运行期状态包括：

| 字段 | 含义 |
|---|---|
| `sources.bgm` / `sources.stinger` | OBS 实际使用的媒体来源 UUID |
| `bgm` | 当前背景音乐播放记录，含群组、键、轨道、是否完成、是否挂起、光标与配置版本号 |
| `stinger` | 开场或临时引导音效播放记录 |
| `pause` | 暂停阶段的程序段与唯一 ID |
| `consumed` | 最近 64 个已被消费的 cue 键，用于避免因 RPC 重试或进程重启造成重复曲目 |
| `master`、`muted` | 全局音量与静音 |
| `held`、`holdReason` | 是否处于外部或停止保持态 |
| `monitorPreference` | 用户订阅的监听偏好 |
| `configRevision` | 配置变更版本，驱动控制器重新协商 |

`MusicState` 与运行时派生视图分离后，仅将运行时部分写入 `runtime.json`；当存在外部持久化提供方时，统一配置来自该提供方，而运行态仍由 Companion 本地维护。

**章节来源**
- [store.ts:20-85](file://apps/companion/src/music/store.ts#L20-L85)
- [store.ts:260-420](file://apps/companion/src/music/store.ts#L260-L420)

### 分层模型：bgm 与 stinger

`MusicLayer` 只有 `bgm` 和 `stinger` 两种轨道层：

- `bgm` 承载长周期背景音乐或循环型暂停音效。
- `stinger` 承载短引导或开场事件。

两者分别维护独立的 OBS 来源、音量、静音和监听模式。导演在每次播放轮询前会观察两层现有媒体状态，这样即使 OBS 在外层停掉了非激活层的源，系统也能在不误判为自身停止的情况下正确恢复。

**章节来源**
- [device.ts:1-58](file://apps/companion/src/music/device.ts#L1-L58)
- [director.ts:1-180](file://apps/companion/src/music/director.ts#L1-L180)

### 错误与故障码

`musicFailure` 把底层错误映射为六类代码：

| 故障码 | 典型条件 | 恢复建议 |
|---|---|---|
| `obs_disconnected` | 底层错误消息为 `music_obs_unavailable` | 启动 OBS 并重连 |
| `scene_missing` | 集合未就绪或缺少场景 | 停止输出后检查 Mizar 场景 |
| `source_missing` | `hasSource` 或路径不一致 | 停止输出后重新准备音乐来源 |
| `source_conflict` | OBS 来源身份冲突 | 保留现有来源并核对场景 |
| `load_failed` | 错误消息含 `track`、`file`、`load` | 检查压缩包、轨道哈希与可用路径 |
| `playback_failed` | 其他未匹配错误 | 查看诊断日志并检查来源一致性 |

**章节来源**
- [failure.ts:1-29](file://apps/companion/src/music/failure.ts#L1-L29)

## 架构总览

下图展示用户命令、节目阶段、内部控制器、预览通道与 OBS 之间的协作关系。

```mermaid
sequenceDiagram
    participant Operator as "算机界面"
    participant Routes as "music/routes.ts"
    participant Store as "MusicStore"
    participant Director as "MusicDirector"
    participant Cues as "cues.ts"
    participant Preview as "MusicPreview"
    participant Obs as "MusicDevice(OBS)"

    Operator->>Routes: POST operator/music/action
    Routes->>Store: configure / volume / import
    Store-->>Routes: state and config
    Routes->>Director: manualPlay / command / previewRequest
    Director->>Director: resetPlaybackIntent
    Director->>Cues: resolveEffectiveBgmCue
    Cues-->>Director: MusicCue
    Director->>Preview: programPriority
    Preview-->>Director: previewOwned
    Director->>Obs: prepareResources
    Director->>Obs: setMediaCursor / loadMedia / controlMedia
    Director->>Obs: setVolume / setMute
    Observer->>Director: tick 或 reconciliation
    Director->>Obs: mediaStatus / volume / mute / monitorMode
    Director-->>Routes: status 和连接状态
```

**图表来源**
- [routes.ts:20-235](file://apps/companion/src/music/routes.ts#L20-L235)
- [director.ts:500-700](file://apps/companion/src/music/director.ts#L500-L700)
- [director.ts:950-1200](file://apps/companion/src/music/director.ts#L950-L1200)
- [cues.ts:40-149](file://apps/companion/src/music/cues.ts#L40-L149)
- [preview.ts:120-260](file://apps/companion/src/music/preview.ts#L120-L260)
- [device.ts:1-58](file://apps/companion/src/music/device.ts#L1-L58)

整体控制流分为三层：

1. **协议与路由层**  
   `routes.ts` 只做来源策略、参数校验和错误归一化。真正的业务决策不在浏览器可直接触碰的 HTTP 处理器中，而是转发给 `MusicDirector` 和 `MusicStore`。

2. **编排层**  
   `MusicDirector` 维护 `generation`、`commandRevision`、`epoch`、`desiredKey` 和 `activeWork`，确保新的节目片段、新命令或外部 OBS 控制不会覆盖正在执行的旧工作。淡入淡出状态集中保存在 `fades` 映射中，按轨道层分别维护起止时间。

3. **执行层**  
   实际媒体操作通过 `MusicDevice` 接口发送。`MusicDeviceProvider.session` 会在闭合同一的上下文中执行一系列调用，并以 epoch 和 collection revision 检测外部设备集合变化。

## 关键流程与调用示例

### play(trackId) 的完整语义

虽然用户通常不会直接调用 TypeScript 函数，但等效的调用入口是：

1. 前端通过 `/operator/music` 提交 `{ action: "play", group, trackId }`。
2. 路由校验群组与轨道标识后调用 `director.manualPlay(group, trackId)`。
3. `manualPlay` 校验配置中存在且唯一匹配的轨道，清除已完成的暂存状态，进入“外部保持”，并建立只影响 BGM 层的恢复集合。
4. `queueTick` 进入常规回放协调循环。
5. 协调过程先求取 `resolveEffectiveBgmCue`，然后比较当前 `status.playback`、暂停标记、消费列表和配置启停标志。
6. 若需要开始新播放，`startLayerPlayback` 先把音量设为 0，`restart` 媒体，等待游标稳定后再写入目标音量，从而形成起始淡入。
7. 如果 OOS 在队列中发生文件替换，读源校验会把当前操作切换到“未知控制”保护路径。

```mermaid
flowchart TD
    PlayInput["输入: group 与 trackId"] --> Validate["校验轨道是否存在且唯一"]
    Validate --> Valid{"有效?"}
    Valid -->|否| Reject["拒绝并上报 music_track_invalid"]
    Valid -->|是| Hold["设置外部保持与预览取消"]
    Hold --> Queue["进入 queueWork 排队执行"]
    Queue --> Resolve["解析目标 MusicCue"]
    Resolve --> Compare{"与当前 bgm 相同?"}
    Compare -->|是| Observe["观察现有 OBS 媒体状态"]
    Compare -->|否| Start["重启媒体并从 0 增益淡入"]
    Start --> Fade["维持 fades[layer] 直至目标音量"]
    Observe --> Match{"来源一致?"}
    Match -->|是| Continue["继续原播放"]
    Match -->|否| Unknown["进入未知控制并观察"]
    Fade --> Status["更新 status.cursorMs 与 playback"]
    Continue --> Status
    Unknown --> Status
    Status --> End(["返回 connected 或待确认"])
```

**图表来源**
- [routes.ts:60-155](file://apps/companion/src/music/routes.ts#L60-L155)
- [director.ts:500-590](file://apps/companion/src/music/director.ts#L500-L590)
- [director.ts:590-700](file://apps/companion/src/music/director.ts#L590-L700)
- [cues.ts:70-149](file://apps/companion/src/music/cues.ts#L70-L149)

### pauseAll() 与 resume()

系统中没有单一的 `pauseAll()` 方法，但它可通过两种方式表达：

| 意图 | 实际机制 | 对应 API 位置 |
|---|---|---|
| 停止所有自动播放并进入暂停挂起 | `director.command("stop")` 会将 BGM 和 stinger 停止，并把 `held` 设置为 `stop` | `director.ts` 的 `command` |
| 暂停 BGM 但不中断自动曲目调度 | `director.manualPause(true)` 只对经过验证的 BGM 层执行 pause，并记录 `pausedAt` | `director.ts` 的 `manualPause` |
| 恢复自动播放 | `director.command("resume")` 恢复 `external` 保持，重新进入调度循环 | `director.ts` 的 `command` |
| 取消暂停并保持当前轨道 | 再次调用 `manualPause(false)` 或使用 `next` 跳过 | `director.ts` 的 `manualPause` 与 `command` |

`resume` 的关键行为是先把当前未完成 BGM 的 `suspended` 标记置为 `true`，随后只在真正重新连接成功后恢复对应的轨道层。这样可以在跨场景或 OBS 集合刷新后避免立刻重播。

**章节来源**
- [director.ts:500-590](file://apps/companion/src/music/director.ts#L500-L590)
- [store.ts:480-520](file://apps/companion/src/music/store.ts#L480-L520)
- [routes.ts:120-180](file://apps/companion/src/music/routes.ts#L120-L180)

### 与 Opening、Live、Halftime、FinalRound 的绑定关系

歌曲本身不直接判断字符串 `Opening/Live/Halftime/FinalRound`；这些场景是通过 `ProgramSceneController` 提供的节目投影推送到 `MusicDirector.tick` 和 `reconcilePlayback` 的。`cues.ts` 中的映射逻辑把 `phase` 与活跃 scene 翻译为具体群组：

| 节目阶段 | 活跃场景 | 目标群组 |
|---|---|---|
| `postmatch` | `map_result` 或 `match_result` | `matchVictory` |
| `intermap` | `map_result` 或 `intermap` | `mapVictory` |
| `halftime`、`overtime_break` | 任一 | `halftime` |
| `gameplay` | 比赛进行中 | `technical` 或 `tactical`，具体取决于暂停类型 |
| 暂停期间 | `paused`、`timeout_ct`、`timeout_t` | 依据历史播放保留上一类暂停音效 |
| 其他生产阶段 | 非游戏内比赛数据 | `waiting` |

此外，`resolveRetainedStingerCue` 在比赛阶段、非人工接管、未被外部锁定且仍处于开启声效范围时，允许 stinger 残留而不立即丢弃。

**章节来源**
- [cues.ts:40-149](file://apps/companion/src/music/cues.ts#L40-L149)
- [director.ts:950-1200](file://apps/companion/src/music/director.ts#L950-L1200)

### 节目进行中安全中断与恢复

系统采用多重防抖与观测策略防止声音突兀：

1. **停止等待**  
   `stopMediaAndWait` 发送 stop 后轮询 OBS 媒体状态，最多尝试 10 次、每次间隔 50 毫秒。任何一步都被取消标志阻止，避免向已过期会话写入。

2. **尾部淡出**  
   `tailVolume` 结合轨道 `endMs`、OBS 报告 `durationMs` 和剩余光标，把音量平滑降至 0。淡出时间默认为群组的 `fadeOutMs`，上限 10 秒。

3. **显式渐变**  
   `computedLayerGain` 根据 `fades[layer].from` 和 `to` 插值目标增益；当播放重新开始或 seek 后删除渐变对象，以避免旧渐变影响新状态。

4. **外部控制保护**  
   如果 OBS 中出现未经本控制器发起的播放、暂停或音量漂移达到阈值，`yieldToObsControl` 会把系统切换到“未知控制”保护模式，并对外显示需人工核对的消息。

5. **漂移计数**  
   单次轻微漂移不立即放弃自动播放，而是用 `externalDriftCounts` 与 `driftTick` 累计至少两次异常，降低网络抖动造成的误切。

```mermaid
flowchart TD
    Start["外部状态到达"] --> CheckHeld{"是受控层或恢复层?"}
    CheckHeld -->|是| Accept["接受状态并清除漂移计数"]
    CheckHeld -->|否| CheckFinished{"保存记录已完成或挂起?"}
    CheckFinished -->|是| ClearExpected["清除期望停止标记"]
    CheckFinished -->|否| Determine["判断是否为明确外部干预"]
    Determine --> Explicit{"明确外部?"}
    Explicit -->|是| Yield["切换至外部控制保护"]
    Explicit -->|否| Transient{"瞬时漂移?"}
    Transient -->|否| Ignore["忽略"]
    Transient -->|是| Count["递增漂移计数"]
    Count --> Threshold{"达到阈值?"}
    Threshold -->|是| Yield
    Threshold -->|否| Ignore
```

**图表来源**
- [director.ts:1200-1400](file://apps/companion/src/music/director.ts#L1200-L1400)
- [cues.ts:90-149](file://apps/companion/src/music/cues.ts#L90-L149)

### 音量控制与 Seek

`seek` 会先校验目标播放记录的 key、是否完成、是否挂起，以及当前 OBS 媒体状态必须是 playing 或 paused。找到合法游标后，先写媒体游标，再重新计算尾部淡出音量并写入目标 gain。`setMixer` 不仅更新主音量，还会读取 OBS 源音量与静音状态，并使用 `prepareMixer`、`confirmMixer` 保证混合器变更可确认；对于 WASAPI 监听无法响应源静音的情况，系统优先应用等价增益。

**章节来源**
- [director.ts:700-850](file://apps/companion/src/music/director.ts#L700-L850)
- [director.ts:850-940](file://apps/companion/src/music/director.ts#L850-L940)

### 混音与 OBS 音频源协同

`MusicDevice` 是音乐子系统与 OBS 的边界。它的 `mediaFile`、`volume`、`mute`、`controlMedia`、`setMediaCursor`、`loadMedia`、`setVolume`、`setMonitorMode` 等方法均封装了统一的 sourceId，使 `MusicDirector` 不必关心具体 OBS 连接实现。OBS 媒体源的来源名称与 UUID 则通过 `store.state.sources` 与 `hasSource` 双向校验。

`MusicDeviceProvider` 提供了 `session` 生命周期，使多次 OOS 读写可被同一个关闭守卫、epoch 和集合版本号约束。`outputsStopped()` 则帮助系统在输出关闭期间快速进入 idle，避免无意义轮询。

协议中还定义了名为 `music` 的混音器通道；`MixMixerControl` 的 `mixerStatus` 与 `setMixer` 向节目侧公开全局音乐通道的音量、静音与控制可用性。

```mermaid
classDiagram
    class MusicStore {
        +ready boolean
        +failure boolean
        +automaticEnabled boolean
        +state MusicState
        +update(change) void
        +configure(config) void
        +hold(held, reason) void
        +import(zip) void
        +consume(key) void
        +commitSourceReplacement(layer, change) void
        +trackPath(id) string
    }

    class MusicDirector {
        -generation number
        -commandRevision number
        -fades Map
        -expectedStops Map
        -appliedVolumes Map
        +prepare(valid, session) void
        +command(action) void
        +manualPlay(group, trackId, entryId) void
        +manualPause(paused) void
        +seek(cursorMs, playbackId) void
        +monitor(enabled) void
        +opening(key, track) void
        +mixerStatus() void
        +setMixer(volume, muted) boolean
        +previewRequest(request) void
    }

    class MusicDevice {
        +mediaStatus(source) MediaStatus
        +volume(source) number
        +mute(source) boolean
        +controlMedia(source) void
        +setVolume(source) void
        +setMute(source) void
        +setMediaCursor(source) void
        +monitorMode(source) Mode
    }

    class MusicPreview {
        +submit(request) void
        +cancel(reason) void
        +programPriority() void
        +mixerVolume(uuid) number
    }

    MusicDirector --> MusicStore : "读取配置与播放记录"
    MusicDirector --> MusicDevice : "驱动媒体与音量"
    MusicDirector --> MusicPreview : "协调临时试听"
    MusicDirector --> MusicDeviceProvider : "获取 session"
```

**图表来源**
- [store.ts:100-551](file://apps/companion/src/music/store.ts#L100-L551)
- [director.ts:1-200](file://apps/companion/src/music/director.ts#L1-L200)
- [director.ts:500-940](file://apps/companion/src/music/director.ts#L500-L940)
- [device.ts:1-58](file://apps/companion/src/music/device.ts#L1-L58)
- [preview.ts:1-120](file://apps/companion/src/music/preview.ts#L1-L120)

## 依赖关系分析

```mermaid
graph LR
    Protocol["protocol/music.ts"] --> Store
    Protocol --> Routes
    Protocol --> Director
    Store --> Archive
    Store --> Cues
    Director --> Cues
    Director --> Preview
    Director --> Failure
    Director --> Route["routes.ts"]
    Preview --> Cues
    Preview --> Store
    MonitorJournal["monitor-journal.ts"] --> Director
    MixerChannel["protocol/mixer.ts"] --> Director
```

**图表来源**
- [music.ts:1-140](file://packages/protocol/src/music.ts#L1-L140)
- [store.ts:1-20](file://apps/companion/src/music/store.ts#L1-L20)
- [director.ts:1-40](file://apps/companion/src/music/director.ts#L1-L40)
- [routes.ts:1-20](file://apps/companion/src/music/routes.ts#L1-L20)
- [preview.ts:1-15](file://apps/companion/src/music/preview.ts#L1-L15)
- [monitor-journal.ts:1-24](file://apps/companion/src/music/monitor-journal.ts#L1-L24)
- [mixer.ts:1-20](file://packages/protocol/src/mixer.ts#L1-L20)

主要依赖特征如下：

| 依赖方向 | 特点 |
|---|---|
| 协议 → 实现 | `@mizar/protocol/music` 仅描述数据结构与合法性，不含具体播放实现，耦合面窄。 |
| 控制器 → 存储 | `MusicDirector` 通过 `MusicStore` 获得配置、播放记录和变更队列，不直接写文件系统。 |
| 控制器 → 设备 | 所有 OBS 动作都经过 `MusicDevice` 接口，便于测试与双后端实现。 |
| 预览 → 控制器 | `MusicPreview` 只通过 `store.previewEvent` 与导演交换诊断，不反向持有播放锁。 |
| 导入 → 归档 | `MusicStore.import` 先完整校验 ZIP 与清单，再安装轨道并一次性提交配置。 |

由于 `resolveEffectiveBgmCue` 使用了已消费键数组，配置变更后旧的 `key` 不能无限期重放。`consumed` 有 64 条上限，避免长期增长，并通过 `configRevision` 与 `configRevision` 不匹配时的回放重建保证一致性。

**章节来源**
- [director.ts:950-1200](file://apps/companion/src/music/director.ts#L950-L1200)
- [store.ts:420-520](file://apps/companion/src/music/store.ts#L420-L520)
- [cues.ts:110-149](file://apps/companion/src/music/cues.ts#L110-L149)

## 性能与资源管理

### 大量音频实例的风险

一个合理的节目中可能存放上百首音频，但实际在内存或磁盘上的实例数应当有限。系统的限制包括：

- ZIP 打包最大 128MB，单个音频最大 32MB。
- 每组群组最多 64 首轨道。
- 全局轨道数量上限 128。
- 已消费记录最多 64 条。
- 轨道路径元信息缓存最多 128 项，超出后进先出移除。
- 预览并发请求最多 256 条，超过即拒绝。

这些限制并不能完全替代磁盘占用审计。大型音乐包仍然会占满 `$tracks` 目录中的音频文件和较小的 JSON 配置，而 `MusicStore` 并不主动清理不再被任何群组引用的轨道。

**优化建议：**

1. 使用打包前的音频裁剪，避免整首长录音作为 `waiting`。
2. 尽量复用同一物理文件，通过不同 `startMs` 与 `endMs` 创建不同轨道。
3. 定期审核 `MusicStore` 配置中的 `id` 列表，删除不再引用的轨道。
4. 避免为相同用途存放多种格式的高保真副本。
5. 关注 Windows 下 OBS 对媒体文件句柄的占用行为，避免频繁覆盖同路径文件。
6. 不要依赖 `state.json` 作为完整资产清单；真正的轨道清单应来自导入包的 manifest 或导出配置。

### 轮询成本

调度轮询根据当前情况选择 5000ms、250ms 或 100ms：

- 有故障时使用 5 秒，减少无效错误风暴。
- 正在淡入淡出或预览忙碌时使用 100ms，保证渐变平滑。
- 正常稳态媒体使用 250ms，降低持续 I/O 和 remote call。

淡入淡出的渐进插值基于本地时间差除以目标毫秒数，不依赖高频定时任务驱动动画，因此 CPU 开销与 UI 帧率解耦。

### 预览通道隔离

`MusicPreview` 不写入正式 `MusicState.bgm` 或 `stinger`，也不消耗 cue；它通过 owner、token、operation 和 deadline 管理并发，并用 3 秒租约与 15 秒绝对截止时间保证临时会话不会长期占据 stinger。试听完成后才恢复正式通道优先级。这是防止“用户只是试听，却导致节目曲目意外切换”的关键设计。

**章节来源**
- [music.ts:1-20](file://packages/protocol/src/music.ts#L1-L20)
- [store.ts:500-551](file://apps/companion/src/music/store.ts#L500-L551)
- [director.ts:950-1010](file://apps/companion/src/music/director.ts#L950-L1010)
- [preview.ts:100-220](file://apps/companion/src/music/preview.ts#L100-L220)

## 故障恢复与排错

### 无法找到音频文件

当文件损坏、哈希不一致、符号链接、硬链数不为 1、大小超限、扩展名非法、或 ZIP 引用了不存在的清单路径时，都会回到 `music_track_invalid`、`music_archive_invalid` 或 `music_state_invalid` 分支。

处理顺序如下：

1. 导入时对 ZIP 做严格白名单、目录越界、CRC、方法和属性检查。
2. 安装轨道前先尝试查找已存在同名 SHA 文件，命中则直接复用，避免重复写入。
3. 新文件先写入 `tmp-*`，成功后再 `rename` 到最终 `tracks/<sha>.<ext>`。
4. 如果 rename 时遇到 `EEXIST` 或 `EPERM`，退回去查询已经存在的完整文件。
5. 旧 `.damaged-*` 后缀的文件在下次 `loadState` 中被清理。
6. 运行时路径访问会重新进行扩展名、文件大小和字节级音频头检查，防止播放阶段绕过初始化校验。

`MusicDirector` 检测到 BGM 源路径不匹配后，可选择先暂停进入未知控制保护，而不是直接替换正在运行的媒体，从而避免出现半截切换。

**章节来源**
- [store.ts:140-210](file://apps/companion/src/music/store.ts#L140-L210)
- [store.ts:380-480](file://apps/companion/src/music/store.ts#L380-L480)
- [archive.ts:20-173](file://apps/companion/src/music/archive.ts#L20-L173)
- [director.ts:250-330](file://apps/companion/src/music/director.ts#L250-L330)

### 解码失败与 OBS 负载问题

若 OBS 媒体源返回 error、stopped、ended、empty 或 unknown 状态，系统会通过 `isStoppedMediaState` 和 `observedPlayback` 转换为稳定的 `MusicStatus.playback`。当停止未能在约定次数内确认时，`stopMediaAndWait` 向上抛出，随后 `reconcilePlayback` 把它转为 `playback_failed` 或 `load_failed`，并更新 `connection`、`message`、`cursorMs`、`durationMs` 和 `monitor`。

此时不应强制继续播放；更安全的方式是：

1. 暂停节目输出。
2. 检查 OBS 场景中音乐来源是否仍指向原始文件或仍在转码队列中。
3. 重新走 `store.load()` 或 `/operator/music/import`。
4. 若来源已被删除，停止输出后重建 Mizar 音乐场景。
5. 通过本地路由 `/local/v1/music` 对比当前 `storage.ready`、`storage.failed` 和 `status.failure`。

**章节来源**
- [cues.ts:90-110](file://apps/companion/src/music/cues.ts#L90-L110)
- [director.ts:1200-1310](file://apps/companion/src/music/director.ts#L1200-L1310)
- [routes.ts:15-45](file://apps/companion/src/music/routes.ts#L15-L45)
- [failure.ts:1-29](file://apps/companion/src/music/failure.ts#L1-L29)

### 常见排错清单

| 现象 | 重点检查 | 推荐动作 |
|---|---|---|
| 所有音乐变为 `unavailable` | `store.failure` 与 `store.ready` | 重新执行 `load()`，排除损坏状态文件 |
| 曲目卡在 `unknown` | `connection` 和 `status.message` | 检查 OBS 控制连接与 `hasSource` |
| 声音突然静音 | 外部控制保护和 `music_monitor_unconfirmed` | 核对 OBS 中手动暂停、静音或媒体来源更改 |
| 开机后配置丢失 | `state.json` 与 `runtime.json` 大小和结构 | 检查 JSON 合法性及 `safePath` 安全检查 |
| 试听无声音或频道繁忙 | `MusicPreview` 租约、deadline、operation 和 token | 先停止现有试听，再发 start；避免过期请求 |
| seek 无效 | `playbackId`、`cursorMs`、`track.startMs/endMs` | 确保仍在播放或暂停状态，且游标落在有效区间 |

**章节来源**
- [director.ts:500-700](file://apps/companion/src/music/director.ts#L500-L700)
- [director.ts:850-940](file://apps/companion/src/music/director.ts#L850-L940)
- [preview.ts:1-200](file://apps/companion/src/music/preview.ts#L1-L200)
- [store.ts:100-210](file://apps/companion/src/music/store.ts#L100-L210)

## 结论

Program Music 子系统的重点不在于自己实现解码器，而在于把七组曲目、当前播放记录、全局音量、暂停与外部控制意图整合成一份可预测的状态机。`MusicStore` 保存资源清单和播放态，`MusicDirector` 把节目场景翻译成曲目、淡入淡出和轨道层操作，再由 `MusicDevice` 抽象统一下发到 OBS。

对于现场节目而言，最关键的三个特性是：

1. **幂等的曲目决策**：通过 `configRevision`、`consumed`、`key` 和 `entryId` 共同保证重试、换配置和跨进程重启不重复播放。
2. **安全中断与恢复**：`stopMediaAndWait`、`tailVolume`、fade 插值和外部控制探测共同避免断麦、爆音和误判。
3. **试听与正式通道隔离**：`MusicPreview` 使用租约、时限、会话限流和优先级回调，避免用户试听覆盖正在进行或人工接管的节目曲目。

维护和扩展时应遵循以下原则：不把裸音频文件名作为播放键，不在路由层做业务决策，所有 OOS 写入都要配合 epoch、valid 标志和回复确认，并为失败路径留下可供操作员观察的诊断信息。