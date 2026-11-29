# Assets Notice

## 1. 自有代码与游戏素材的许可隔离

- **自有代码**：`cs2-toolkit` 内的所有原创代码（含 `@cs2-toolkit/assets` 的 TypeScript 运行时、兼容校验、图像加载器与 `cs2-assets` CLI）采用 `MIT OR Apache-2.0` 双许可（见 [LICENSE-MIT](./LICENSE-MIT) 与 [LICENSE-APACHE](./LICENSE-APACHE)）。
- **核心包零二进制隔离**：`@cs2-toolkit/game-data`（纯 JSON）与 `@cs2-toolkit/radar`（纯 TypeScript / WebGL 2 渲染核）保持**零二进制游戏素材**。
- **Valve / Counter-Strike 2 提取素材**：本仓库 `assets/cs2/` 归档及 `@cs2-toolkit/assets` 随包分发的雷达底图 PNG 与 `vsvg_c` 武器/道具图标 SVG **不适用** `MIT OR Apache-2.0` 代码许可（manifest 中显式标记 `coveredByToolkitCodeLicense: false`、`sourceTier: "valve-extracted"`、`rightsHolder: "Valve Corporation and applicable licensors"`）；相关知识产权、商标与版权归 **Valve Corporation** 及适用权利人所有。
- **非官方背书声明**：本仓库及 `@cs2-toolkit/assets` 对 Valve 提取素材的归档、分发、工具支持或元数据记录，**不代表也不构成** Valve Corporation 的官方背书、赞助或关联关系。

## 2. 素材边界与再分发风险说明

1. **随仓归档与 `@cs2-toolkit/assets` 开箱分发**：
   - 仓库 `assets/cs2/build-26879581/` 归档完整 Build `26879581` 官方提取产物（57 张雷达底图 PNG + 101 个装备/图标 SVG）。
   - `@cs2-toolkit/assets` 仅打包已校准的 10 张竞技地图（13 张 `role: "main"` 雷达底图 PNG）与匹配 `game-data` 物品目录的 70 个竞技武器/匕首/道具/装备 SVG 图标，供 Web/桌面应用开箱即用。
   - **再分发风险边界**：任何下游产品或第三方开发者在商业产品、公开网站或衍生发行版中再分发 Valve 提取素材时，须自行评估并承担遵守 Valve 适用条款与相关知识产权法规的责任；若下游宿主不希望随产物分发二进制游戏素材，可不依赖 `@cs2-toolkit/assets` 或仅消费其 TypeScript 契约并改用本地提取/自定义底图。
2. **用户本地 VPK 提取**：
   - 提供 `cs2-assets extract` CLI（基于固定 `Source2Viewer-CLI` 工具链），由使用者在遵守 Valve 适用条款的前提下自行从本地 CS2 客户端提取并校验素材。
3. **第三方字体 / 图标 / 品牌资源**：
   - 未取得明确、可验证的兼容分发许可前，**严禁迁入 `cs2-toolkit`**（包括但不限于赛事品牌资产、队伍 Logo、ESL `legend-bold.woff2`、LexoRadar `overlay4.zip` 来源的 `playerBg.png` / `shootFire.png` 等权利不明素材）。

## 3. 素材 Provenance 登记表

### Build `26879581`（CS2 AppID 730）

- **完整清单**：[assets/cs2/build-26879581/assets-manifest.json](./assets/cs2/build-26879581/assets-manifest.json)（共 158 项：57 张雷达底图 PNG + 101 个设备/图标 SVG；全部雷达条目已记录 `geometricTransform: "none"`）。
- **`@cs2-toolkit/assets` 竞技核心底图（10 张竞技地图 / 13 个 `main` 图层，与 `@cs2-toolkit/game-data@0.1.1` 100% 对齐）**：

