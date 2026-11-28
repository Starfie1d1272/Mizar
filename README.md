<p align="center">
  <img src="apps/web/public/brand/mizar-app-icon.svg" width="112" height="112" alt="Mizar 标志" />
</p>
<h1 align="center">Mizar</h1>
<p align="center"><strong>让校园赛事，也有职业赛场的转播呈现。</strong></p>

<p align="center">
  <a href="https://github.com/Starfie1d1272/Mizar/actions/workflows/ci.yml"><img src="https://github.com/Starfie1d1272/Mizar/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI 检查状态" /></a>
  <a href="docs/guide/quick-start.md"><img src="https://img.shields.io/badge/Windows-0078D4" alt="桌面平台：Windows" /></a>
  <a href="https://github.com/Starfie1d1272/Mizar/releases"><img src="https://img.shields.io/github/v/release/Starfie1d1272/Mizar" alt="最新发布版本" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--only-2563EB" alt="许可证：AGPL-3.0-only" /></a>
</p>

<p align="center">
  <a href="https://github.com/Starfie1d1272/Mizar/releases/latest"><strong>下载 Windows 安装包</strong></a> ·
  <a href="docs/guide/quick-start.md">快速开始</a> ·
  <a href="docs/screenshots/README.md">产品图集</a> ·
  <a href="docs/guide/product.md">产品介绍</a> ·
  <a href="docs/README.md">全部文档</a>
</p>

Mizar 是一套为校园与社区 CS2 赛事打造的开源现场制播系统。它把比赛资料、自动节目编排、赛事视觉包装、大雷达、提前观察辅助、节目音乐与 OBS 音画管理收进同一块桌面工作台——**即使只有一两名同学兼任导播、OB 与解说，也能稳稳跑完一场结构完整的职业级转播。**

![Mizar 制播工作台](docs/screenshots/showcase/workspace-live.png)

_一屏掌控真实 CS2 画面、WebGL 2 大雷达、八场景节目底栏、音乐控制与 OBS 播出缩略图。[浏览完整产品图集](docs/screenshots/README.md)。_

## 下载与更新

