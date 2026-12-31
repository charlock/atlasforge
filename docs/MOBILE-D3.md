# D3 移动端框架选型评估（第 3 期）

状态：**暂定 React Native 线实施，D3 门禁未闭环。**
真机三项（PMTiles 本地源加载 / 离线包查询 / 千级标注帧率）**未验证**，
不得据本报告宣称定案；定案须按 §7 真机清单实测后回写
[`DECISIONS.md`](DECISIONS.md) D3。落选线停止投入、不双线并行（D3 锁定口径不变）。

核查日期：2026-12-31。版本/维护/API 覆盖以 npm、pub.dev、MapLibre 官方文档
与 GitHub 发布记录等可核查来源为准（来源清单见 §8），不用记忆中的旧版本。

本环境核查（2026-12-31 实测）：无 Android SDK / emulator / adb / Flutter / Dart /
Java（`which flutter dart adb emulator java` 均无，`ANDROID_HOME` 为空），
只有 Node v24.22.1。故本轮只能做桌面等价实测（§5），真机/模拟器实测未做、明示。

## 1. 决策口径回顾（D3 + 设计约束）

- RN 与 Flutter 绑定各做最小探针，真机实测三项后**只选一条线**定案回写；
  第 3 期开工前置门禁；团队技术栈为次要因素。
- MapLibre Native 正式版无 3D 地形，移动默认 2D、不承诺地形起伏。
- 底图 WGS84 单包（D1）；离线包自研管理；本地源走 `pmtiles://`。
- Scene 协议 / 事件 / 数据客户端在 `@atlasforge/core`（TypeScript），
  Web 与移动同名同义（设计第 9/10/13 章）。

## 2. 候选现状核查

### 2.1 React Native：`@maplibre/maplibre-react-native`

| 项 | 核查结果 |
|---|---|
| 最新版 | **11.5.2**（2026-12-01 发布）；11.5.1（2026-10-29）、11.5.0（2026-10-04）、11.4.0（2026-09-19）、11.0.0（2026-04-17，首个仅新架构版） |
| 维护活跃度 | 仓库最近推送 2026-12-28；近一年 ≥10 个正式版；npm 月下载约 209 万、GitHub 约 685 stars（React Native Directory 口径） |
| MapLibre Native | 默认 **Android 13.6.1 / iOS 6.31.0**（11.4.0 升级，11.5.x 未再升，changelog 与 issue 互证） |
| 平台要求 | React Native ≥0.80、Expo ≥54、React ≥19.1，**仅新架构**；含原生代码，Expo 须 development build（Expo Go 不可用），有 config plugin |
| 包体 | npm 包约 2.19 MB（JS + 原生源码，不含 MapLibre Native 二进制）；APK/IPA 实际增量未测，真机清单记录 |
| 许可证 | MIT（绑定）；MapLibre Native 本体 BSD-2-Clause（见 §6 许可证复核注） |

API 覆盖（v11 官方文档核查）：

- 地图/相机：`Map`（`mapStyle` 接受 URL 或 Style JSON、`onPress`/`onLongPress`、
  `onDidFinishLoadingStyle`、`onDidFailLoadingMap`、attribution/logo/compass 开关、
  ref `queryRenderedFeatures`/`getBounds`/`project`/`unproject`）、
  `Camera`（`initialViewState`、命令式 flyTo/easeTo/fitBounds）。
- 源/图层/标注：`GeoJSONSource`（data 对象或 URL、cluster 系列、
  `onPress` 命中要素冒泡到 `Map`、ref `getClusterExpansionZoom`/
  `setFeatureState` 等）、统一 `Layer type=circle|fill|line|symbol`
  （style-spec `paint`/`layout`/`filter`/`minzoom`/`maxzoom`）、
  `Marker`（RN View，少量交互点）、`ViewAnnotation`、`UserLocation`。
  v11 API 对齐 MapLibre GL JS（`MapView→Map`、`ShapeSource→GeoJSONSource`）。
- 离线：`OfflineManager`/`OfflinePack`（原生 offline region 下载，含暂停）；
  但 **PMTiles 源官方明示不支持 offline pack 下载/缓存**，故本项目离线包
  自研管理（清单/哈希/版本），不依赖 OfflineManager，与设计口径一致。
