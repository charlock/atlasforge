# 交互工具插件（awesome-maplibre UI Plugins A 组 1–9 + B 组四件）

2027-01-01 主人选定 A 组接入，同日追加 B 组四件（footprint/elevation/route-snapper/style-switcher）。每个工具**可独立插拔**：独立 chunk
懒加载、统一注册表、单独启用/停用/卸载、停用清理无残留、单插件
故障隔离。第三方插件与自研适配层分离，替换实现不改调用方。

## 插拔契约

```ts
// 构造时按插件独立开关（demo/editor 各自配置）
const atlas = new AtlasMap({
  container, style,
  tools: {
    measures: true,                       // 自动启用
    export: { filename: "my-map" },       // 自动启用+独立配置
    compare: false,                       // 只注册不启用（零加载）
  },
});

// 运行时插拔
await atlas.tools.enable("draw");          // 懒加载独立 chunk
atlas.tools.disable("draw");               // 清理图层/控件/监听/第二地图
await atlas.tools.toggle("legend", { targets: { "layer-id": "图例名" } });
atlas.tools.disableAll();                  // 全部停用，地图继续正常
atlas.tools.unregister("draw");            // 卸载（先停用）
atlas.tools.register(myDefinition);        // 注册自有插件（同契约）
atlas.tools.list();                        // manifest+状态清单
atlas.tools.api("draw")?.setMode("polygon"); // 启用后工具专属 API
```

- **manifest**：`id/name/version/dependencies/origin/license/description`，
  版本与依赖声明随清单暴露（`list()`），不藏在代码里。
- **状态机**：`registered → loading → enabled | error`，停用回
  `registered`。`error` 可重试 enable；加载中停用会丢弃迟到句柄
  并立即 dispose，不残留。
- **故障隔离**：单个插件加载/构造失败只置自身 `error` 并经
  `tool:state` 事件与地图降级横幅明示，不拖垮地图与其它工具。
- **清理语义**：适配层 `dispose()` 必须移除自建图层/source/控件/
  DOM/监听/第二地图，并恢复被改动的图层显隐/透明度（图层控制、
  图例、时间轴均恢复启用前状态）。
- **事件**：core 事件表 `tool:state`（id/state/error）与
  `tool:event`（id/event/payload），与既有事件 hook 一致。
- **懒加载**：注册只登记定义；enable 时才 dynamic import 适配层，
  每工具独立 chunk（导出含 jsPDF 等重依赖，不进首屏）。
- **零境外**：运行时全部同源；第二地图（对比/鹰眼）复用宿主
  样式绝对化、Worker 与 access_key 注入范围；外链默认值逐项
  覆盖（见下表）。

自有插件定义：

```ts
atlas.tools.register({
  manifest: { id: "my-tool", name: "我的工具", version: "1.0.0",
    dependencies: [], origin: "builtin" },
  load: async () => (ctx) => {
    // ctx: { map, container, style, options, emit, createMap }
    return { dispose: () => { /* 清理 */ }, api: { /* 专属 API */ } };
  },
});
```

## 逐插件核查结论（2027-01-01，npm/GitHub 源码级核查）

现网 MapLibre GL JS 6.23.1。包体为 npm unpackedSize（含
sourcemap/类型，非 gzip 运行时体积）。