- **推荐下载**：前往 [GitHub Releases](https://github.com/Starfie1d1272/Mizar/releases/latest) 获取 `-WebInstaller.exe` 轻量安装器（Windows x64），安装后支持**空闲时后台自动准备更新**，侧边栏一键重启切换，始终保留比赛资料与配置。
- **便携与离线**：同发布页提供完整离线安装包与便携 ZIP（解压即用，数据保存在目录内 `state/`）。
- **基础环境**：Windows x64、CS2 观战客户端、OBS Studio 32 或 33 稳定版。详细步骤见[快速开始](docs/guide/quick-start.md)。

## 为什么选择 Mizar

### 1. 全流程自动制播，而不是孤立的局内 HUD

从赛前等待、地图禁选（BP）、对阵开场、局内 HUD、半场数据、单图结果、图间统计到整场结果，Mizar 根据 CS2 实时进展与赛事资料自动推进八个节目场景、联动 OBS 切换，并按比赛阶段自动播放七组内置或自定义节目音乐；配合可选 MulNX 组件，还可按阶段编排地图运镜。

**自动推进，但你永远掌握控制权**：临场需要调整时，点击场景或音乐即可立刻手动接管，由你决定何时恢复自动。

![地图禁选依次展开](docs/screenshots/showcase/program-veto.gif)

_禁用、选择与决胜地图依次呈现，与对阵开场和局内画面无缝衔接。[查看开场与赛果画面](docs/screenshots/README.md#2-节目包装全流程)。_

### 2. 为现场 OB 与解说打造的实战工具

- **私有提前观察辅助**：内置独立原生 Rust 无头观战组件（Headless Observer），按节目延迟在工作台左栏提前数秒预告击杀槽位与选手，帮 OB 提前切出关键视角；数据链路与正式播出、OBS 及网站严格隔离，绝不剧透给观众。
- **局内信息增强**：五套 HUD 均支持 **C4 爆炸伤害估算**（倒计时最后 10 秒提示预计伤害）、主武器弹匣余量高亮与可选 ALL 公共聊天上屏。
- **解说与观战托管**：由 Mizar 启动 CS2 时自动准备无边框工作台布局、数字键 1–9/0 观战槽位与 H 键切换原生 HUD，结束制作后自动恢复你原有的画质、帧率与键位。

![工作台大雷达与私有提前观察提示](docs/screenshots/showcase/observer-hint.png)

_左栏大雷达下方独立显示提前击杀倒计时，仅制作人员可见，不进入 OBS 正式输出。_

### 3. 职业级视觉包装，开播前就能零成本彩排

- **五套开箱即用的视觉预设**：默认 **Mizar Pulse** 贯穿赛前到赛后的完整包装，另有参考 EWC、IEM、Perfect World、ESL 视觉语言的四套局内 HUD。支持可视化组件与布局编辑、内置 EPL 实景回放预览，以及导出 `.mizar-hud.json` 分享给队友。
- **开播前 Demo 试播**：无需创建赛事或等待真实比赛，直接载入任意本地 `.dem` 文件即可在隔离环境中完整检查 HUD、雷达、OBS 音画与运镜，不污染正式比赛库与网站数据。
- **一体化音频与场景管理**：在专用「Mizar 制播」OBS 场景集合内统一管理四路音源（游戏、其他解说、麦克风、节目音乐）与单曲试听；基于 OBS 32+ 原生同设备回采去重，同时保留你在集合中添加的自定义来源。

![Cache 实机画面叠加 Mizar Pulse HUD](docs/screenshots/program/06-gameplay-hud.png)

_真实校园赛事局内实机呈现。[对比全部五套 HUD 风格](docs/screenshots/README.md#3-五套-hud-风格对比)。_

### 4. 本地优先，也能无缝连接赛事生态

无需任何外部服务器，在本机即可完成赛事、队伍、名单与 BP 管理。接入 **RivalHub** 后，可直接复用官方赛程、名单与 BP 资料，并将局内实时状态与公共雷达回传给赛事网站；其他赛事平台也可通过[公开协议](docs/reference/protocol.md)适配接入。

从 RivalHub 的赛事运营，到 Mizar 的现场制播，再到 [DAK](https://github.com/Starfie1d1272/cs2-demo-analysis-kit) 的赛后分析，让一场比赛的台前幕后自然贯通。

## 首次使用：四步跑通第一场转播

1. **安装并打开准备中心**：运行安装器后打开 Mizar，在「本场」页创建一场本地比赛（只需填写双方队名与赛制），或授权连接 RivalHub 选择已有赛程。
2. **用 Demo 试播验一遍音画**：点击「Demo 试播」载入本地 `.dem`（或直接在「HUD 与画面」查看内置实景回放），确认 HUD 风格、OBS 画面与四路声音都正常。
3. **打开工作台并连接 GoTV**：在 OBS 启用 WebSocket 后点击「打开工作台」，Mizar 自动准备游戏窗口、GSI 与 OBS 场景；在「GoTV 连接」填入赛事方提供的地址即可进入观战。
4. **从容开播、安全收尾**：核对首发与地图后即可推流；赛后点击「结束本次制作」，自动退出受管 CS2 并恢复原有游戏设置与 OBS 场景。

完整操作指引见[快速开始](docs/guide/quick-start.md)，异常排查与恢复见[常见问题与故障恢复](docs/guide/troubleshooting.md)，适用范围见[产品介绍](docs/guide/product.md)。

## 开源与致谢

Mizar 使用 [AGPL-3.0-only](LICENSE) 许可证，欢迎试用、[反馈问题](https://github.com/Starfie1d1272/Mizar/issues)和[参与开发](CONTRIBUTING.md)。

感谢开源社区的 HUD、雷达与制播实践；CS2 资源处理使用 [ValveResourceFormat](https://github.com/ValveResourceFormat/ValveResourceFormat)。项目与相关赛事品牌无隶属或背书关系。依赖、字体和素材权利见[第三方说明](THIRD-PARTY-NOTICES.md)，研究来源见[参考项目](docs/reference/references.md)。
