/**
 * 内置交互工具定义（awesome-maplibre UI Plugins A 组 1–9）。
 * 每工具独立 chunk 懒加载；核查结论见 docs/PLUGINS.md：
 * - 第三方接入：compare/measures/export/legend/temporal/draw(Terra)
 * - 自研等价：layers-control（第三方 peer 仅 v5 与现网 v6 冲突）、
 *   minimap（第三方境外瓦片+内嵌旧渲染器+缺 LICENSE）
 * - 落选不装：Geoman（undo/redo 在商业 Pro，与开源无限制冲突）
 */
import type { ToolPluginDefinition } from "./registry.js";

export * from "./registry.js";
export * from "./checklist.js";

export const BUILTIN_TOOLS: ToolPluginDefinition[] = [
  {
    manifest: {
      id: "compare", name: "双图对比", version: "1.0.0",
      dependencies: ["@maplibre/maplibre-gl-compare@0.5.0"],
      origin: "third-party", license: "ISC",
      description: "双地图左右滑动对比（快照/底图/影像）",
    },
    load: async () => (await import("./adapters/compare.js")).default,
  },
  {
    manifest: {
      id: "measures", name: "测量", version: "1.0.0",
      dependencies: ["maplibre-gl-measures@0.0.21"],
      origin: "third-party", license: "MIT",
      description: "距离/面积测量，标注字体已切同源 glyphs",
    },
    load: async () => (await import("./adapters/measures.js")).default,
  },
  {
    manifest: {
      id: "export", name: "地图导出", version: "1.0.0",
      dependencies: ["@watergis/maplibre-gl-export@6.1.0"],
      origin: "third-party", license: "MIT",
      description: "导出 PDF/PNG/JPEG/SVG（重依赖懒加载）",
    },
    load: async () => (await import("./adapters/export.js")).default,
  },
  {
    manifest: {
      id: "layers-control", name: "图层控制", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "图层显隐/透明度（第三方 peer 仅 v5，自研等价）",
    },
    load: async () => (await import("./adapters/layers-control.js")).default,
  },
  {
    manifest: {
      id: "legend", name: "图例", version: "1.0.0",
      dependencies: ["@watergis/maplibre-gl-legend@4.2.1"],
      origin: "third-party", license: "MIT",
      description: "按 style 自动生成图例（分组/显隐）",
    },
    load: async () => (await import("./adapters/legend.js")).default,
  },
  {
    manifest: {
      id: "minimap", name: "鹰眼", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "鹰眼小地图+视口框（第三方境外瓦片/旧渲染器，自研等价）",
    },
    load: async () => (await import("./adapters/minimap.js")).default,
  },
  {
    manifest: {
      id: "temporal", name: "时间轴", version: "1.0.0",
      dependencies: ["maplibre-gl-temporal-control@1.2.0"],
      origin: "third-party", license: "MIT",
      description: "时序帧播放控制（轨迹/快照/时序图层）",
    },
    load: async () => (await import("./adapters/temporal.js")).default,
  },
  {
    manifest: {
      id: "draw", name: "绘制编辑", version: "1.0.0",
      dependencies: ["terra-draw@1.42.1", "terra-draw-maplibre-gl-adapter@1.5.0"],
      origin: "third-party", license: "MIT",
      description: "点线面绘制/顶点编辑/吸附/撤销重做（Terra Draw）",
    },
    load: async () => (await import("./adapters/draw.js")).default,
  },
  {
    manifest: {
      id: "footprint", name: "真实尺寸摆放", version: "1.0.0",
      dependencies: ["maplibre-gl-footprint@1.0.0 (git tag)"],
      origin: "third-party", license: "MIT",
      description: "真实米制矩形摆放/拖动/旋转（舞台/货车/帐篷）",
    },
    load: async () => (await import("./adapters/footprint.js")).default,
  },
  {
    manifest: {
      id: "elevation", name: "高程查询", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "点击查同源 DEM 高程，无数据明示（第三方编码不匹配）",
    },
    load: async () => (await import("./adapters/elevation.js")).default,
  },
  {
    manifest: {
      id: "route-snapper", name: "沿路吸附", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "途经点吸附自有路网并沿路求径（第三方 WASM 图文件剔除）",
    },
    load: async () => (await import("./adapters/route-snapper.js")).default,
  },
  {
    manifest: {
      id: "style-switcher", name: "样式切换", version: "1.0.0",
      dependencies: ["map-gl-style-switcher@0.11.0"],
      origin: "third-party", license: "MIT",
      description: "同源底图样式切换（包内境外预设不用）",
    },
    load: async () => (await import("./adapters/style-switcher.js")).default,
  },
];
