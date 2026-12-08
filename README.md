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

Mizar 是一套起源于校园赛事、面向个人与小型制作团队的开源一体化 CS2 制播系统。它把比赛准备、实时观战、节目编排、赛事视觉与 OBS 音画管理整合进同一套桌面工作流——**把重复繁琐的制作工作交给软件，把注意力留给比赛本身。**

![Mizar 制播工作台](docs/screenshots/showcase/workspace-live.png)

_一屏直达真实 CS2 画面、左栏超大雷达、左下角 OBS 播出画面确认、八场景节目底栏与音乐控制。[浏览完整产品图集](docs/screenshots/README.md)。_

## 下载与环境

- **推荐安装**：前往 [GitHub Releases](https://github.com/Starfie1d1272/Mizar/releases/latest) 下载 `-WebInstaller.exe` 轻量安装器（Windows x64），安装后支持空闲时后台自动准备更新，侧边栏一键重启切换，升级保留比赛资料与配置。
- **离线与便携**：同发布页提供完整离线安装包与便携 ZIP（解压即用，数据保存在目录内 `state/`）。
- **基础环境**：Windows x64、CS2 观战客户端、OBS Studio 32 或 33 稳定版。详细步骤见[快速开始](docs/guide/quick-start.md)。

## 一场比赛，从准备到收尾

### 1. 开播前：备好资料、挑好包装、用 Demo 先彩排

- **本地就能办赛**：无需搭建外部服务器，在本机即可管理赛事、队伍、名单与 BP；也支持通过「资源管理」统一整理 HUD、场景、音乐、运镜与播出方案。
- **五套开箱即用的视觉预设**：默认 **Mizar Pulse** 覆盖赛前、BP、对阵开场、局内 HUD、半场、图间到赛果的统一包装；另有参考 EWC、IEM、Perfect World、ESL 风格的四套局内 HUD。支持可视化组件与布局编辑、内置 EPL 实景回放预览，以及导出 `.mizar-hud.json` 分享给队友。
- **无需真实比赛即可彩排**：点击「Demo 试播」载入当前 CS2 可正常播放的本地 `.dem` 文件，在隔离环境中提前核对 HUD、大雷达、OBS 音画与可选运镜，不污染正式比赛库与网站数据。
- **一键备好专用环境**：进入工作台时自动准备 CS2 窗口、GSI 配置与专用「Mizar 制播」OBS 场景集合，不改动你的其他个人 OBS 场景集合。

### 2. 比赛中：一屏掌控全局，顺手细节替 OB 和解说省心

- **超大雷达与左下角实时播出确认**：工作台左栏提供高可读性的超大雷达（含楼层、烟雾与燃烧弹显示），左下角直接呈现 OBS 当前播出画面缩略图，不用切出窗口就能随时确认观众看到的画面。
- **自动切场、数据轮播与节目音乐**：根据 CS2 实时进展与赛事资料自动衔接八个节目场景，支持赛前对阵、地图顺序与阵容统计轮播，按比赛阶段自动播放七组内置或自定义节目音乐，并可搭配可选 MulNX 组件编排地图运镜。临场需要调整时，点击场景或音乐即可立刻手动接管，由你决定何时恢复自动。

![从 BP 经对阵开场衔接到局内 HUD](docs/screenshots/showcase/program-opening.gif)

_BP、对阵开场与局内 HUD 沿同一套视觉语言连续衔接。[查看对阵开场静帧](docs/screenshots/showcase/program-opening.png) · [查看全部 10 阶段节目画面](docs/screenshots/README.md#2-节目包装全流程)。_

- **为现场 OB 与解说打磨的实用小工具**：
  - **私有提前击杀提示**：当赛事提供较早观战源并配置节目延迟后，Mizar 会在左栏大雷达下方提前倒计时提示即将发生的击杀槽位与选手，帮 OB 提前切出关键视角；提示内容与正式 OBS 播出及网站公开画面完全分开。
  - **局内信息增强**：五套 HUD 均支持 **C4 爆炸伤害估算**（倒计时最后 10 秒提示预计伤害）、主武器弹匣余量高亮与可选 ALL 公共聊天上屏。
  - **顺手的观战快捷键**：通过 Mizar 启动 CS2 时自动加载解说键位——**H 键**一键切换游戏自带 HUD，**数字键 1–9、0** 切换观战槽位。

![工作台大雷达与私有提前观察提示](docs/screenshots/showcase/observer-hint.png)

_左栏超大雷达与道具显示下方独立呈现提前击杀倒计时，仅工作台可见，不进入 OBS 正式输出。_

![地图禁选依次展开](docs/screenshots/showcase/program-veto.gif)

_10 步 BO3 地图禁选依次展开。[查看禁选完成静帧](docs/screenshots/program/05-veto.png) · [对比全部五套 HUD 风格](docs/screenshots/README.md#3-五套-hud-风格对比)。_

### 3. 收尾与赛事生态：安全恢复，独立可用也能联动平台

- **正常收尾与异常可恢复**：比赛结束后点击「结束本次制作」，Mizar 会退出由它启动的 CS2，并恢复之前调整过的游戏设置与进入前的 OBS 场景集合（不会擅自停止推流或录像）；如遇输出占用或配置冲突，会保留恢复记录并提供明确恢复入口。
- **独立可用，按需串联赛事生态**：Mizar 作为独立工具即可完成完整本地转播。需要赛事网站协同（包括未来可自部署的赛事平台）时，接入 **RivalHub** 可直接复用官方赛程、名单与 BP，并向网站同步局内实时状态与公共雷达；赛后还可结合 [DAK](https://github.com/Starfie1d1272/cs2-demo-analysis-kit) 进行 Demo 分析，其他平台也可通过[公开协议](docs/reference/protocol.md)接入。

## 四步跑通第一场转播

1. **安装并新建比赛**：打开 Mizar，在「本场」页创建本地比赛（只需填写双方队名与赛制），或授权连接 RivalHub 选择已有赛程。
2. **用 Demo 试播提前核对**：在「Demo 试播」载入本地 `.dem`，并在 OBS 中检查实际节目画面、四路音源电平与录制试听。
3. **打开工作台并连接 GoTV**：在 OBS 启用 WebSocket 后点击「打开工作台」，Mizar 自动准备游戏窗口、GSI 与专用 OBS 场景集合；在「GoTV 连接」填入赛事方提供的地址进入观战。
4. **核对开播、安全收尾**：识别首发并确认地图后开始推流；赛后点击「结束本次制作」完成收尾与配置恢复。

完整操作指引见[快速开始](docs/guide/quick-start.md)，异常排查与恢复见[常见问题与故障恢复](docs/guide/troubleshooting.md)，能力与边界说明见[产品介绍](docs/guide/product.md)。

## 开源与致谢

Mizar 使用 [AGPL-3.0-only](LICENSE) 许可证，欢迎试用、[反馈问题](https://github.com/Starfie1d1272/Mizar/issues)和[参与开发](CONTRIBUTING.md)。

Mizar 的版本化 CS2 游戏数据、官方雷达素材、WebGL 2 雷达渲染与零依赖 GSI 协议解析基于共享基础设施 [cs2-toolkit](https://github.com/Starfie1d1272/cs2-toolkit)（`@cs2-toolkit/game-data`、`@cs2-toolkit/assets`、`@cs2-toolkit/radar`、`@cs2-toolkit/gsi`）。

感谢开源社区的 HUD、雷达与制播实践；CS2 资源处理使用 [ValveResourceFormat](https://github.com/ValveResourceFormat/ValveResourceFormat)。项目与相关赛事品牌无隶属或背书关系。依赖、字体和素材权利见[第三方说明](THIRD-PARTY-NOTICES.md)，研究来源见[参考项目](docs/reference/references.md)。