| # | 工具 | 实现 | 许可 | 维护 | 包体/依赖 | MapLibre 兼容 | 境外请求处置 |
|---|---|---|---|---|---|---|---|
| 1 | 双图对比 | `@maplibre/maplibre-gl-compare@0.5.0` | ISC | 2022-09 后停更（官方 hosted） | 49KB + sync-move + events polyfill | peer `>=1.14`，CJS interop | 无（图标 data URI） |
| 2 | 测量 | `maplibre-gl-measures@0.0.21` | MIT | 活跃（2026-11） | 423KB（含 draw/turf 打包） | peer `>=2.1.6` | 标注字体默认 Klokantech → 改同源 `Noto Sans Bold` |
| 3 | 地图导出 | `@watergis/maplibre-gl-export@6.1.0` | MIT | 活跃（2026-11） | 11MB unpacked（jsPDF 等，懒加载） | `^5.21.1 \|\| >=6 <7` | `skipFonts` 默认开，克隆地图只请求同源 style 资源 |
| 4 | 图层控制 | **自研等价** | MIT（自研） | — | 零依赖 | — | 无 |
| 5 | 图例 | `@watergis/maplibre-gl-legend@4.2.1` | MIT | 活跃（2026-12） | 2.9MB unpacked（Svelte 打包） | peer `^6.4.1` | 无（符号由 style 生成） |
| 6 | 鹰眼 | **自研等价** | MIT（自研） | — | 零依赖 | — | 无（第二地图同源 style） |
| 7 | 时间轴 | `maplibre-gl-temporal-control@1.2.0` | MIT | 2024-12 后停更 | 49KB 零依赖 | 无 peer（鸭子类型） | 无 |
| 8 | 绘制编辑 | `terra-draw@1.42.1` + `terra-draw-maplibre-gl-adapter@1.5.0` | MIT/MIT | 活跃（2026-12） | core 零依赖可 tree-shake | adapter peer `>=4`（官方矩阵声明 v4/5，v6 本批实测） | marker 默认图 GitHub raw → 覆盖 data URI |
| 9 | Geoman | **落选不装** | Free MIT / Pro 商业 | 2026-11 | 4MB+34 依赖 | 仅 v6 | — |

剔除/落选理由：

- **4 第三方图层控制** `@mvt-proj/maplibre-gl-layers-control@0.2.0`
  （BSD-3）：peer 仅 `maplibre-gl@^5.7.0`，与现网 v6 安装期冲突
  （npm overrides 无法改 peer，实测），官方未声明 v6 支持；项目
  年轻（2 个版本）。改自研等价：显隐/透明度/恢复原状态，同一
  插拔契约，上游放宽 peer 后可换回不改调用方。
- **6 第三方鹰眼** `maplibregl-minimap@1.0.3`：默认境外 OSM 瓦片
  （违零境外）、把 `maplibre-gl@^2.4` 作 dependency 内嵌旧渲染器、
  仓库缺 LICENSE 文件、2025-01 后停更、Proxy 改写父地图事件。
  改自研等价：第二地图+视口框+折叠。
- **9 Geoman**（与 8 二选一落选）：Free 版 MIT 真开源，但
  undo/redo、split、measure、auto-trace 在商业 Pro（Internal
  €999/席/年、Commercial €1499/席/年最低 3 席、OEM 定制价），
  与「开源无限制」原则冲突且现有编辑器已有撤销重做，接 Free
  反而倒退；Terra Draw MIT 全功能、内置撤销重做与吸附、无头
  引擎保留现有 UI 与保存链路。**选 Terra Draw，Geoman 不装。**
- 1/7 停更但 ISC/MIT、零/小依赖、功能面窄，经适配层隔离，
  后续可自研替换不改调用方；风险在此明示。


### B 组四件（2027-01-01 追加选定）

| # | 工具 | 实现 | 许可 | 维护 | 包体/依赖 | MapLibre 兼容 | 境外请求处置 |
|---|---|---|---|---|---|---|---|
| B1 | 真实尺寸摆放 | `maplibre-gl-footprint@1.0.0`（git tag 钉版，npm 未发布） | MIT | 2026-12 活跃 | 单文件 10.5KB 零依赖 | 声明 4/5/6 | 无 |
| B2 | 高程查询 | **自研等价** | MIT（自研） | — | 零依赖 | — | 只读同源 DEM 瓦片 |
| B3 | 沿路吸附 | **自研等价** | MIT（自研） | — | 零依赖 | — | 无（自有路网 GeoJSON） |
| B4 | 样式切换 | `map-gl-style-switcher@0.11.0` | MIT | 2026-12 活跃 | 389KB unpacked（含 React 入口，只用 vanilla） | peer `maplibre-gl>=2` | 包内境外预设底图一律不用，只传同源样式 |

B 组剔除理由：

- **B2 第三方高程** `@watergis/maplibre-gl-elevation@1.0.9`
  （MIT）：npm 版停在 2022-04，按 Mapbox terrain-rgb 解码，
  与同源 DEM 的 terrarium 编码不匹配会给出错误高程。改自研：
  点击直读同源 terrarium 瓦片像素解码（黄山 DEM 样例），
  无瓦片/透明像素明示无数据、不估算不造数。
