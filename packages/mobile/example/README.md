# AtlasForge 移动示例（Expo + MapLibre React Native）

最小示例 App 源码：离线包清单 → `pmtiles://` 本地源 style → `AtlasMapView`
+ 5000 个探针标注 + 离线 bbox 查询 + 点选事件日志。

**状态：未真机运行。** 本环境无 Android SDK/emulator/Flutter/真机，
D3 真机三项（PMTiles 本地源 / 离线查询 / 千级标注帧率）未验证、门禁未闭环。
本目录只交付源码与构建步骤，不冒充已在设备上跑通。选型证据与真机清单见
[`docs/MOBILE-D3.md`](../../../docs/MOBILE-D3.md)。

## 依赖版本（核查 2026-12-31，见 D3 报告来源）

| 依赖 | 版本 | 说明 |
|---|---|---|
| `@maplibre/maplibre-react-native` | `11.5.2` | v11 仅新架构；默认原生 Android 13.6.1 / iOS 6.31.0（见下方风险注） |
| `expo` | `~58.0.0` | 含原生模块，必须 development build，Expo Go 不可用 |
| `react-native` | `0.88.2` | 新架构（绑定要求 ≥0.80） |
| `react` | `19.3.1` | 绑定要求 ≥19.1 |
| `@atlasforge/mobile` / `@atlasforge/core` | `file:..` / `file:../../core` | 本仓库本地包；整合进根 workspaces 后改 workspace 引用 |

> 风险注：绑定 11.5.2 默认 MapLibre Android 13.6.1 存在已知 ANR 问题
> （地图视图 detach 后 queryRenderedFeatures/setFeatureState 冻结，
> 上游 13.7.1 已修，见 D3 报告）。真机验证时先按默认版复现/排除，
> 再评估用 config plugin `android.nativeVersion` 或
> `org.maplibre.reactnative.nativeVersion` 覆盖到 ≥13.7.1 并回归；
> 覆盖未经本示例验证，不要默默改默认就宣称修好。

## 离线包放置

示例不内置 PMTiles 本体（样例包 1.5MB 在仓库 `deploy/data/pmtiles/`）。
真机调试步骤：

1. 组装离线包目录（形态见 `../README.md`）：至少含
   `manifest.json`（或底图 manifest，示例用 `assets/manifest.sample.json`
   收编）、`lujiazui-sample.pmtiles`、`style.json`；文字标签需
   `glyphs/{fontstack}/{range}.pbf`（仓库 `deploy/data/basemap/glyphs/`，
   覆盖范围与 OFL 许可见其 README），图标需 `sprites/sprite.*`。
2. 把包目录放到设备应用文件目录，例如 Android
   `/data/user/0/cn.satank.atlasforge.example/files/atlasforge/packs/lujiazui-sample/`
   （`adb push` 到外部文件目录后由应用导入亦可；正式导入走
   `validatePackImport` + `src/pack-adapter.ts` 注入平台 IO）。
3. 改 `App.tsx` 的 `PACK_ROOT_URI` 为该目录的 `file://` URI。
   路径错误时地图应明示 `map:error`，不得空白假装正常——这本身是真机清单一项。

## 真机构建步骤（待主人设备执行）

前置：Node ≥20、JDK 17+（以 Expo/RN 当期要求为准）、Android Studio/SDK
或 Xcode；真机开启开发者模式。以下命令未在本环境执行过：

```bash
cd packages/mobile/example
npm install
npx expo install --fix        # 校准 expo/react-native 版本到 SDK 兼容集
npx expo prebuild             # 生成 android/ios 原生工程（config plugin 已在 app.json）
npx expo run:android --device # 或 npx expo run:ios --device
```

构建后按 `docs/MOBILE-D3.md` §真机实测清单逐项执行三项探针并记录
机型/系统/帧率/耗时/截图，定案后回写 `docs/DECISIONS.md` D3 与本文件状态。

## 本仓库内可验证的部分

```bash
cd packages/mobile
npm run typecheck:example   # App 源码与 SDK API 对齐（桩类型，非真机编译）
npm test                    # 纯逻辑单测 21 项
npm run bench               # 桌面等价基准（非真机帧率）
```