- PMTiles：绑定本身不做协议处理，靠 MapLibre Native 原生 `pmtiles://`
  （Android 11.7+ / iOS 6.10+，本地文件 `pmtiles://file:///绝对路径`、
  Android assets `pmtiles://asset://<name>`；`pmtiles://` 内 URL 必须完整指定、
  不做相对解析）。绑定默认原生版本（13.6.1/6.31.0）均高于引入版本，
  机制上成立，**真机渲染未验证**。

已知风险（核查发现，须真机清单覆盖）：

- 默认 Android 13.6.1 有已知 ANR：地图视图 detach 后调用
  `setFeatureState`/`queryRenderedFeatures` 可冻结，上游 13.7.1 已修
  （最新 13.8.1），绑定 11.5.1 在 13.8.1 上可编译运行；
  可用 config plugin `android.nativeVersion` 或 gradle 属性
  `org.maplibre.reactnative.nativeVersion` 覆盖。覆盖未经本项目验证，
  真机先按默认版复现/排除，再评估覆盖并回归，不默默改默认宣称修好。
- iOS 默认 6.31.0 落后于 Flutter 线的 iOS 7；feature state 等 API
  在 11.5.0 才补齐，跨平台行为差异须真机双端核对。

### 2.2 Flutter：`maplibre_gl`（flutter-maplibre-gl）

| 项 | 核查结果 |
|---|---|
| 最新版 | **0.28.2**（2026-12-27 发布）；0.28.1（2026-11-24）、0.28.0（2026-11 上旬）、0.27.1（约 2026-09） |
| 维护活跃度 | 发布节奏密（0.28 三版两月内）；pub.dev 约 25 万下载、140 likes、160/160 pub points，publisher 为 maplibre.org |
| MapLibre Native | **Android 13.7 / iOS 7 / GL JS 6.16**（0.28.0 升级；Android 可选 Vulkan，iOS Swift Package Manager） |
| 平台要求 | Flutter ≥3.44、Dart ≥3.12、JDK 21、Android API 24+、iOS 15.5+；Android/iOS/Web，桌面不支持 |
| 包体 | pub 包体积无可比口径核到（原生库经 Gradle/SPM 拉取）；APK/IPA 增量须真机测，不臆测 |
| 许可证 | BSD-3-Clause（pub.dev 标注；LICENSE 含 fork 来源声明） |

API 覆盖：`MapLibreMap` + 命令式 controller；`addGeoJsonSource` +
`addSymbolLayer`/`addCircleLayer` 等 style layer（数据驱动表达式、聚合）；
annotations 便捷层（`addSymbol`/`addCircle`/`addFill`/`addLine` +
`onSymbolTapped` 等，内部仍是 GeoJSON 源+图层，批量须用 batch API）；
offline regions（下载、`exportOfflineDatabase`/`mergeOfflineRegions` 跨设备迁移）；
`queryRenderedFeatures`/`queryRenderedFeaturesInRect`/`querySourceFeatures`；
官方 PMTiles 文档页明示 Android/iOS 由 MapLibre Native 原生处理
`pmtiles://`，离线须把 `.pmtiles` 打包为 asset 以本地路径引用或用
Offline Regions。0.28 起 Android/iOS 经 typed Pigeon 通道、三端行为对齐，
单标注更新约 5 倍提速（发布说明口径，未独立验证）。

代价：Dart 与本仓库 TypeScript core（Scene 校验、事件总线、数据客户端、
轨迹分段、离线包逻辑）零复用，须整套重写并双线维护协议实现，
协议漂移风险靠双份单测对齐——这是客观工程成本，不只是「团队栈偏好」。

### 2.3 Flutter：`maplibre`（flutter-maplibre）——不作为 D3 候选

最新 **0.5.0**（2026-12-22），BSD-3-Clause，声明式标注、离线区域、
PMTiles/MBTiles/MLT、要素查询与事件齐全，六平台一 API。但 0.5 起
渲染引擎由 MapLibre Native 切换为 **mln-rs**（Rust 引擎，经
maplibre-native-ffi 0.202612.5），与本项目「MapLibre Native」设计前提
不一致；且 0.x 大版本刚切换引擎、API 破坏性变更随版发布。
若未来要评估 mln-rs，须另行拍板改设计前提，不在本轮 D3 候选内。

