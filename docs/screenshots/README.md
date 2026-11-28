# Mizar 产品图集

本页展示 Mizar 当前版本的 8 组核心产品画面，覆盖从赛前准备、自动节目编排、五套 HUD 风格到现场观察辅助与音频控制的完整制播链路。

## 1. 现场制播工作台

真实 CS2 画面、WebGL 2 大雷达、比赛摘要、节目音乐控制、八场景底栏与 OBS 画面缩略图集中在同一屏幕，适配不同桌面分辨率与缩放比例。

![Mizar 制播工作台](workspace-pulse.png)

## 2. 自动节目流程

赛前等待、地图禁选（BP）、对阵开场、局内 HUD、半场、单图结果、图间统计与整场结果沿同一视觉语言自动衔接。

![地图禁选动画](program-veto.gif)

_地图禁选依次展开。[查看静态画面](program-veto.png)。_

![对阵开场动画](program-opening.gif)

_对阵开场平滑衔接到局内画面。[查看静态画面](program-opening.png)。_

![单图赛果画面](program-map-result.png)

_单图结束自动切换赛果展示，突出已确认胜方与系列赛比分。_

## 3. 局内实机与五套 HUD 风格

默认 **Mizar Pulse** 提供贯穿全场的节目包装，另有四套参考 EWC、IEM、Perfect World、ESL 赛事视觉语言的局内 HUD 预设，支持可视化编辑与 `.mizar-hud.json` 分享。

### 真实赛场叠加效果（Mizar Pulse）

![Cache 实机画面叠加 Mizar Pulse HUD](hud-live-cache.png)

### 五套 HUD 风格

以下五套预设叠加在同一张标准 Inferno 实机底图上，便于直接对比信息密度与视觉风格：

#### Mizar Pulse

![Mizar Pulse](hud-pulse.png)

#### EWC 风格

![EWC 风格](hud-ewc.png)

#### IEM 风格

![IEM 风格](hud-iem.png)

#### Perfect World 风格

![Perfect World 风格](hud-pw.png)

#### ESL 风格

![ESL 风格](hud-esl.png)

## 4. 私有提前观察辅助

内置独立原生 Rust 无头观战组件，在大雷达下方按节目延迟提前预告击杀槽位与选手，仅工作台可见，与正式 OBS 输出完全隔离。

![大雷达与私有提前观察提示](observer-hint.png)

## 5. 首次准备中心

集中展示当前比赛、赛前资料与 BP 状态、HUD 预览以及「Demo 试播」「打开工作台」等主入口。

![本场准备中心](preparation-home.png)

## 6. 比赛库

本地赛事与 RivalHub 赛事共用同一套列表与详情布局，浏览候选比赛不打断当前制作。

![比赛库与首发名单](match-library.png)

## 7. HUD 与资源编辑

内置 EPL 实景回放供实时预览，编辑草稿与正式播出严格分离，保存并明确启用后才影响在线画面。

![HUD 编辑器选中组件](hud-editor.png)

## 8. 音频与节目音乐控制

统一管理七组阶段音乐、单曲试听与四路音源控制；配合 OBS 32+ 原生同设备回采去重，减少现场音路配置负担。

![声音与音乐设置](audio-control.png)

---

### 历史评审归档

以下子目录保留历史版本与专项 PR 的验收截图证据，不作为当前产品门面展示：

- [比赛库统一布局对照](shared-match-library/README.md)
- [PR #413 2K 验收图集](pr413-main-review/README.md)
- [早期 16:9 桌面界面图集](desktop-16x9/README.md)
- [图集来源元数据](provenance.json)