| 地图与楼层                | VPK 源路径                                                                               | `vtexSha256`                                                       | `outputSha256` (PNG)                                               |
| ------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `de_ancient` (`default`)  | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_ancient_radar_psd.vtex_c`       | `944dcf2cbbc7afb6bb3051a8e257ce8cb30552769b017a48fb2dd8603ca1d13f` | `9d0bf62fa557ab13a0b474b21c13a37d16d9b478b24bff2efb1c0adcef242b36` |
| `de_anubis` (`default`)   | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_anubis_radar_psd.vtex_c`        | `737a5548303d284080a3eb43ae5142e49c171373ea64c4eec0ef2bf3f06e3798` | `819b6fe5576dbc05910ab2c41cbd08a96bf33a57c792e50b0efea254fec156ba` |
| `de_cache` (`default`)    | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_cache_radar_psd.vtex_c`         | `d4e20d83760e4e3c5e9b46f674b39c4416cb81f006cb4ebe0efe09e3c1f7b850` | `1756373cdda4cfcfcf31870116d03b18594eb2b85a6eacb84adecf8537db8802` |
| `de_dust2` (`default`)    | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_dust2_radar_psd.vtex_c`         | `86c0669d0081aa5ba44954dcbde5e414dc33d2555ffebb6f538458343695e9fc` | `50f6ff350c3deb778121c47247e7102893fe72c81b7faed2994ff2644b0ee92c` |
| `de_inferno` (`default`)  | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_inferno_radar_psd.vtex_c`       | `08c7e7062434f8bfed07b58b30bdbb200e2fb9dae6b95b655296079789b6da12` | `2a2a45906fe31deb0d06738f1ca20b5cd92c45f5679eef6615b675fdccd6db52` |
| `de_mirage` (`default`)   | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_mirage_radar_psd.vtex_c`        | `00171ef3ee89d12038db8341c05c3adcba1d78e9d86371b7586bca921547d6a4` | `ea062c0cc3371db74016e6461c50734522563c7d30b9585e93192b80cb28ed12` |
| `de_nuke` (`default`)     | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_nuke_radar_psd.vtex_c`          | `2f91d959876d7f297e790f50f14b6a566fcefef3348fe80c05a132da6f935441` | `f6ca03bbb356806d1c70c9fd6959d6ea4d5c3f212d77619f8d926c201f539b93` |
| `de_nuke` (`lower`)       | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_nuke_lower_radar_psd.vtex_c`    | `f639b4581b4aee2ea5c48a9bb29ca4d824c6ab0998cc66692d4652f945c79a7f` | `8d3411bd549d07f3e1fbd64a6a6eb75fa4639312d8a41f0f4c6e4b675535c901` |
| `de_overpass` (`default`) | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_overpass_radar_psd.vtex_c`      | `9f7966f0432976a767b453af821bf8f8b27931d5cfffe87e23e4f892adf2807f` | `b2f94ed92a713b5d61b4462ce7139e3253a3bfbbefea4ecbfdb4447a9160defc` |
| `de_train` (`default`)    | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_train_radar_psd.vtex_c`         | `48fbd90340b1044cb87e24a9ea7176f505f9e3008723adf786f9ab07af4979e6` | `7d4e69ebbc5c4ece9b709e33f66748f69bc070ee3ec9d009c360ce0bf08ae4a4` |
| `de_train` (`lower`)      | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_train_lower_radar_psd.vtex_c`   | `1645976737a4e1f918706640e60403fe694655eead0e5789bb8e402bc4cdc7e1` | `6d44de977cd118fdfefc12990cb90e863d98b2d908af589a4e35bc656d579e6e` |
| `de_vertigo` (`default`)  | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_vertigo_radar_psd.vtex_c`       | `fe1a2e5ceb0c251ee4525a541166de77c9ed733d678e979529c6465274ac8352` | `ad9617e1c98491fbbbef15c5c7a46f66926923f69d6732a9fc9bad23077a302a` |
| `de_vertigo` (`lower`)    | `game/csgo/pak01_dir.vpk:panorama/images/overheadmaps/de_vertigo_lower_radar_psd.vtex_c` | `8624b80f3adcff621082b279e34e1fb289cff16c02f020f8ac75ecae82839f0f` | `2b6a90f19d3009bd9f97457f99f7d17cde70d2a4793b5db56bff97586c2eadbb` |

- **`@cs2-toolkit/assets` 竞技物品图标**：共 70 个 SVG（按 `@cs2-toolkit/game-data` 物品目录过滤，覆盖全部 7 个雷达核心图标 `weapon_smokegrenade`、`weapon_flashbang`、`weapon_hegrenade`、`weapon_decoy`、`weapon_molotov`、`weapon_incgrenade`、`weapon_c4` 及竞技枪械/匕首/装备），逐项 `vpkPath`、源 `.vsvg_c` SHA-256 与输出 `.svg` SHA-256 均登记于 [assets-manifest.json](./assets/cs2/build-26879581/assets-manifest.json) 与 `@cs2-toolkit/assets/manifest`。