### 2.4 下载量口径注

npm 月下载与 pub.dev 下载统计口径不同（统计窗口/去重规则不一），
只作活跃度旁证，不作选型决定依据；两条线维护均活跃，无停维风险信号。

## 3. 三项探针的机制对照（桌面可核部分）

| 探针 | RN 线机制 | Flutter（maplibre_gl）机制 | 桌面已核 |
|---|---|---|---|
| PMTiles 本地源 | Native `pmtiles://file://`，style 源 URL 改写 | 同左，asset 本地路径 | 样例包结构/目录校验通过（§5）；style 改写单测通过；真机渲染未验 |
| 离线包查询 | 自研：清单/哈希/版本 + 本地 GeoJSON 网格索引（TS，与 core 同语言） | 自研逻辑须 Dart 重写；或用 offline regions 原生库（与 PMTiles 包形态不合） | Node 索引/查询耗时已测（§5）；真机 JS 引擎耗时未验 |
| 千级标注帧率 | GeoJSONSource+circle/symbol 图层原生渲染，cluster 展示聚合；Marker 仅少量 | style layer 同理；annotations 便捷层批量更新 | 数据源构建耗时/体积已测；帧率只能真机测 |

## 4. 暂定选定：React Native 线

理由（按权重）：

1. **core 零翻译复用**：Scene 协议校验、事件总线、AtlasClient、轨迹分段、
   几何工具直接 import，Web/移动同名同义由类型系统保证；
   Flutter 线须 Dart 重写整套协议实现并长期双维护。
2. **API 与 Web 对齐**：v11 组件/图层模型对齐 MapLibre GL JS，
   style-spec paint/layout 同形，Web SDK 的图层规格可平移。
3. **维护与生态**：正式版节奏稳定、月下载量级大、Expo config plugin 齐全；
   许可证 MIT 无再分发冲突。
4. 三项探针机制均成立（原生 pmtiles://、GeoJSON 图层标注、自研离线逻辑），
   无机制性阻断；剩余不确定性集中在真机表现，正是 D3 门禁要测的。

Flutter 线（maplibre_gl）的相对优势如实记录：原生版本更新
（Android 13.7/iOS 7）、offline regions 导出/合并、单标注更新提速。
若真机三项 RN 不达标而 Flutter 探针达标，按 D3 口径改选 Flutter，
本轮纯逻辑层（清单/查询/轨迹算法）可作 Dart 重写的规格与测试向量，
不算沉没成本绑架选型。

**暂定不等于定案**：D3 原口径要求两条线各做最小探针后定案。
本轮只实施 RN 线核心 + 示例；RN 三项真机达标后，是否免 Flutter 探针
直接定案，须主人拍板并回写 DECISIONS，不得实施中悄悄改道。

## 5. 桌面等价实测（已做实，附证据）

环境：Node v24.22.1，本仓库 `packages/mobile`（`npm test` / `npm run bench`）。

### 5.1 PMTiles 样例包结构校验

对象：`deploy/data/pmtiles/lujiazui-sample.pmtiles`
（1,549,334 字节，z10–14，16 瓦片，MVT/gzip，陆家嘴样例包）。

- TS `validatePmtilesStructure` 通过（magic/版本/分段边界/计数自洽），
  中位耗时 0.02 ms；与 `pipeline/verify_pmtiles.py` 结论一致（ok，
  抽样瓦片 MVT 图层/要素数正常）。
- 目录解码（gzip root directory，Node zlib 解压注入）：16 条目，
  runLength 合计 = addressed tiles 16，条目 offset/length 均在 tile-data 段内，
  `findDirectoryEntry` 逐条命中。
- Hilbert tile id 与 `pipeline/pmtiles_codec.py` 交叉核对 7 个坐标全等
  （含 14/13722/6694 → 305316551）。
