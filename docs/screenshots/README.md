# Mizar 产品图集

按真实制播视角整理的当前版本产品图集，分为四个目录：

- `showcase/`：核心主视觉与现场辅助（2K 实况制播工作台、BP 禁选动图、对阵开场动图、私有提前观察提示）
- `program/`：节目包装全流程（赛前等待 → 对阵总览 → 地图顺序 → 阵容对比 → BP → 局内 HUD → 半场 → 单图结果 → 图间统计 → 整场结果）
- `hud-styles/`：五套内置 HUD 风格对比（Mizar Pulse / EWC / IEM / Perfect World / ESL）
- `app-ui/`：桌面端控制界面全览（本场准备、比赛库、比赛资料、队伍名单、HUD 目录与编辑器及全部 7 个设置子页）

## 1. 制播工作台与现场辅助

真实 CS2 游戏画面、WebGL 2 大雷达、比赛摘要、节目音乐控制、八场景底栏与 OBS 播出缩略图集中在同一屏幕。

![Mizar Pulse 实况制播工作台](showcase/workspace-live.png)

### 私有提前观察辅助

内置独立原生 Rust 无头观战组件，在大雷达下方按节目延迟提前预告击杀槽位与选手，仅工作台可见，与正式 OBS 输出完全隔离。

![大雷达与私有提前观察提示](showcase/observer-hint.png)

### 地图禁选与对阵开场

地图禁选依次展开，随后通过对阵动画进入局内画面，形成连贯的节目开场。

![地图禁选动画](showcase/program-veto.gif)

_10 步 BO3 地图禁选依次展开。[查看完成态静帧](program/05-veto.png)。_

![对阵开场动画](showcase/program-opening.gif)

_对阵开场平滑衔接到局内画面。[查看对阵开场静帧](showcase/program-opening.png)。_

## 2. 节目包装全流程

对应 8 个可控节目场景的 10 个视觉阶段画面（其中 02 赛前对阵、03 地图顺序、04 阵容对比为赛前对阵轮播呈现）：

| 阶段        | 画面                                         | 阶段                      | 画面                                               |
| ----------- | -------------------------------------------- | ------------------------- | -------------------------------------------------- |
| 01 赛前等待 | [01-waiting.png](program/01-waiting.png)     | 06 局内 HUD（Cache 实机） | [06-gameplay-hud.png](program/06-gameplay-hud.png) |
| 02 赛前对阵 | [02-matchup.png](program/02-matchup.png)     | 07 半场数据               | [07-halftime.png](program/07-halftime.png)         |
| 03 地图顺序 | [03-map-order.png](program/03-map-order.png) | 08 单图结果               | [08-map-result.png](program/08-map-result.png)     |
| 04 阵容对比 | [04-lineups.png](program/04-lineups.png)     | 09 图间统计               | [09-intermap.png](program/09-intermap.png)         |
| 05 地图禁选 | [05-veto.png](program/05-veto.png)           | 10 整场结果               | [10-match-result.png](program/10-match-result.png) |

## 3. 五套 HUD 风格对比

默认 **Mizar Pulse** 提供从赛前到赛后的统一节目包装；其余四套预设提供各具特色的局内 HUD，支持可视化编辑与 `.mizar-hud.json` 分享。操作步骤见[HUD 风格、资源管理与预设分享](../guide/quick-start.md#hud-风格资源管理与预设分享)。

以下五套预设叠加在同一张 Inferno 画面上，便于直接对比信息密度与视觉风格：

### Mizar Pulse

![Mizar Pulse](hud-styles/01-pulse.png)

### EWC

![EWC 风格](hud-styles/02-ewc.png)

### IEM

![IEM 风格](hud-styles/03-iem.png)

### Perfect World

![Perfect World 风格](hud-styles/04-pw.png)

### ESL

![ESL 风格](hud-styles/05-esl.png)

## 4. 桌面端控制界面全览

| 页面             | 截图                                                | 页面                 | 截图                                                        |
| ---------------- | --------------------------------------------------- | -------------------- | ----------------------------------------------------------- |
| 准备中心         | [01-home.png](app-ui/01-home.png)                   | 设置 · 游戏与观战    | [07-settings-gsi.png](app-ui/07-settings-gsi.png)           |
| 比赛库           | [02-library.png](app-ui/02-library.png)             | 设置 · OBS 连接      | [08-settings-obs.png](app-ui/08-settings-obs.png)           |
| 比赛资料         | [03-match-details.png](app-ui/03-match-details.png) | 设置 · 导播提前提示  | [09-settings-observer.png](app-ui/09-settings-observer.png) |
| 队伍名单         | [04-roster.png](app-ui/04-roster.png)               | 设置 · 声音控制      | [10-settings-music.png](app-ui/10-settings-music.png)       |
| HUD 预设目录     | [05-hud-directory.png](app-ui/05-hud-directory.png) | 设置 · 自动运镜      | [11-settings-camera.png](app-ui/11-settings-camera.png)     |
| HUD 编辑器       | [06-hud-editor.png](app-ui/06-hud-editor.png)       | 设置 · RivalHub 联动 | [12-settings-rivalhub.png](app-ui/12-settings-rivalhub.png) |
| 制播工作台（2K） | [workspace-live.png](showcase/workspace-live.png)   | 设置 · 高级设置      | [13-settings-advanced.png](app-ui/13-settings-advanced.png) |

## 5. 图片来源与验证边界

- **真实赛事画面**：`showcase/workspace-live.png`、`showcase/observer-hint.png`、`program/06-gameplay-hud.png` 等取自 2026 NJU Major 校园赛事真实制播环境。
- **示例与预览画面**：`hud-styles/`、`showcase/program-opening.*` 及部分 `program/` 阶段使用仓库内置 EPL 样例数据与回放底图渲染；`app-ui/` 展示当前构建桌面控制界面（部分设置页为未连接 OBS / 未登录 RivalHub 的常态）。
- **拍摄基准与验证边界**：基于 `v1.14.0` 构建整理；本图集仅作产品界面与视觉包装展示，浏览器渲染或样例回放截图不作为 Windows / CS2 / OBS 实机联调验收通过证据。
