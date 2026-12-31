# @atlasforge/mobile — AtlasForge 移动 SDK

第 3 期移动 SDK。**暂定线 React Native**（`@maplibre/maplibre-react-native` v11）；
D3 真机三项（PMTiles 本地源 / 离线查询 / 千级标注帧率）**未验证、门禁未闭环**，
选型证据与真机清单见 [`docs/MOBILE-D3.md`](../../docs/MOBILE-D3.md)。
移动默认 2D、无 3D 地形（D3 锁定口径）；坐标 WGS84 单包（D1）。

## 分层

| 入口 | 内容 | 依赖 |
|---|---|---|
| `@atlasforge/mobile` | 纯逻辑核心：离线包清单/校验/版本、PMTiles 结构校验、离线 style 生成、标注/图层/Scene 渲染数据、离线查询索引、轨迹渲染与回放、事件桥接、控制器 | 仅 `@atlasforge/core`，Node 可单测 |
| `@atlasforge/mobile/react-native` | RN 组件层 `AtlasMapView`（Map/Camera/GeoJSONSource/Layer/Marker 薄封装） | peer: `react`、`react-native`、`@maplibre/maplibre-react-native@^11.5.2`（可选 peer，纯逻辑不用装） |

事件名/载荷、Scene 协议、数据客户端全部复用 `@atlasforge/core`，与 Web 同名同义
（`feature:click`、`boxselect`、`track:playback`、`map:load`/`map:error` …）。

## 核心 API 速览

```ts
import {
  AtlasMobileController, validatePackImport, generateProbeAnnotations,
} from "@atlasforge/mobile";
import { AtlasMapView } from "@atlasforge/mobile/react-native";

const controller = new AtlasMobileController();
controller.bus.on("feature:click", (p) => { /* p.lngLat, p.features */ });

// 1) 离线包导入校验（文件 IO/哈希经适配器注入，真机接 RNFS/expo-file-system）
const report = await validatePackImport(packAdapter, { installed: currentManifest });
if (!report.ok) { /* report.verify / report.plan 明示原因，不部分导入 */ }

// 2) 离线 style：底图源改写为 pmtiles://file:// 本地源，terrain 剔除、挤出隐藏
const prepared = controller.prepareOfflineMap(
  report.manifest, "file:///data/atlasforge/packs/lujiazui", styleJson);

// 3) 千级标注走 GeoJSON 图层（聚合展示），不用逐个 View Marker
const source = controller.annotationSource(
  generateProbeAnnotations(5000, report.manifest.basemap.bounds), { cluster: true });

// 4) 离线查询：注册快照数据集后 bbox/点半径/文本查询（预览级判定）
await controller.registerDataset({ layerId: "park", snapshotId, snapshotVersion, features });
const hit = controller.queryBBox([121.49, 31.225, 121.52, 31.255]);

// 5) Scene / 轨迹
const sceneData = await controller.loadScene(sceneJson);   // core 协议校验
const trackData = controller.loadTrack("t1", points, { gaps });
controller.player.play(); await controller.tickPlayback(Date.now());
```

```tsx
<AtlasMapView
  mapStyle={prepared.style}
  camera={prepared.camera}
  sources={[source, sceneData.source, trackData.source]}
  attribution={prepared.attribution}   // ODbL 署名界面必显
  controller={controller}              // 点选/加载事件自动进总线
/>
```

## 离线包形态

```
pack/
  manifest.json        format=atlasforge-offline-pack（见 src/offline-pack.ts）
  basemap.pmtiles      底图单文件（pmtiles://file:// 本地源）
  style.json           底图样式（源将被改写为本地源）
  glyphs/{fontstack}/{range}.pbf   可选，文字标签字形
  sprites/sprite.{json,png}        可选，图标
  data/<layer>.geojson             图层快照导出（离线查询数据源）
  scenes/<name>.json               可选，Scene 协议场景
```

- 底图 manifest 与 `pipeline/make_manifest.py` 产物对齐，
  `normalizeBasemapManifest()` 可直接收编既有 `manifest.json`。
- PMTiles 源不走 MapLibre Native offline pack 下载/缓存（官方明示不支持），
  离线包由本包自研管理：清单校验 → 逐文件字节数/sha256 核对 → 版本计划
  （降级默认阻断）→ 调用方落盘原子替换。
- 导入前可用 `validatePmtilesStructure()` / `decodePmtilesDirectory()`
  在设备上先验包结构，不等渲染失败才发现坏包。

## 构建与测试（独立可跑）

```bash
cd packages/mobile
npm test              # tsc 构建（纯逻辑 + RN 组件）+ node --test（21 项）
npm run bench         # 桌面等价基准：千级标注构建/索引/查询耗时（非真机帧率）
npm run typecheck     # 纯逻辑 + RN 组件类型检查
npm run typecheck:example
```

- `typescript` 为 devDependency；在仓库内经根 `node_modules` 提升可用，
  脱离仓库单独使用时先 `npm install`（含 `@atlasforge/core`，其
  `dist/` 须已构建——仓库内 core 已构建）。
- RN 组件层在本仓库无 react/react-native 依赖，用 `types/react-native-stubs.d.ts`
  最小结构桩做 tsc 校验（桩不进发布包）；真机集成以绑定自身类型为准复核。
- 根 `package.json` workspaces 整合由协调者负责，本包自带 `package.json`，
  不依赖根 workspace 修改即可独立 `npm test`。

## 示例应用

`example/`：Expo 最小 App 源码 + 构建说明（依赖版本、离线包放置、真机构建步骤）。
**未真机运行**，不冒充已验证；真机三项按 `docs/MOBILE-D3.md` 清单执行后回写定案。