- 清单 sha256 与文件本体一致（`b728e31d…`，单测实算核对）。
- style 改写单测：服务端 `style.json` 底图源改
  `pmtiles://file:///data/atlasforge/packs/lujiazui/lujiazui-sample.pmtiles`，
  terrain 剔除、fill-extrusion 隐藏、glyphs/sprite 改包内本地路径、
  attribution 保留；在线/相对路径 PMTiles URL 明确拒绝。

### 5.2 千级标注构建与离线查询（Node 基准，中位数）

探针数据：`generateProbeAnnotations` 种子 42、样例包 bounds 内均匀散布；
bbox 查询框 `[121.49,31.225,121.52,31.255]`，limit 500。

| 标注数 | GeoJSON 体积 | 数据源构建 | 索引构建 | bbox 查询（命中） | 点半径 500m 查询 |
|---|---|---|---|---|---|
| 1,000 | 237 KB | 0.19 ms | 5.71 ms | 0.53 ms（261） | 0.06 ms |
| 5,000 | 1.20 MB | 1.13 ms | 11.38 ms | 1.19 ms（1,193，截断明示） | 0.20 ms |
| 10,000 | 2.40 MB | 3.80 ms | 36.55 ms | 2.28 ms（2,461，截断明示） | 0.15 ms |

口径：桌面 Node 桌面 CPU 数据，只证明纯逻辑量级与结果正确性
（命中数可作真机对照向量），**不证明真机帧率/JS 引擎耗时**。
GeoJSON 体积提示：万级标注整包 JSON 约 2.4 MB，真机应分图层/分页喂源
或开 cluster，避免单源大对象反复序列化（真机清单含此项观察）。

### 5.3 单测

`packages/mobile` 内 `npm test` 独立跑通：**21 项全过**
（PMTiles 结构/目录、清单校验/版本/导入、style 改写、标注/Scene/图层、
离线查询、轨迹 gap/回放、事件归一、控制器全流程），
`npm run typecheck:example` 通过（示例源码与 SDK API 对齐，桩类型）。

## 6. 未验证与风险明示

- **真机三项全部未验证**：PMTiles 本地源真机渲染、离线查询真机耗时、
  千级标注真机帧率；Android/iOS 双端均未跑（无设备/模拟器/工具链）。
- RN 组件层 prop 名按 v11 官方文档核查，未经真机编译；
  本仓库用最小类型桩做 tsc 校验，桩不是绑定 API 证据。
- 示例应用未构建运行；`PACK_ROOT_URI`、文件适配器（RNFS/expo-file-system
  + 哈希）为注入骨架，未接通。
- 默认 Android 13.6.1 ANR 风险（§2.1）未复现/未排除；
  原生版本覆盖方案未验证。
- APK/IPA 包体增量、冷启动、内存、耗电均未测。
- glyphs 中文覆盖以仓库 glyphs 包为准（并行工作），移动端文字标签
  真机效果未验；无 glyphs 时 SDK 省略标签层并警告，不留无字形标签。
- 许可证复核注：外部核查 MapLibre Native 本体为 BSD-2-Clause、
  GL JS 为 BSD-3-Clause，仓库 `LICENSES/README.md` 现写
  「MapLibre GL JS / Native BSD-3-Clause」——整合时请协调者按锁定版本
  LICENSE 原文复核回写，本轮不改该文件（非本任务范围）。
- `maplibre`（mln-rs）线未评估真机表现，排除理由是设计前提不符（§2.3），
  不是性能结论。

## 7. 真机实测清单（待主人设备执行后定案回写）

### 7.1 设备与环境

- Android 中端机 1 台（如骁龙 7 系/天玑 8000 系，API ≥33）+
  Android 旗舰 1 台； iPhone 1 台（iOS ≥17）。记录机型/系统/内存。
- 构建：`packages/mobile/example` 按其 README 真机构建
  （Expo development build），记录绑定/原生版本、APK/IPA 体积增量。
- 离线包：样例包（陆家嘴 z10–14）+ 探针标注 1k/5k/10k（种子 42，
  与桌面同数据）；全程飞行模式测离线项。
- 工具：RN Perf Monitor、Android GPU Rendering Profile / Perfetto、
  Xcode Instruments；每项留截图 + 日志 + 原始数据文件。

### 7.2 三项探针与达标线（建议线，主人可调）