- **B3 第三方沿路吸附** `route-snapper@0.4.9`（Apache-2.0）：
  Rust/WASM + 预构建二进制图文件（须 Rust 工具链生成
  snap.bin），与自有路网后端 Dijkstra 重复且新增 WASM 供给面。
  改自研：吃自有路网 GeoJSON，吸附最近路段 + 沿路 Dijkstra
  求径，不连通明示不直连造线。
- B4 样式切换只用 vanilla `StyleSwitcherControl`；同源样式为
  浅色 `style.json` 与深色变体 `style-dark.json`（同源生成）；
  切换后场景/图层由 AtlasMap styledata 重挂，停用恢复原样式。

## 接入面

- **demo / editor 插件清单勾选**（SDK `mountToolChecklist` 共用组件）：
  侧边面板完整清单 12 工具（名称+一句话用途+状态徽章），勾选即
  激活、取消即停用清理，与 `atlas.tools` 双向同步（程序开关反映
  到勾选框），加载中/错误行内明示，勾选持久化 localStorage
  （demo/editor 独立键）刷新恢复，全选/全部停用快捷。demo 另保留
  模拟单插件加载失败（故障隔离演示）。
- **editor** `/editor/`：12 工具全量可勾选（含 B 组四件：footprint
  默认舞台/货车、elevation 接同源黄山 DEM+飞到黄山按钮、route-snapper
  接陆家嘴环路演示路网、style-switcher 接同源浅/深样式；无数据
  明示不造数）；Terra 绘制完成自动转入当前图层编辑态，走现有保存
  落库路径（未选图层/类型不符明示不转入）；原自研绘制保留。
  侧边栏单栏手风琴按工作流分组（图层→绘制编辑→属性→发布/快照→
  资产→富资源→离线工具→插件清单），顶部连接状态/access_key 收敛，
  保存/发布吸底常驻，移动端抽屉式侧栏。
- 中文 UI：工具按钮、测量标题、导出（zhHans）、图例标题、
  对比标签、鹰眼、绘制工具栏均为中文。

## 验证口径

真实浏览器逐工具实点（对比滑杆、测量画线出数值、导出生成文件、
图层显隐/透明度、图例、鹰眼、时间轴播放、绘制编辑保存）+
逐个开关插拔、全部停用地图正常、单插件模拟失败其余可用；
console/失败/境外请求 0（CF beacon 除外）。结果见本批回报与
推进面板；未验证项不在此冒充。


## 借鉴 X 帖新增六工具（2027-01-02，清单共 18 件）

| 工具 | 实现 | 许可 | 说明 |
|---|---|---|---|
| 大数据可视化 deckgl-viz | deck.gl 9.3.12 MapboxOverlay（Hexagon/Arc/Scatterplot） | MIT | 万级演示点明示示意，options.points 可换真实数据；停用恢复俯仰角 |
| 昼夜时间 daynight | 自研 | MIT（自研） | 0–24 时滑杆切浅/深底图与玻璃卡深浅；与时间轴分工：时间轴管数据帧、本工具管昼夜 |
| 找地点 poi-search | 自研 | MIT（自研） | 搜索+分类胶囊+玻璃地点卡，距离真实计算，无评分明示暂无 |
| 画圈找附近 circle-search | 自研 | MIT（自研） | 拖拽画圆，圈内 POI 计数+列表联动，真实距离计算 |
| 六边形密集图 h3-hex | h3-js 4.5.0 | Apache-2.0 | 分辨率 7–11 可调；后端 aggregate 新增 method=h3（应用层 h3-js，note 明示） |
| 路线与时长 route-card | 自研 + 后端路网 route | MIT（自研） | options.planRoute 由宿主接后端；时长静态速度估算明示非实时导航 |

弹出层统一玻璃拟态样式语言（半透明+模糊+16px 圆角+柔影+
平滑动效，reduced-motion 降级，深浅两套），覆盖新增卡片与
既有 popup/图例/导出弹窗/面板型控件；图标 Tabler、工具栏
shadcn 风格、触控 ≥40px 不变。
