# Web 工作台界面

<cite>
**本文引用的文件**
- [index.html](file://apps/web/index.html)
- [main.tsx](file://apps/web/src/main.tsx)
- [App.tsx](file://apps/web/src/App.tsx)
- [vite.config.ts](file://apps/web/vite.config.ts)
- [package.json](file://apps/web/package.json)
- [OperatorShell.tsx](file://apps/web/src/operator/OperatorShell.tsx)
- [HudConsolePage.tsx](file://apps/web/src/operator/HudConsolePage.tsx)
- [HudCanvasPreview.tsx](file://apps/web/src/operator/HudCanvasPreview.tsx)
- [hud-canvas-geometry.ts](file://apps/web/src/operator/hud-canvas-geometry.ts)
- [HudPresetFiles.tsx](file://apps/web/src/operator/HudPresetFiles.tsx)
- [RivalHubSyncControls.tsx](file://apps/web/src/operator/RivalHubSyncControls.tsx)
- [replay-fixture.ts](file://apps/web/src/operator/replay-fixture.ts)
- [hud-console-state.ts](file://apps/web/src/operator/hud-console-state.ts)
- [WorkspacePage.tsx](file://apps/web/src/workspace/WorkspacePage.tsx)
- [main.ts](file://apps/web/.storybook/main.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能与构建](#性能与构建)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

Mizar Web 工作台是一个基于 React 19 和 Vite 的本地广播制作界面。它不直接实现赛事逻辑，而是通过实时通道连接后端 Companion，把比赛、节目、BP、HUD、RivalHub 等状态同步到浏览器页面中。`index.html` 提供 `root` 容器，`main.tsx` 挂载应用壳，`App.tsx` 再根据当前路径判定并懒加载具体业务页面。工作区负责四区布局：预览、回看、左侧面板与底部 Dock；操作台则承载 HUD 控制台和 RivalHub 面板。

本文将按页面域梳理路由来源、状态来源及协议绑定关系，说明 Operator 页面的 HUD 画布、预设文件、Widget 检视器和 RivalHub 同步控制如何与后端通信，并总结调试方式、常见问题和优化建议。

## 项目结构

Web 应用位于 `apps/web`，核心入口是 `index.html`、`main.tsx` 和 `App.tsx`。Vite 在开发模式下监听端口 `4173`，并通过 `scripts/web-installer` 与产物校验脚本配合构建。Storybook 使用 `@storybook/react-vite` 和独立的 `.storybook/vite.config.ts`，默认关闭公共资源目录以便运行 UI 单元测试。

```mermaid
flowchart TD
    Html["HTML 根节点"] --> Main["React 根节点"]
    Main --> Strict["React StrictMode"]
    Strict --> Suspense["Suspense 懒加载容器"]
    Suspense --> App["页面路由与判断"]
    App --> Preparation["赛前资料页"]
    App --> Bp["禁用选出页"]
    App --> Program["节目与场景页"]
    App --> Workspace["工作区四区页面"]
    App --> Operator["操作台外壳"]
```

**图示来源**
- [index.html:1-14](file://apps/web/index.html#L1-L14)
- [main.tsx:1-31](file://apps/web/src/main.tsx#L1-L31)
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

`index.html` 声明中文语言、视口、图标，并在 body 中放置 `root` DOM 节点。`main.tsx` 执行以下步骤：

| 步骤 | 作用 |
|---|---|
| 导入设计令牌与字体样式 | 注入基础排版和设计 Token |
| 检查 `root` 元素 | 缺失时立即抛出错误，便于早期失败 |
| 安装控制日志与性能日志 | 打开调试信息收集 |
| 创建 React 根节点 | 使用 `createRoot` 挂载 |
| 包裹 `StrictMode` 与 `Suspense` | 启用严格模式并提供懒加载后备态 |
| 渲染 `App` | 由 `App.tsx` 决定最终页面 |

Storybook 的配置只注册 UI 和 Pattern Story，并将 `publicDir` 设为 `false`，避免在生产回放 API、CS2 资源和 Companion 不可用环境中中断启动。

**小节来源**
- [index.html:1-14](file://apps/web/index.html#L1-L14)
- [main.tsx:1-31](file://apps/web/src/main.tsx#L1-L31)
- [package.json:1-42](file://apps/web/package.json#L1-L42)
- [main.ts:1-14](file://apps/web/.storybook/main.ts#L1-L14)

## 核心组件

### 页面路由与懒加载

`App.tsx` 不是传统路由器，而是集中式路径调度器。它读取 `window.location.pathname`，按确定性顺序匹配资源库、赛前资料、视觉 Fixture、紧凑 BP、工作区四个分区、统计插入、节目场景、调试控制台和 HUD 控制台。所有页面均通过 `lazy()` 动态导入，仅在实际访问时进入对应模块。

路径分类如下：

| 路径类别 | 关键逻辑 | 返回组件 |
|---|---|---|
| 工具集 | `/packages` | 资源库页面 |
| 赛前资料 | `PREPARATION_PATHS` 集合 | 赛前资料页 |
| 雷达视觉 Fixture | `/__visual/radar/*`，需开发模式且启用环境变量 | 雷达视觉 Fixture 页 |
| 节目视觉 Fixture | `/__visual/program` 前缀，需开发模式且启用环境变量 | 节目视觉 Fixture 页或未找到提示 |
| 紧凑 BP | `/matches#match-bp` | BP 页 |
| 工作区预览 | 预览区工具路径 | 工作区预览 |
| 游戏截图工具 | 图片工具路径 | 游戏截图工具 |
| 连接对话框 | 匹配连接工具路径 | 连接对话框 |
| 工作区回看 | 回看区工具路径 | 工作区回看 |
| 工作区左侧 | 左侧区工具路径 | 工作区左侧 |
| 工作区底部 Dock | Dock 区工具路径 | 工作区底部 |
| 统计数据插入 | 公开节目统计路径 | 统计数据插入页 |
| BP 场景 | 节目场景判定为 BP | BP 页 |
| 游戏玩法场景 | 带 `preview=1` 查询串时用场景单页，否则使用节目路由 | 节目场景页或节目路由 |
| 其他节目场景 | 按场景 ID 解析 | 节目场景页 |
| 旧版 BP 链接 | 历史 BP 路径 | 跳转至比赛资料 |
| 调试控制台 | 调试工具路径 | 调试页 |
| HUD 控制台 | HUD 工具路径 | HUD 控制台 |
| 未识别路径 | 空 `active` 值传入外壳 | 未找到提示 |

```mermaid
flowchart TD
    Entry["读取地址路径"] --> Tool{"是否资源库路径"}
    Tool -->|是| Resource["资源库页面"]
    Tool -->|否| Prep{"是否赛前资料路径"}
    Prep -->|是| PrepPage["赛前资料页"]
    Prep -->|否| VisualRadar{"是否雷达视觉Fixture"}
    VisualRadar -->|是| RadarFixture["雷达视觉Fixture页"]
    VisualRadar -->|否| VisualProgram{"是否节目视觉路径"}
    VisualProgram -->|是| ProgramFixture["节目视觉Fixture页或未找到"]
    VisualProgram -->|否| CompactBp{"是否紧凑BP"}
    CompactBp -->|是| BpPage["BP页面"]
    CompactBp -->|否| WorkspaceMatch["工作区四区匹配"]
    WorkspaceMatch --> ProgramScene["节目场景判定"]
    ProgramScene --> OpConsole{"是否HUD控制台"}
    OpConsole -->|是| Huds["HUD控制台"]
    OpConsole -->|否| NotFound["未找到页面"]
```

**图示来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

### 操作台外壳

`OperatorShell` 为非全功能页面提供侧边导航、品牌标识、更新状态供应者和主内容槽。当 `App.tsx` 落入 404 分支时，也会使用空 `active` 值的 `OperatorShell`，保证用户仍然能回到准备中心。

外壳负责：

- 提供无障碍“跳到主要内容”跳链。
- 展示本场、比赛库、资源管理、HUD 与画面、设置导航项。
- 向子树注入 `UpdateStatusProvider`。
- 保留一个 `SessionContext`，使子页面可以接入会话能力。
- 将 `children` 渲染在 `product-page` 区域内。

侧边栏中的“有可用更新”徽标来源于 `useUpdateStatus` 反馈的 MulNX 检查结果。

**小节来源**
- [OperatorShell.tsx:1-122](file://apps/web/src/operator/OperatorShell.tsx#L1-L122)

## 架构总览

Web 工作台采用三层协作：

1. **适配层**：`main.tsx` 完成环境初始化、日志安装和 React 根挂载。
2. **路由层**：`App.tsx` 做路径判断与懒加载。
3. **域页面层**：Preparation、BP、Program、Workspace、Operator 各自维护界面与领域状态。
4. **数据层**：`protocol`、`core`、`realtime`、`preparation/client`、`workspace/client` 等提供订阅、命令与协议类型。

```mermaid
graph TB
    Main["main.tsx"] --> App["App.tsx"]
    App --> Preparation["Preparation 页面"]
    App --> Bp["BP 页面"]
    App --> Program["Program 页面"]
    App --> Workspace["Workspace 四区页面"]
    App --> HudConsole["HUD 控制台"]
    Workspace --> Protocol["protocol 类型"]
    Workspace --> Core["core 快照模型"]
    Workspace --> Realtime["local channel 实时订阅"]
    HudConsole --> ProgramChannel["节目实时通道"]
    HudConsole --> RadarChannel["雷达实时通道"]
    HudConsole --> Drafts["HUD 编辑器草稿"]
    Workspace --> ObsClient["OBS 与编排客户端"]
    Workspace --> RivalHub["RivalHub 同步"]
```

**图示来源**
- [main.tsx:1-31](file://apps/web/src/main.tsx#L1-L31)
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)
- [HudConsolePage.tsx:1-200](file://apps/web/src/operator/HudConsolePage.tsx#L1-L200)

## 详细组件分析

### 赛前资料页面

赛前资料路由由 `PREPARATION_PATHS` 命中，并由 `PreparationPage` 动态加载。该页面承担观众席位选择、比赛上下文、音频、音乐、OBS、平台、系列进度和更新检查等任务。它与 `OperatorShell` 不同，一般作为独立全屏流程出现，但在桌面端也可通过外壳导航跳转到 `matches`。

赛前资料的核心契约是：

- 从实时通道拉取 `operator`、`program`、`radar` 等快照。
- 通过 `/local/v1/match-document` 与 `/local/v1/rivalhub-connection` 获取选手阵容和站点赛事状态。
- 对 RivalHub 权威场景进行特殊提示、刷新与确认加载。

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [OperatorShell.tsx:1-122](file://apps/web/src/operator/OperatorShell.tsx#L1-L122)

### BP 页面

BP 支持两种入口：

- 紧凑形式：`PUBLIC_PROGRAM_PATHS.compactBp`，以 `/matches#match-bp` 形式进入，传给 `BpPage` 的 `compact` 标记。
- 场景形式：`programSceneForPath` 判定场景为 `bp`。

BP 的状态通常来自 `@mizar/protocol/bp` 及其相关客户端，并通过 `useBpSession` 或 workspace BP 工作区接入。其职责是维护禁选、候选池和选中序列。

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

### Program 页面

节目路由用于展示完整节目视图和特定节目场景。普通节目场景走 `ProgramRoute`；当 `preview=1` 时走 `ProgramScenePage`，便于隔离某个场景。Fixture 测试页面则被 `/__visual/program/*` 拦截，并且要求开发环境和 `VITE_VISUAL_FIXTURES=1`。

Protocol 端通过 `program-scene` 函数把 URL 映射到场景对象，从而让 `App.tsx` 无需硬编码全部节目场景。若 fixture 参数缺失，会渲染 `ProgramVisualFixtureNotFound`。

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

### 工作区四区契约

工作区由 `WorkspacePreview`、`WorkspaceReview`、`WorkspaceLeft`、`WorkspaceDock` 四个懒加载导出共享同一个 `WorkspacePage`。它们分别对应预览、回看、左侧面板和 Dock 区域，由 `LOCAL_TOOL_PATHS.workspace*` 分派。

`WorkspacePage` 的数据契约包含以下几个重点：

| 关注点 | 数据来源 | 消费方式 |
|---|---|---|
| 操作员与比赛上下文 | `OperatorPayload` | 通过 `useLocalRead` 与协议类型消费 |
| 节目快照 | `ProgramSnapshot` | 通过实时通道 `client.subscribe`、`getSnapshot` |
| 地图阵容 | `ContextEnvelope<MatchDocumentV1>` | 只在 `rosterAuthority === 'rivalhub'` 时读取 `/local/v1/match-document` |
| RivalHub 连接 | `LiveRosterConnection & SyncHealth` | 每 3000 毫秒轮询 `/local/v1/rivalhub-connection` |
| OBS 输出与状态 | `obs-client` | 驱动 `ObsOutputControls` |
| 编播状态 | `orchestration/orchestrationView` | 驱动切换、摄像机与状态提示 |
| 雷达资产 | `useRadarViewSource` | 驱动雷达绘制 |
| BP 工作区 | `bp/client` | 展示待确认站点版本、切换 BP 源 |
| 桌面窗口调用 | `desktopInvoke` | 打开主窗口、诊断工具 |
| 生产动作 | `productionAction`、`command` | 发送长命令和本地命令 |

工作区使用 `useSyncExternalStore` 订阅 `client.getSnapshot`，确保快照不会因 React 并发更新产生不一致；同时用 `workspaceCurrentPov`、`workspaceMatchScore`、`workspaceIssues`、`workspaceLiveRosterAlert` 等模型函数从快照中提取高层语义。

```mermaid
sequenceDiagram
    participant Shell as "OperatorShell"
    participant Page as "WorkspacePage"
    participant Local as "本地频道订阅"
    participant Read as "useLocalRead"
    participant Model as "工作区模型"
    Shell->>Page: "渲染页面子树"
    Page->>Local: "订阅 program 快照"
    Local-->>Page: "current 与 state"
    Page->>Read: "读取 match-document"
    Read-->>Page: "阵容文档"
    Page->>Model: "计算比分、视角、问题、阵容警报"
    Model-->>Page: "展示决策结果"
    Page->>Local: "发起 OBS 准备或生产命令"
    Local-->>Page: "更新后重新渲染"
```

**图示来源**
- [OperatorShell.tsx:1-122](file://apps/web/src/operator/OperatorShell.tsx#L1-L122)
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)

### Operator：HUD 控制台

HUD 控制台是 Operator 的核心。它负责编辑 HUD 预设、布局和主题，选择预览帧，渲染画布，并把草稿提交给后端或通过固定 Fixture 进行无后端演练。

核心状态流：

1. `useLocalChannelClient('program')` 拉取节目快照。
2. `useLocalChannelClient('radar')` 拉取雷达快照。
3. 编辑器客户端提供 `editor.document` 与 `status`。
4. 当未连接到编辑器时，使用 `createDefaultHudConfigDocument` 创建的 fixture 文档作为降级预览。
5. URL 查询串可指定初始 preset，不存在时提示资源缺失。
6. 预设、布局、外观草稿互相关联，不允许在未保存状态下破坏性地覆盖另一个资源。
7. 预览画布将节目快照、雷达快照、地图缩略图和视频背景合成后交给 `@mizar/hud-view` 的 `ProgramView`。

```mermaid
flowchart TD
    Connect["连接实时通道"] --> Program["节目快照"]
    Connect --> Radar["雷达快照"]
    Editor["HUD 编辑器客户端"] --> Document["配置文档"]
    Fixture["Fixture 文档"] --> Fallback["预览降级文档"]
    Document --> Preview["HUD 画布预览"]
    Fallback --> Preview
    Program --> ProgramView["节目视图"]
    Radar --> ProgramView
    ProgramView --> Canvas["HUD 渲染输出"]
```

**图示来源**
- [HudConsolePage.tsx:1-200](file://apps/web/src/operator/HudConsolePage.tsx#L1-L200)
- [HudCanvasPreview.tsx:1-141](file://apps/web/src/operator/HudCanvasPreview.tsx#L1-L141)

#### HUD 画布坐标与响应式缩放

`HudCanvasPreview` 通过 `ResizeObserver` 计算当前显示宽度，并与固定尺寸 `HUD_CANVAS_WIDTH × HUD_CANVAS_HEIGHT` 得出缩放系数，再以 CSS transform 应用到逻辑画布容器上。这意味着 Canvas 内部的坐标始终是固定分辨率下的逻辑空间。

`hud-canvas-geometry.ts` 提供了 `clientPointToHudLogicalPoint`。它会先检测宿主矩形宽高，再按比例把浏览器指针坐标转换为 1920×1080 空间的逻辑坐标。当容器尚未具备宽高时，返回值稳定为 `{ x: 0, y: 0 }`，避免后续计算触发除以零或异常偏移。

```mermaid
flowchart TD
    Pointer["浏览器指针事件"] --> Rect["读取父容器矩形"]
    Rect --> SizeCheck{"宽高大于 0？"}
    SizeCheck -->|否| Zero["返回 (0, 0)"]
    SizeCheck -->|是| Ratio["计算相对比例"]
    Ratio --> Scale["乘以逻辑画布宽高"]
    Scale --> Logical["得到逻辑坐标"]
```

**图示来源**
- [HudCanvasPreview.tsx:1-141](file://apps/web/src/operator/HudCanvasPreview.tsx#L1-L141)
- [hud-canvas-geometry.ts:1-19](file://apps/web/src/operator/hud-canvas-geometry.ts#L1-L19)

#### 预设文件导入导出

`HudPresetFiles` 通过隐藏 `<input type="file">` 接受 `.json` 或 `application/json`，并把第一个 `File` 暴露给父级的 `onImport`。`onExport` 由上层写入磁盘或下载 JSON。Disabled 行为同时受整体禁用和导出保护状态影响，避免误操作。

**小节来源**
- [HudPresetFiles.tsx:1-39](file://apps/web/src/operator/HudPresetFiles.tsx#L1-L39)
- [hud-console-state.ts:1-44](file://apps/web/src/operator/hud-console-state.ts#L1-L44)

#### Widget 检视器

Widget 检视器的数据来源是 `resolvedPreset`、选中 widget 和编辑器模式。`HudCanvasPreview` 接收 `selectedWidgetId`，并把 Pointer 事件转发给 `HudEditorOverlay`，再由外层控制台决定打开哪一类检视器。这种设计把点击命中逻辑、渲染逻辑和数据模型分离，便于在布局模式和预览模式之间切换交互。

**小节来源**
- [HudCanvasPreview.tsx:1-141](file://apps/web/src/operator/HudCanvasPreview.tsx#L1-L141)
- [HudConsolePage.tsx:1-200](file://apps/web/src/operator/HudConsolePage.tsx#L1-L200)

#### RivalHub 同步控制

RivalHub 同步控件只在与站点配对且存在 `activeMatchId` 时显示。它通过 `useLocalRead('/local/v1/rivalhub-connection', 3000)` 读取：

- `paired`
- `activeMatchId`
- `websiteUrl`
- `lastRefreshAt`
- `refreshError`

按钮请求 `command('/operator/rivalhub/refresh')`，成功后显示消息，失败后转为危险提示。网站本机工作时，`open_rivalhub_workbench` 会通过桌面 IPC 打开外部工作台。若 BP 中存在待确认的站点版本，控件还提供“确认加载网站版本”入口，调用 `switchToRivalhubBp` 携带当前上下文修订和待确认修订。

```mermaid
sequenceDiagram
    participant User as "操作员"
    participant Sync as "RivalHubSyncControls"
    participant Client as "本地频道读取"
    participant Command as "远程命令"
    participant Desktop as "桌面IPC"
    participant Bp as "BP 客户端"
    User->>Sync: "点击刷新"
    Sync->>Command: "/operator/rivalhub/refresh"
    Command-->>Sync: "返回消息或错误"
    User->>Sync: "打开网站工作台"
    Sync->>Desktop: "open_rivalhub_workbench(url)"
    User->>Bp: "确认加载站点版本"
    Bp-->>User: "切换到站点 BP 上下文"
```

**图示来源**
- [RivalHubSyncControls.tsx:1-92](file://apps/web/src/operator/RivalHubSyncControls.tsx#L1-L92)

**小节来源**
- [RivalHubSyncControls.tsx:1-92](file://apps/web/src/operator/RivalHubSyncControls.tsx#L1-L92)

### Replay Fixture 与预演媒体

`replay-fixture.ts` 定义支持的回放源，包括 EPIC Major Inferno 开局、决胜回合，Ancient Round 3、Ancient Defuse，以及 Nuke Demo Round 1。每个源的基准路径指向 `/fixtures/<source>/replay`。

回放调度使用 window 原生定时器，并按以下流程处理数据：

- 读取视频或数据清单。
- 将帧列表解析为 JSON Lines。
- 校验 `schemaVersion`、`eventIndexSchemaVersion`、哈希值等信息。
- 将 `ProgramSnapshot` 和 `RadarSnapshot` 组合为 `AcceptanceReplayFrame`。
- 对 v8 投影缺少 v9 衍生字段的情况补充缺失事实，例如得分统计和装备信息。

```mermaid
flowchart TD
    Select["选择回放源"] --> Load["加载回放清单与视频"]
    Load --> Validate{"schema 与哈希有效？"}
    Validate -->|否| Error["报告校验失败"]
    Validate -->|是| Parse["逐行解析帧数据"]
    Parse --> Normalize["标准化程序与雷达快照"]
    Normalize --> Session["创建回放会话"]
    Session --> Timeline["按时序推进节目状态"]
```

**图示来源**
- [replay-fixture.ts:1-200](file://apps/web/src/operator/replay-fixture.ts#L1-L200)
- [vite.config.ts:1-200](file://apps/web/vite.config.ts#L1-L200)

## 依赖分析

Web 包的主要运行时依赖围绕协议、核心、HUD 配置与视图、雷达、回放以及 CS2 辅助资产展开；开发依赖主要引入 Storybook、Vite、TypeScript 工具链。

| 依赖类别 | 用途 |
|---|---|
| `@mizar/protocol` | 定义 program、radar、context、operator、version 等数据结构 |
| `@mizar/core` | 提供上下文信封与快照模型类型边界 |
| `@mizar/hud-config` | 提供 HUD 文档、预设、布局、主题和几何常量 |
| `@mizar/hud-view` | 提供 `ProgramView`、`GameplayHud`、`BpPresentation` 等渲染 |
| `@mizar/radar` | 提供雷达几何和默认地图提供者 |
| `@mizar/replay` | 提供回放会话与时间调度 |
| `@cs2-toolkit/*` | 提供游戏数据、雷达数据和 CS2 资产引用 |
| `react / react-dom` | 提供 React 19 组件与根挂载能力 |

`App.tsx` 与 `WorkspacePage`、`HudConsolePage` 共同体现清晰的输入-输出契约：输入是 URL、设备环境、实时快照和外部命令；输出是页面状态、界面渲染和后端请求。

```mermaid
graph LR
    App["App.tsx"] --> Protocol["@mizar/protocol"]
    App --> ProtocolScenes["program-scenes"]
    Workspace["WorkspacePage"] --> Protocol
    Workspace --> Core["@mizar/core"]
    Workspace --> Realtime["@mizar/realtime"]
    Workspace --> ObsClient["OBS 客户端"]
    Workspace --> RivalHub["RivalHub 客户端"]
    Console["HudConsolePage"] --> Protocol
    Console --> HudConfig["@mizar/hud-config"]
    Console --> HudView["@mizar/hud-view"]
    Console --> Replay["@mizar/replay"]
```

**图示来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)
- [HudConsolePage.tsx:1-200](file://apps/web/src/operator/HudConsolePage.tsx#L1-L200)
- [package.json:1-42](file://apps/web/package.json#L1-L42)

**小节来源**
- [package.json:1-42](file://apps/web/package.json#L1-L42)
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)
- [HudConsolePage.tsx:1-200](file://apps/web/src/operator/HudConsolePage.tsx#L1-L200)

## 性能与构建

### 按需懒加载

`App.tsx` 对绝大多数页面使用 `lazy()` 加动态 `import()`。这意味着只有用户实际访问对应路径时，浏览器才会请求对应代码。这个策略特别适合工作区的四个分区、调试页面、Fixture 页面和 HUD 控制台。

对于共享组件，例如 `WorkspacePage`，四个分区复用同一实现，可以避免重复打包。只有在真正需要时才渲染内部昂贵的观测面板、OBS 控制面板、RivalHub 面板和混音器。

### Canvas 性能

HUD 画布采用固定逻辑尺寸，并通过 `scale` transform 缩小或放大，而不修改 Canvas 自身的像素尺寸。这样做可以减少重绘尺寸变化带来的重排成本。预览中如果处于 live source 模式，则通过 `hasAcceptedProgramSnapshot` 判断后才传递节目快照，避免因协议未就绪而渲染空画面。

地图背景仅在当前快照包含地图名称且开启地图背景开关时生成缩略图。没有缩略图时不绘制底层图片，避免无意义的网络请求或解码。

### 响应式尺寸适配

`HudCanvasPreview` 在 mount 时立即计算一次缩放，然后订阅 ResizeObserver。若浏览器不支持 `ResizeObserver`，则不再尝试观察，避免兼容性问题导致的错误。当容器没有初始宽度时，使用固定的 `HUD_CANVAS_WIDTH` 作为兜底。

### Vite 开发特性

开发模式下：

- 命令行使用 `--host 127.0.0.1 --port 4173`。
- `vite.config.ts` 通过自定义插件提供 `__local/replay-prefix` 接口，允许在真实 Companion 环境下重建真实程序快照。
- `/fixtures` 中间件把公共目录中的 replay 资源按扩展名返回 JSON、NDJSON 或图像类型。
- `closeBundle` 阶段在非 `core-only` 模式下复制回放资源，但排除体积较大的 Nuke、Ancient Round 3 和 Ancient Defuse 固定来源。
- 回放中间件限制请求体大小，并校验回放源和序列范围。

### public/fixture-media 预演媒体

`public/fixtures` 是前端可直接访问的静态回放数据目录。它不经过 TypeScript 编译，但会被 Vite 开发服务器和构建过程处理。预演媒体通常包含：

- 回放数据清单
- `frames.jsonl`
- 比赛上下文或 manifest
- 可选视频

在构建产物中，除明确排除的回放源外，这些数据也会被复制到 `dist/fixtures`。因此调试时应优先确认：

1. 请求路径是否正确映射到 `public/fixtures/<source>/replay`。
2. 数据清单 schema 是否与预期一致。
3. 是否启用了 `VITE_VISUAL_FIXTURES=1`。
4. Replay 请求是否超过 4096 字节限制。
5. 目标序列是否落在源码规定的范围内。

```mermaid
flowchart TD
    Dev["Vite 开发服务器"] --> Prefix["__local/replay-prefix 中间件"]
    Dev --> Fixtures["/fixtures 静态资源中间件"]
    Prefix --> Build["SSR 加载真实回放模块"]
    Build --> Result["返回 program 与 radar 快照"]
    Fixtures --> Public["public/fixtures 文件系统读取"]
    Build --> CloseBundle["构建时复制必要资源"]
```

**图示来源**
- [vite.config.ts:1-200](file://apps/web/vite.config.ts#L1-L200)

**小节来源**
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)
- [HudCanvasPreview.tsx:1-141](file://apps/web/src/operator/HudCanvasPreview.tsx#L1-L141)
- [vite.config.ts:1-200](file://apps/web/vite.config.ts#L1-L200)

## 故障排查指南

### WebSocket 断连后重连策略

Workbench 使用本地频道连接后端。HUD 控制台通过 `connectionLabel` 把连接状态翻译为用户可读文案，包括：

| 连接状态 | 含义 |
|---|---|
| `live` | 实时数据可用 |
| `awaiting-baseline` | 等待基线数据 |
| `connecting` | 正在连接 |
| `reconnecting` | 正在重连 |
| `protocol-error` | 数据协议不兼容 |
| `closed` | 连接已关闭 |
| 其他 | 实时数据未启动 |

调试方法：

1. 打开浏览器控制台，查看本地频道的状态变化。
2. 观察 HUD 控制台连接的标签是否在 `connecting` 与 `reconnecting` 间重复。
3. 如果是 `protocol-error`，检查 protocol 和 companion 的版本是否匹配。
4. 确认 `/local/v1/match-document`、`/local/v1/rivalhub-connection` 等本地接口是否仍然可达。
5. 对于桌面端，检查 Tauri IPC 与后端进程是否存在崩溃恢复。

### HUD 画布坐标异常

症状：点击 Widget 位置错误或雷达拖拽错位。

排查顺序：

1. 检查宿主容器是否有非零宽高。如果 `rect.width` 或 `rect.height` 不大于 0，`clientPointToHudLogicalPoint` 返回 `(0, 0)`，此时坐标不会生效。
2. 检查是否使用了 `canvasFrameRef`，而不是内部 ref，导致父级容器尺寸未被正确观察。
3. 检查缩放是否发生在 resize 回调中。如果 `ResizeObserver` 被提前销毁或多次挂载，缩放可能不更新。
4. 在编辑器中打开网格、中心和安全区参考线，核对控件中心与逻辑坐标是否一致。
5. 如果预览使用的是 live source，请确认 `hasAcceptedProgramSnapshot` 已通过；未通过的快照在 live 模式下会被视为 null，从而影响渲染。

**小节来源**
- [hud-canvas-geometry.ts:1-19](file://apps/web/src/operator/hud-canvas-geometry.ts#L1-L19)
- [HudCanvasPreview.tsx:1-141](file://apps/web/src/operator/HudCanvasPreview.tsx#L1-L141)

### 桌面模式下窗口尺寸不生效

`WorkspacePage` 中的匹配资料打开逻辑会根据 `isDesktopHost()` 决定调用桌面 IPC 还是普通弹窗。桌面模式会使用 `desktopInvoke('open_main', { path })`，并关闭回看窗口。如果桌面模式下弹出窗口没有被系统允许，则会在非桌面分支抛出“处理页面未能打开”的错误。

处理方法：

1. 确认运行环境是否为桌面端。
2. 在桌面端允许新窗口弹出。
3. 若通过普通 `window.open` 打开，检查弹出阻止策略。
4. 检查桌面 IPC 中对应的 open 命令是否可用，必要时借助诊断工具排查。
5. 在回看场景中确认是否调用了窗口关闭逻辑。

**小节来源**
- [WorkspacePage.tsx:1-200](file://apps/web/src/workspace/WorkspacePage.tsx#L1-L200)

### 视觉 Fixture 与回放验证

- 只有开发模式且 `VITE_VISUAL_FIXTURES=1` 时，`/__visual/program` 和 `/__visual/radar` 才正常显示。
- 若缺少 fixture id，节目 Fixture 页面返回未找到提示。
- 回放请求体不能超过 4096 字节。
- 请求体必须是对象，不能是数组。
- 回放源必须在已知列表中。
- 目标序列必须位于固定范围的 firstSequence 和 lastSequence 之间。
- 回放重建失败会包含 capture sanitizer version 和原始原因，建议同时检查 `manifest.json` 与 fixtures 目录完整性。

**小节来源**
- [vite.config.ts:1-200](file://apps/web/vite/config.ts#L1-L200)
- [replay-fixture.ts:1-200](file://apps/web/src/operator/replay-fixture.ts#L1-L200)
- [App.tsx:1-137](file://apps/web/src/App.tsx#L1-L137)

## 结论

Mizar Web 工作台的界面职责清晰：`main.tsx` 建立运行环境，`App.tsx` 负责路径分发和懒加载，各域页面分别维护领域视图，并通过 `protocol`、`core`、`realtime` 和本地命令与后端保持同步。工作区通过四区切片复用单一复杂页面，适合大型监控布局。Operator 页面把 HUD 编辑、预设文件、Widget 检视器和 RivalHub 同步集中在一条稳定的状态流水线中，并通过固定视觉 Fixture 和 Replay 资源支撑离线开发和回归验收。

推荐优化方向包括：继续保持路径级懒加载；对频繁更新的 Canvas 层减少不必要的快照分配；对缩放后的逻辑画布使用稳定尺寸；对回放数据继续执行 schema 校验；对 HUD 坐标始终保障容器有效尺寸；并对桌面窗口打开和弹出窗口策略进行统一诊断提示。