**探针 1：PMTiles 本地源加载**

1. 飞行模式冷启动，底图首屏渲染（background+道路+水系可见）；
   记录冷启动到首帧耗时，中端机建议 ≤3 s。
2. z10→14 逐级缩放 + 平移至包边缘：无空白瓦片、无崩溃；
   超出包范围区域明示空白（不假装有数据）。
3. attribution 界面实际显示；文字标签（glyphs）中文正常或明示缺失。
4. 故意改错包路径：应明示 `map:error`，不得空白假装正常。
5. Android 专项：地图页 push/pop 返回后点选（ANR 复现项，§2.1）；
   若复现，覆盖原生 ≥13.7.1 后回归本项全流程并记录。

**探针 2：离线包查询**

1. 导入校验：清单+逐文件哈希核对耗时（样例包 1.5 MB）；
   篡改 1 字节应导入失败并指出文件。
2. 5,000 要素数据集 bbox 查询（框同 §5.2）：结果总数应与桌面一致
   （1,193）；连续 20 次 p95 建议 ≤100 ms（中端机）。
3. 点半径 500 m 查询结果与桌面对照；点选命中要素 id 正确回查。

**探针 3：千级标注帧率**

1. 1k/5k/10k 探针标注分别上图（cluster 开、关各一轮），
   连续平移+缩放手势 30 s，记录平均 fps、1% low、jank 帧占比、内存峰值。
2. 达标线建议：5k cluster 开时旗舰平均 ≥50 fps、中端 ≥30 fps；
   10k 不崩溃、内存不持续增长；cluster 关数据只记录不设线。
3. 点选标注命中率与延迟（点按到 `feature:click` 日志）抽测 20 次。

### 7.3 定案回写

- 三项数据填回本节（机型/版本/数值/截图路径），结论三选一：
  RN 达标定案 / RN 不达标转 Flutter 探针 / 双线探针后对比定案。
- 定案后回写 `DECISIONS.md` D3（选定线、落选线停止投入、原生版本锁定），
  并同步 `packages/mobile/README.md` 与示例 README 状态；
  未定案前所有对外口径保持「暂定 RN、门禁未闭环」。

## 8. 来源（核查 2026-12-31）

React Native 线：

- https://npm.io/package/@maplibre/maplibre-react-native/versions
- https://github.com/maplibre/maplibre-react-native/releases
- https://github.com/maplibre/maplibre-react-native/issues/1781
- https://github.com/maplibre/maplibre-react-native/issues/1782
- https://maplibre.org/maplibre-react-native/docs/setup/getting-started/
- https://maplibre.org/maplibre-react-native/docs/components/map/
- https://maplibre.org/maplibre-react-native/docs/components/layer/
- https://maplibre.org/maplibre-react-native/docs/components/sources/geo-json-source/
- https://reactnative.directory/packages?order=downloads&hasNativeCode=true&newArchitecture=true&configPlugin=true&isMaintained=true&hasExample=true&nightlyProgram=true&turboModule=true

Flutter 线：

- https://pub.dev/packages/maplibre_gl/versions
- https://pub.dev/packages/maplibre_gl/changelog
- https://pub.dev/packages/maplibre_gl/score
- https://pub.dev/packages/maplibre_gl/license
- https://pub.dev/publishers/maplibre.org/packages
- https://github.com/maplibre/flutter-maplibre-gl/releases
- https://maplibre.org/flutter-maplibre-gl/advanced/pmtiles/
- https://maplibre.org/flutter-maplibre-gl/concepts/annotations-vs-layers/
- https://pub.dev/packages/maplibre
- https://pub.dev/packages/maplibre/changelog
- https://maplibre.org/flutter-maplibre/compare/

MapLibre Native PMTiles：

- https://maplibre.org/maplibre-native/android/examples/data/PMTiles/
- https://code.maplibre.org/maplibre/maplibre-native/src/commit/9c9d318a29387be6f1ded4fd1a3a077c149fde03/platform/android/docs/data/PMTiles.md
- https://code.maplibre.org/maplibre/maplibre-native/src/commit/f08e4952b27706f10429ce72869fac4b4400b33c/platform/ios/MapLibre.docc/PMTiles.md
