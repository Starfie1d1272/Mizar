# Tauri Desktop Host 原生宿主

<cite>
**本文档引用的文件**
- [main.rs](file://apps/desktop/src-tauri/src/main.rs)
- [host_runtime.rs](file://apps/desktop/src-tauri/src/host_runtime.rs)
- [Cargo.toml](file://apps/desktop/src-tauri/Cargo.toml)
- [tauri.conf.json](file://apps/desktop/src-tauri/tauri.conf.json)
- [build.rs](file://apps/desktop/src-tauri/build.rs)
- [ipc_commands.rs](file://apps/desktop/src-tauri/ipc_commands.rs)
- [ipc_contract.rs](file://apps/desktop/src-tauri/ipc_contract.rs)
- [managed_cs2.rs](file://apps/desktop/src-tauri/src/managed_cs2.rs)
- [cs2_host.rs](file://apps/desktop/src-tauri/src/cs2_host.rs)
- [desktop_commands.rs](file://apps/desktop/src-tauri/src/desktop_commands.rs)
- [windows_host.rs](file://apps/desktop/src-tauri/src/windows_host.rs)
- [workspace_shell.rs](file://apps/desktop/src-tauri/src/workspace_shell.rs)
- [workspace_group.rs](file://apps/desktop/src-tauri/src/workspace_group.rs)
- [workspace_presentation.rs](file://apps/desktop/src-tauri/src/workspace_presentation.rs)
- [companion_http.rs](file://apps/desktop/src-tauri/src/companion_http.rs)
- [gsi_host.rs](file://apps/desktop/src-tauri/src/gsi_host.rs)
- [demo_test.rs](file://apps/desktop/src-tauri/src/demo_test.rs)
- [mulnx_launch.rs](file://apps/desktop/src-tauri/src/mulnx_launch.rs)
- [production_exit.rs](file://apps/desktop/src-tauri/src/production_exit.rs)
- [overlay_recovery.rs](file://apps/desktop/src-tauri/src/overlay_recovery.rs)
- [powershell.rs](file://apps/desktop/src-tauri/src/powershell.rs)
- [cs2_frame_rate_live.rs](file://apps/desktop/src-tauri/src/cs2_frame_rate_live.rs)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键原生能力详解](#关键原生能力详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与资源约束](#性能与资源约束)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

Mizar 的 Tauri Desktop Host 是 CS2 制播工作区的操作系统侧编排中心。它不直接渲染业务界面，而是以 Rust 进程形式协调：

- WebView 窗口与系统托盘；
- Tauri IPC 命令入口和最小权限能力清单；
- 本地 Companion HTTP 服务的启动、身份验证与收尾握手；
- CS2 游戏实例、帧率控制与视频设备；
- GSI 检测脚本、PowerShell 工具链；
- Windows 前台焦点、窗口组与全屏任务栏标记；
- 彩排演示、MulNX 镜头工具以及制作结束后的视觉恢复。

前端通过 `packages/protocol` 中的桌面 IPC 类型调用后端命令；构建期由 `build.rs` 再次生成能力 JSON、处理器与 TypeScript 契约，保证前后端与包权限保持一致。

## 项目结构

Rust 源文件位于 `apps/desktop/src-tauri/src`，IPC 契约定义于 `apps/desktop/src-tauri/ipc_contract.rs`，并通过 `apps/desktop/src-tauri/ipc_commands.rs` 统一注册。构建脚本集中处理以下职责：

| 构建产物 | 生成方式 | 用途 |
|---|---|---|
| `OUT_DIR/ipc_handler.rs` | `build.rs` 扫描命令宏 | 将 IPC 名映射到 `desktop_ipc` 实现 |
| `OUT_DIR/ipc-capabilities/*.json` | `build.rs` 为每个命令生成能力描述 | 声明命令允许的窗口标签和远端 URL |
| `packages/protocol/src/desktop-ipc.generated.ts` | 构建断言对比运行时契约 | 阻止前后端命令契约不同步 |
| Cargo metadata | `tauri_build::try_build` | 将命令数组嵌入最终包体 |

```mermaid
graph TB
  CommandDef["桌面 IPC 契约<br/>ipc_contract.rs"] --> CommandReg["命令注册器<br/>ipc_commands.rs"]
  CommandReg --> BuildScript["构建脚本<br/>build.rs"]
  BuildScript --> CapabilityJson["每命令能力 JSON"]
  BuildScript --> HandlerCode["运行时命令处理器"]
  BuildScript --> TsContract["TypeScript 前端契约"]
  AppMain["主机主函数<br/>main.rs"] --> Runtime["运行时健康检查<br/>host_runtime.rs"]
  AppMain --> Managed["CS2 托管状态机<br/>managed_cs2.rs"]
  Managed --> CompanionHttp["本地 Companion HTTP 封装<br/>companion_http.rs"]
  Managed --> GsiHost["GSI 检测与安装<br/>gsi_host.rs"]
  Managed --> PowerShell["Windows PowerShell 工具<br/>powershell.rs"]
  AppMain --> WindowGroup["工作台窗口组<br/>workspace_group.rs"]
  WindowGroup --> WinApi["Windows 窗口接口<br/>windows_host.rs"]
  AppMain --> WorkspacePresentation["现场窗口管理<br/>workspace_presentation.rs"]
  WorkspacePresentation --> WorkspaceShell["全屏与任务栏标记<br/>workspace_shell.rs"]
  Managed --> OverlayRecovery["前景覆盖层恢复<br/>overlay_recovery.rs"]
  Managed --> DemoTest["Demo 测试与彩排<br/>demo_test.rs"]
  Managed --> Mulnx["MulNX 镜头工具<br/>mulnx_launch.rs"]
  Managed --> ProductionExit["生产收尾与回滚<br/>production_exit.rs"]
```

**图表来源**
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)
- [ipc_commands.rs:1-54](file://apps/desktop/src-tauri/ipc_commands.rs#L1-L54)
- [main.rs:1-1400](file://apps/desktop/src-tauri/src/main.rs#L1-L1400)
- [host_runtime.rs:1-55](file://apps/desktop/src-tauri/src/host_runtime.rs#L1-L55)
- [managed_cs2.rs:1-200](file://apps/desktop/src-tauri/src/managed_cs2.rs#L1-L200)
- [workspace_group.rs:1-160](file://apps/desktop/src-tauri/src/workspace_group.rs#L1-L160)

**小节来源**
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)
- [ipc_commands.rs:1-54](file://apps/desktop/src-tauri/ipc_commands.rs#L1-L54)

## 核心组件

### Tauri 应用启动与工作区初始化

`main.rs` 在编译后隐藏传统控制台子系统中运行。它依次完成：

1. 导入所有原生模块，包括 CS2 生命周期、窗口组合、Companion HTTP、GSI、演示与生产收尾。
2. 创建产品日志、退出信号、活动状态、制作出口门控、准备门控等共享状态。
3. 通过 `tauri::Builder` 注入 `DesktopLog`、`ManagedCs2`、`Activity`、`ExitGate`、`PreparationGate` 和待更新状态。
4. 使用 `include!` 引入 `build.rs` 生成的命令处理器，避免手写命令路由。
5. 创建 `main` WebView 窗口，注册导航白名单与页面加载事件。
6. 创建系统托盘，提供打开工作区、打开操作面板、隐藏工作区和退出 Mizar 的菜单项。
7. 调用 `tauri_plugin_dialog`，而不是让任意前端窗口直接弹窗修改系统设置。
8. 启动后向 Companion 发送相机主机开始通知，使摄像头租约处于受控生命周期内。

### 产品运行态守护进程

Rust 宿主负责启动并等待 Node 运行的产品运行时，但不把前端开发服务器误认为是正式制品。

| 职责 | 说明 |
|---|---|
| `supervisor` | 定位 `resources/runtime/node.exe` 与 `product-runtime.mjs` |
| `wait_for_runtime` | 轮询 `host_runtime.rs` 的健康匹配结果，最多读取进度日志失败信息 |
| `stop_runtime` | 传递 `--stop`，等待 Node 产出退出记录，再写入桌面侧收据 |
| `webview_preflight` | 校验 `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` 与系统 WebView2 可用 |
| `runtime_stop_target` | 校验运行实例 ID、制品摘要、PID 与当前安装包是否一致 |

健康检查不会仅因 TCP 端口可连接就认为就绪，而是：

1. 读取 `resources/metadata/artifact.json`；
2. 发起 `http://127.0.0.1:3000/health`；
3. 比较响应中的 `product.repository`、`product.mode` 和 `product.artifactSha256`。

因此，热更新后握手失败的常见原因是：新版本服务尚未输出与新制品匹配的 `/health` 内容，而旧实例仍在占用端口或返回历史数据。

**小节来源**
- [main.rs:1-1400](file://apps/desktop/src-tauri/src/main.rs#L1-L1400)
- [host_runtime.rs:1-55](file://apps/desktop/src-tauri/src/host_runtime.rs#L1-L55)

## 架构总览

```mermaid
graph TB
  Frontend["前端界面<br/>dev Server / 已打包 Web 资源"] --> Tauri["Tauri 命令分发器<br/>main.rs"]
  Tauri --> Commands["桌面命令适配层<br/>desktop_commands.rs"]
  Commands --> Cs2Host["CS2 编排入口<br/>cs2_host.rs"]
  Cs2Host --> Managed["单实例托管状态机<br/>managed_cs2.rs"]
  Managed --> GameProcess["CS2 进程与会话存储<br/>cs2_process.rs"]
  Managed --> Camera["本机运镜会话<br/>cs2_camera.rs"]
  Managed --> FrameRateLive["在线帧率交易<br/>cs2_frame_rate_live.rs"]
  Managed --> Console["CS2 控制台<br/>cs2_console.rs"]
  Managed --> Video["录制与视频能力<br/>cs2_video.rs"]
  Commands --> Workspace["现场窗口管理<br/>workspace_presentation.rs"]
  Workspace --> Group["窗口组与激活时序<br/>workspace_group.rs"]
  Group --> WinHost["Windows API 窗口访问<br/>windows_host.rs"]
  Workspace --> ShellScope["全屏任务栏标记<br/>workspace_shell.rs"]
  Managed --> Companion["本地 Companion HTTP<br/>companion_http.rs"]
  Managed --> Gsi["GSI 脚本执行<br/>gsi_host.rs"]
  Gsi --> Power["PowerShell 工具封装<br/>powershell.rs"]
  Commands --> DemoTest["彩排 Demo 测试<br/>demo_test.rs"]
  Commands --> Mulnx["MulNX 镜头工具<br/>mulnx_launch.rs"]
  Commands --> Production["生产收尾与回滚<br/>production_exit.rs"]
  Commands --> Overlay["覆盖层恢复准入<br/>overlay_recovery.rs"]
  Managed --> Updates["更新检查<br/>updates.rs"]
```

**图表来源**
- [main.rs:1-1400](file://apps/desktop/src-tauri/src/main.rs#L1-L1400)
- [desktop_commands.rs:1-180](file://apps/desktop/src-tauri/src/desktop_commands.rs#L1-L180)
- [cs2_host.rs:1-160](file://apps/desktop/src-tauri/src/cs2_host.rs#L1-L160)
- [managed_cs2.rs:1-200](file://apps/desktop/src-tauri/src/managed_cs2.rs#L1-L200)
- [workspace_presentation.rs:1-180](file://apps/desktop/src-tauri/src/workspace_presentation.rs#L1-L180)
- [workspace_group.rs:1-160](file://apps/desktop/src-tauri/src/workspace_group.rs#L1-L160)
- [companion_http.rs:1-160](file://apps/desktop/src-tauri/src/companion_http.rs#L1-L160)
- [gsi_host.rs:1-140](file://apps/desktop/src-tauri/src/gsi_host.rs#L1-L140)
- [powershell.rs:1-140](file://apps/desktop/src-tauri/src/powershell.rs#L1-L140)

## 关键原生能力详解

### CS2 托管进程与多阶段状态

`ManagedCs2` 是 CS2 生命周期的权威记录者。它维护：

- 会话存储根路径；
- 启动时间戳与实际进程候选列表；
- 已选备份配置；
- 本机运镜租约；
- 由宿主隐式持有的 MulNX 启动器；
- 经确认的“来源替换”冷却缓存；
- 当前保持的工作区进程句柄。

其设计要点是：发现多个 CS2 可执行程序时不盲目杀死，而是报告“实例不唯一”，让用户取消 Steam 启动请求并恢复正常路径。

`cs2_host.rs` 暴露给 IPC 的核心流程包括：

```mermaid
sequenceDiagram
  participant FE as "前端"
  participant CMD as "桌面命令适配层"
  participant HOST as "CS2 编排入口"
  participant MANAGED as "托管状态机"
  participant SESSION as "会话存储"
  participant CAMERA as "本机运镜"

  FE->>CMD: "查询配置状态"
  CMD->>HOST: "config_status"
  HOST->>MANAGED: "status"
  MANAGED-->>HOST: "CS2 就绪状态"
  HOST-->>FE: "Ready 或 Busy 状态"

  FE->>CMD: "开始摄像头握手机制"
  CMD->>HOST: "begin_camera"
  HOST->>MANAGED: "检查工作区进程数量"
  MANAGED->>SESSION: "加载会话记录"
  MANAGED-->>HOST: "唯一进程标识"
  HOST->>CAMERA: "创建 begin 会话"
  CAMERA-->>HOST: "租约标识"
  HOST->>MANAGED: "绑定 managed camera 租约"
  HOST-->>FE: "ready"
```

**图表来源**
- [cs2_host.rs:1-160](file://apps/desktop/src-tauri/src/cs2_host.rs#L1-L160)
- [managed_cs2.rs:1-200](file://apps/desktop/src-tauri/src/managed_cs2.rs#L1-L200)

#### 启动、等待与实例识别

CS2 启动后，宿主要把“预期启动参数”与“真实进程”对齐：

1. 从 `SessionStore` 读取记录，提取期望的可执行文件路径、创建时间戳和 PID；
2. 枚举当前 CS2 进程；
3. 用实际创建时间和可执行文件名过滤候选；
4. 若找到零个候选，保留诊断观察结果以便报错；
5. 若找到多于一个候选，拒绝自动替换，避免误杀第三方启动器或手动启动的游戏。

#### 进程监控与回传帧率、视频信息

帧率相关逻辑被设计为一次事务：

- 原始帧率值来自已存在且未结束的 CS2 进程；
- 恢复记录保存在 `data/frame-rate-live.json`；
- 记录版本必须等于 1，包含进程 PID、创建时间、绝对路径和合法阶段；
- 已应用帧率必须是合法的整型 `FrameRateLimit` 值；
- 只有成功写入且仍可恢复的状态，才允许继续触发恢复收尾；
- 进程结束时，`retire_ended` 将其阶段归一化为 `ended`，防止悬空恢复标志。

视频与摄像头能力则通过独立的模块区分“主机探测”和“活跃进程探测”。前者只描述设备能力，后者结合当前运行实例做所有权校验。

**小节来源**
- [managed_cs2.rs:1-200](file://apps/desktop/src-tauri/src/managed_cs2.rs#L1-L200)
- [cs2_host.rs:1-160](file://apps/desktop/src-tauri/src/cs2_host.rs#L1-L160)
- [cs2_frame_rate_live.rs:1-140](file://apps/desktop/src-tauri/src/cs2_frame_rate_live.rs#L1-L140)

### IPC 命令集与最小权限

所有命令声明集中在 `ipc_contract.rs`，使用 `desktop_ipc!` 宏同时支持四类用途：

1. 定义字符串枚举、数字枚举、字面量布尔；
2. 定义准备步骤、CS2 状态、GSI 状态、帧率读数等数据结构；
3. 导出 TypeScript 前端契约；
4. 生成命令注册表。

`ipc_commands.rs` 的 `commands()` 把所有命令转为 `(完整函数路径, 允许窗口标签数组)` 列表。构建脚本据此：

- 校验同一命令名不重复；
- 确保每个命令至少允许一个窗口；
- 只接受小写字母、数字和下划线命名；
- 生成 `ipc-<命令名>` 能力条目；
- 把命令加入 Tauri 清单。

| 命令作用域 | 典型窗口 |
|---|---|
| `PRODUCT_WINDOWS` | 主窗口、节目覆盖层与全部工具窗口 |
| `MAIN_AND_WORKSPACE` | 主窗口、左面板与底栏 |
| `OBSERVER_WINDOWS` | 主窗口、连接工具和左面板 |
| `GAME_PREFERENCES_WINDOWS` | 主窗口、游戏画面工具 |
| `SUPPORT_WINDOWS` | 主窗口、诊断工具、底栏、左面板与评审窗口 |
| `PREPARATION_STATUS_WINDOWS` | 主窗口、底栏、连接工具 |

这种窗口标签模型意味着：即使前端拥有二进制接口，也必须在声明过的窗口中才能发出该 IPC；其余页面无法调用受限命令。

**小节来源**
- [ipc_contract.rs:1-200](file://apps/desktop/src-tauri/ipc_contract.rs#L1-L200)
- [ipc_commands.rs:1-54](file://apps/desktop/src-tauri/ipc_commands.rs#L1-L54)
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)

### Windows 专用能力

`windows_host.rs` 直接使用 `user32`、`kernel32`、`advapi32` 提供的符号：

- 枚举可见窗口；
- 获取窗口矩形、屏幕位置与 DPI；
- 调整 Z 序与显示状态；
- 查询进程可执行文件名称；
- 打开进程令牌并判断 UAC 提升级别；
- 计算物理坐标空间，避免因窗口管理器虚拟像素导致布局错乱。

`workspace_shell.rs` 则通过 COM 对象 `ITaskbarList2::MarkFullscreenWindow` 标记指定 HWND 的全屏状态。它只在窗口属于当前集合时才改变标记，并在销毁时撤销影响；它明确不对全局任务栏行为做副作用操作。

`workspace_group.rs` 记录左侧面板、底栏与 CS2 窗口的句柄。进入“内部激活”前，它会：

1. 记录当前前台窗口；
2. 等待 CS2 及两个工作区窗口都可用；
3. 超过两秒仍未恢复时，报告超时失败；
4. 先还原被最小化的窗口，再用 `SetWindowPos` 将其他成员置于选中窗口背后；
5. 如果系统返回错误码 5，向用户提示应核对管理员权限并切回工作台。

这些方法都不会重新派生子类、关闭窗口或强制置顶。这是减少与 Windows 输入法、Steam 覆盖层、NVIDIA GeForce Experience、OBS Captureless 互相干扰的前提。

**小节来源**
- [windows_host.rs:1-140](file://apps/desktop/src-tauri/src/windows_host.rs#L1-L140)
- [workspace_shell.rs:1-74](file://apps/desktop/src-tauri/src/workspace_shell.rs#L1-L74)
- [workspace_group.rs:1-160](file://apps/desktop/src-tauri/src/workspace_group.rs#L1-L160)

### 前台工作区窗口

`workspace_presentation.rs` 负责：

- 打开或刷新制作现场窗口；
- 根据显示器尺寸计算工作区布局；
- 在展示阶段提升 `workspace-left` 与 `workspace-dock`，同时隐藏主窗口；
- 维护窗口族世系 `epoch`，防止旧窗口接管新制作的呈现；
- 在仅面板模式下避免隐藏主窗口或抢占游戏焦点。

`finish_preparation` 只完成背景准备工作，不主动要求前台切换。真正的前台转移要经过 `overlay_recovery` 的可用性判定：

- 窗口仍可见；
- 覆盖层不在恢复过程中；
- 覆盖层代次非零；
- 当前覆盖层代次与就绪代次相等；
- 当前窗口属于允许的游戏窗口。

这避免了“覆盖层还没就绪就被新窗口替代”或“正在恢复时又收到另一次展示请求”的竞态。

**小节来源**
- [workspace_presentation.rs:1-180](file://apps/desktop/src-tauri/src/workspace_presentation.rs#L1-L180)
- [overlay_recovery.rs:1-30](file://apps/desktop/src-tauri/src/overlay_recovery.rs#L1-L30)

### Companion HTTP 代理

`companion_http.rs` 不使用 HTTP crate，而是构造固定循环地址上的明文 HTTP/1.1 请求。它承担：

- `127.0.0.1:3000` 的超时连接；
- 可选的 `x-runtime-token` 头或 Origin 校验；
- 按截止日期循环读取响应；
- 限制响应上限为 64 KiB；
- 对连接、写、读、UTF-8 解析、HTTP 头部解析分别记录诊断；
- 携带 token 的请求失败时返回更明确的“本场收尾未完成”提示。

这种硬编码协议的好处是与 Companion 的生命周期严格对齐：桌面宿主不转发任意公网流量，只完成已知的生产状态握手、心跳和收尾确认。

**小节来源**
- [companion_http.rs:1-160](file://apps/desktop/src-tauri/src/companion_http.rs#L1-L160)
- [host_runtime.rs:1-55](file://apps/desktop/src-tauri/src/host_runtime.rs#L1-L55)

### GSI 检测与 PowerShell 执行

`gsi_host.rs` 持有 `GSI_OPERATION_LOCK`，串行化 GSI 检查和安装；每次操作都会：

1. 尝试从当前 CS2 会话推断运行中的可执行文件路径；
2. 调用 PowerShell 后台模式；
3. 附加 `MIZAR_STATE_ROOT`、产品模式和 CS2 根路径；
4. 限定 `gsi-status.ps1` 为 20 秒，安装为 45 秒；
5. 用 `powershell::parse` 解析结果，并通过 `cs2_diagnostics` 转换成结构化状态。

当存在准备阶段或制作阶段时，会同时持有 `preparation_gate` 与 `production_exit` 票据。如果该票据在脚本执行期间失效，整个 GSI 安装被视为作废，避免在其它比赛准备中留下残留配置。

**小节来源**
- [gsi_host.rs:1-140](file://apps/desktop/src-tauri/src/gsi_host.rs#L1-L140)
- [powershell.rs:1-140](file://apps/desktop/src-tauri/src/powershell.rs#L1-L140)

### 彩排、演示测试与 MulNX

`demo_test.rs` 用于选择本地 `.dem` 文件、启动彩排视图、跟踪演示阶段与队伍名称，并提供 `resume_demo_test`、`finish_demo_test` 等命令。

`mulnx_launch.rs` 负责为 CS2 启动 MulNX 镜头客户端。它需要判断：

- 是否有唯一运行中的 CS2 进程；
- 该进程是否由本次宿主创建或符合预期会话；
- MulNX 是否已被其它实例持有；
- 设置选项是否已经干净，避免重复写入损坏。

`mulnx_control` 只允许 `main` 窗口调用，并把 `update` 动作转交给 `cs2_host`。这防止用户在诊断窗口或其他无关窗口触发可能影响 CS2 状态的变更。

**小节来源**
- [demo_test.rs:1-180](file://apps/desktop/src-tauri/src/demo_test.rs#L1-L180)
- [mulnx_launch.rs:1-160](file://apps/desktop/src-tauri/src/mulnx_launch.rs#L1-L160)
- [cs2_host.rs:1-160](file://apps/desktop/src-tauri/src/cs2_host.rs#L1-L160)

### 生产收尾与视觉恢复

`production_exit.rs` 是“准备中心 → 生产 → 恢复”的关键门控。它配合：

- `preparation_gate`：准备阶段的单一申请；
- `exit_gate`：生产窗口使用的票证；
- `verified_stop`：防止重复退出；
- `WorkspaceExit`：向外部窗口广播退出阶段。

收尾时，桌面宿主会：

1. 停止本地 Companion 或等待它的退出接收回执；
2. 确认 `data/runtime.json` 中的实例、制品摘要和 PID 均有效；
3. 检查 Node 进程的退出代码是否为 0；
4. 要求 `localComplete` 为真且无异常信号；
5. 原子写入主机侧收据，作为桌面端已安全退出的凭证。

`overlay_recovery.rs` 只做轻量准入判断。真正的“销毁旧覆盖层、等待 label 释放、创建新覆盖层”调用方由 `workspace_presentation` 提供。这样可以把破坏性操作集中在同一段同步临界区内，而不让独立线程反复竞争。

**小节来源**
- [production_exit.rs:1-180](file://apps/desktop/src-tauri/src/production_exit.rs#L1-L180)
- [overlay_recovery.rs:1-30](file://apps/desktop/src-tauri/src/overlay_recovery.rs#L1-L30)

## 依赖关系分析

```mermaid
graph TD
  Manifest["Cargo.toml"] --> Tauri["Tauri 2.13 运行时"]
  Manifest --> Dialog["对话框插件"]
  Manifest --> WinSdk["Windows SDK 能力集"]
  Manifest --> Serde["序列化契约"]
  Build["build.rs"] --> Contract["ipc_contract.rs"]
  Build --> Gen["生成的能力与处理器"]
  Main["main.rs"] --> HostRuntime["host_runtime.rs"]
  Main --> ManagedCs2["managed_cs2.rs"]
  Main --> Workspace["workspace_presentation.rs"]
  ManagedCs2 --> Cs2Host["cs2_host.rs"]
  Cs2Host --> ManagedCs2
  DesktopCommands["desktop_commands.rs"] --> Cs2Host
  DesktopCommands --> Workspace
  DesktopCommands --> Gsi["gsi_host.rs"]
  Gsi --> Powershell["powershell.rs"]
  Workspace --> WinHost["windows_host.rs"]
  Workspace --> WorkspaceShell["workspace_shell.rs"]
  WorkspaceOverlay["overlay_recovery.rs"] --> Workspace
  Workspace --> DemoTest["demo_test.rs"]
  Workspace --> Mulnx["mulnx_launch.rs"]
  Workspace --> Production["production_exit.rs"]
  Workspace --> Companion["companion_http.rs"]
```

**图表来源**
- [Cargo.toml:1-32](file://apps/desktop/src-tauri/Cargo.toml#L1-L32)
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)
- [main.rs:1-1400](file://apps/desktop/src-tauri/src/main.rs#L1-L1400)
- [desktop_commands.rs:1-180](file://apps/desktop/src-tauri/src/desktop_commands.rs#L1-L180)
- [workspace_presentation.rs:1-180](file://apps/desktop/src-tauri/src/workspace_presentation.rs#L1-L180)

主要耦合特征如下：

| 方向 | 风险 | 缓解措施 |
|---|---|---|
| 构建期 ↔ 前端契约 | TypeScript 过期会导致构建失败 | `build.rs` 断言运行时产物与 `ipc_contract_generate` 完全相同 |
| IPC 命令 ↔ 窗口标签 | 任意页面都能触达原生能力 | 每个命令显式列出允许的窗口标签 |
| 游戏进程 ↔ 原生句柄 | 多实例误杀或句柄丢失 | 使用创建时间戳、可执行路径、会话记录和窗口组校验 |
| GSI 脚本 ↔ 生产阶段 | 并行改写 CS2 或 GSI 文件 | `GSI_OPERATION_LOCK`、`preparation_gate` 与 `exit_gate` 双重门禁 |
| WebView ↔ 操作系统 UI | 焦点与层级被系统覆盖 | `windows_host` 计算物理坐标，`workspace_group` 设置 2 秒容错与降级失败 |
| Companion ↔ 本地端口 | 旧实例假阳性或热更新不完整 | 健康检查同时比较制品 SHA256 与服务元数据 |

**小节来源**
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)
- [ipc_commands.rs:1-54](file://apps/desktop/src-tauri/ipc_commands.rs#L1-L54)
- [workspace_group.rs:1-160](file://apps/desktop/src-tauri/src/workspace_group.rs#L1-L160)
- [gsi_host.rs:1-140](file://apps/desktop/src-tauri/src/gsi_host.rs#L1-L140)

## 性能与资源约束

| 组件 | 约束 | 原因 |
|---|---|---|
| 产品健康检查 | TCP 连接与读取超时约 700 毫秒 | 避免主线程长时间阻塞 |
| 产品运行态等待 | 每 200 毫秒轮询一次 | 降低 CPU 占用并保持较快的退出反馈 |
| Companion HTTP | 单次响应最大 64 KiB | 防止异常体积阻碍收尾 |
| PowerShell 标准输出 | 标准输出与错误输出各最多 64 KiB | 防止长输出阻塞管道内存 |
| 帧率恢复记录 | 最大 4096 字节 | 避免状态目录被意外占满 |
| GSI 状态查询 | 20 秒 | 检测不应影响日常 UI |
| GSI 安装与恢复 | 45 秒 | 磁盘写入和网络读取可能较慢 |
| 构建发布配置 | 启用 strip、thin LTO、16 个代码生成单元 | 压缩体积并缩短链接时间 |
| CI 配置 | 继承 release，但关闭 LTO 并使用 256 个代码生成单元 | 提升增量构建速度 |
| 开发模式 | 默认 `frontendDist` 指向本地 3000 端口 | 便于前端快速迭代 |

`profile.release` 没有开启 full LTO 或强 strip，而是选用 `thin` 和优化单元平衡。CI profile 进一步关闭 LTO、放大并行编译单元并保留 incremental，更适合频繁构建，但包体略大于正式发布。

**小节来源**
- [host_runtime.rs:1-55](file://apps/desktop/src-tauri/src/host_runtime.rs#L1-L55)
- [companion_http.rs:1-160](file://apps/desktop/src-tauri/src/companion_http.rs#L1-L160)
- [powershell.rs:1-140](file://apps/desktop/src-tauri/src/powershell.rs#L1-L140)
- [cs2_frame_rate_live.rs:1-140](file://apps/desktop/src-tauri/src/cs2_frame_rate_live.rs#L1-L140)
- [Cargo.toml:1-32](file://apps/desktop/src-tauri/Cargo.toml#L1-L32)
- [tauri.conf.json:1-16](file://apps/desktop/src-tauri/tauri.conf.json#L1-L16)

## 故障排查指南

### CS2 进程无法拉起

**表现**  
`cs2_config_status` 一直返回忙碌或未知，`launched_process` 找不到符合创建时间的进程，或报出“实例不唯一”。

**定位文件**  
- `main.rs`：`supervisor`、`wait_for_runtime`、`launched_process`
- `managed_cs2.rs`：进程候选聚合与失败恢复消息
- `cs2_session.rs`：会话记录的创建时间与进程标识

**检查步骤**

1. 查看工作区日志，确认是否提示“产品运行文件缺失”。此时应为资源解压失败，而非 CS2 问题。
2. 检查是否已有另一个手动启动的 CS2。多个可执行同名进程会阻止自动替换。
3. 关闭 Steam 的“开机自启动 CS2”，取消 Steam 启动请求后再重试。
4. 使用准备中心恢复流程，不要直接点击“强制重启”。
5. 如果仍报“备份与错误记录保留”，说明托管状态机已保护原存档，无需手工删除。

**小节来源**
- [main.rs:1-420](file://apps/desktop/src-tauri/src/main.rs#L1-L420)
- [managed_cs2.rs:1-200](file://apps/desktop/src-tauri/src/managed_cs2.rs#L1-L200)

### GSI UDP 端口被占用

**表现**  
`gsi-status` 检测到冲突文件或端点占用，提示 `conflict`、`endpoint_conflict`、`file_conflict`。

**定位文件**  
- `gsi_host.rs`：`status`、`ensure`、`gsi_script`
- `powershell.rs`：输出截断与失败日志
- `cs2_diagnostics`：PowerShell JSON 转为 `GsiStatus`

**检查步骤**

1. 先查看诊断事件中的 `powerShell failure` 分段，注意 `[redacted]` 仅替换令牌本身。
2. 检查是否有 OBS、录屏软件、游戏辅助或上一局调试脚本仍在监听 CS2 的 GSI UDP 端口。
3. 使用 `gsi-status.ps1` 的诊断输出，而不是只依赖上层 UI。
4. 如果安装过程被中断，优先选择“恢复 GSI”，而不是直接重装驱动或覆盖 CS2。
5. 若仍失败，确认本次会话已结束，避免准备票据仍在生效时重复安装。

**小节来源**
- [gsi_host.rs:1-140](file://apps/desktop/src-tauri/src/gsi_host.rs#L1-L140)
- [powershell.rs:1-140](file://apps/desktop/src-tauri/src/powershell.rs#L1-L140)

### Windows 权限不足导致 PowerShell 执行失败

**表现**  
PowerShell 启动失败、返回值非 0，或后续写入 CS2 安装目录时失败。错误信息末尾附带 state 日志位置。

**定位文件**  
- `powershell.rs`：`run`、`diagnostic`、`failed`、`provider_path`
- `gsi_host.rs`：`gsi_script` 参数拼装
- `windows_host.rs`：进程提权查询

**检查步骤**

1. 查看 state 日志中 `operation`、`phase` 与 `part` 分段。输出会被分片记录，最长可达 6000 字节每段。
2. 若 PowerShell 返回权限错误，以普通用户重新启动 Mizar；只有在确有必要时才使用管理员权限。
3. 如果错误信息中包含 `lastError = 5`，通常说明窗口系统或进程令牌访问被拒绝。应先回到工作台，正常退出游戏，再重试。
4. 不要用开发者命令行直接执行 `resources/scripts`，`provider_path` 会重写原始路径前缀，绕过 PowerShell 的文件系统 Provider 校验。

**小节来源**
- [powershell.rs:1-140](file://apps/desktop/src-tauri/src/powershell.rs#L1-L140)
- [gsi_host.rs:1-140](file://apps/desktop/src-tauri/src/gsi_host.rs#L1-L140)
- [windows_host.rs:1-140](file://apps/desktop/src-tauri/src/windows_host.rs#L1-L140)

### 窗口组句柄丢失

**表现**  
左侧面板或底栏消失，`restore_layout` 返回空布局，`cs2_host_status.layout_aligned` 为假，窗口层级恢复到一半即失败。

**定位文件**  
- `workspace_group.rs`：`Members`、`Group`、`Failure`、`tick`
- `windows_host.rs`：`window_exists`、`raise_behind`、`minimized`、`ready`
- `desktop_commands.rs`：`restore_layout`、`restore_cs2_focus`
- `workspace_presentation.rs`：布局恢复与窗口显示顺序

**检查步骤**

1. 不要强行拖动 CS2 窗口到非预期显示器；窗口组会依据当前前台窗口和屏幕几何重建。
2. 若出现错误码 5，说明 Windows 拒绝了目标窗口层级恢复。回到工作台，关闭覆盖层或第三方 HUD，再重试。
3. 如果前台不是 CS2，`Group::tick` 会在进入前台两秒后检查；两次失败后应恢复，而不是持续阻塞。
4. 使用“恢复布局”前，确保三个窗口标签均已创建：`main`、`workspace-left`、`workspace-dock`。
5. 清理无效覆盖层后再恢复，否则 `overlay_recovery` 的可用性判定会阻止新布局生效。

**小节来源**
- [workspace_group.rs:1-160](file://apps/desktop/src-tauri/src/workspace_group.rs#L1-L160)
- [windows_host.rs:1-140](file://apps/desktop/src-tauri/src/windows_host.rs#L1-L140)
- [desktop_commands.rs:1-180](file://apps/desktop/src-tauri/src/desktop_commands.rs#L1-L180)
- [workspace_presentation.rs:1-180](file://apps/desktop/src-tauri/src/workspace_presentation.rs#L1-L180)

### 主机热更新后握手失败

**表现**  
新版桌面宿主已运行，但产品运行时没有就绪；或 Companion 返回制作收尾超时；或 `health_matches` 比较制品哈希失败。

**定位文件**  
- `host_runtime.rs`：`health_matches`、`bundle_root`
- `main.rs`：`wait_for_runtime`、`confirm_companion_startup`、`stop_runtime`
- `companion_http.rs`：超时与身份头处理
- `tauri.conf.json`：当前版本号与前端分发地址
- `build.rs`：能力与命令生成

**检查步骤**

1. 确认 `resources/metadata/artifact.json` 与 `http://127.0.0.1:3000/health` 返回的 `artifactSha256` 相同。
2. 检查 `product.mode` 是否为 `product`；开发服务器通常会返回其他模式。
3. 若端口被占用但健康内容仍是旧版，先确认 Node 进程是否与当前宿主实例 ID 对应。
4. 使用 `runtime_stop_target` 的规则判断：实例 ID 必须是 36 位 UUID，制品摘要必须是 64 位十六进制。
5. 如果收到“运行实例与此程序不匹配”，说明当前二进制、安装包和已启动的运行时不在同一构建。

**小节来源**
- [host_runtime.rs:1-55](file://apps/desktop/src-tauri/src/host_runtime.rs#L1-L55)
- [main.rs:1-420](file://apps/desktop/src-tauri/src/main.rs#L1-L420)
- [companion_http.rs:1-160](file://apps/desktop/src-tauri/src/companion_http.rs#L1-L160)
- [tauri.conf.json:1-16](file://apps/desktop/src-tauri/tauri.conf.json#L1-L16)
- [build.rs:1-57](file://apps/desktop/src-tauri/build.rs#L1-L57)

## 结论

Mizar 的 Tauri Desktop Host 是一个以状态机为中心的操作系统侧编排器。它通过 `main.rs` 建立可信入口，用 `host_runtime.rs` 精确校验本地制品与服务就绪情况，再用 `managed_cs2.rs` 串联进程、会话、摄像头、帧率和 MulNX。

IPC 契约采用“宏 + 构建脚本 + 命令注册”的三段式策略，使命令名、前端类型、能力 JSON 和 Tauri 包清单共同演进。任何只改前端类型、不改 Rust 命令的行为都会在构建期被发现。

跨平台方面，本项目依赖 Windows 内核、窗口管理和 PowerShell；Linux/macOS 的 CS2 进程与 GSI 脚本能力目前不在 Rust 宿主的主要路径中。对于依赖者而言，最重要的是遵循三个原则：

1. 所有原生能力通过 `ipc_contract.rs` 声明，不允许静默新增命令；
2. 每个命令只暴露必要窗口标签，保持最小权限；
3. 任何能修改 CS2、GSI 文件、窗口层级或本地端口的调用，都必须经过准备门控、制作票据、会话身份和健康收据。

故障排查时应优先区分三类证据：IPC 日志、state NDJSON 中的 `native_command` 与 `powershell failure`，以及 Companion 与 CS2 进程的真实状态。大多数原生问题在这些日志中都可直接追溯到具体模块。