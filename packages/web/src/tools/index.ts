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
      id: "compare", name: "双图对比", icon: "columns", version: "1.0.0",
      dependencies: ["@maplibre/maplibre-gl-compare@0.5.0"],
      origin: "third-party", license: "ISC",
      description: "左右滑动，对比两张地图的样子",
    },
    load: async () => (await import("./adapters/compare.js")).default,
  },
  {
    manifest: {
      id: "measures", name: "测量", icon: "ruler", version: "1.0.0",
      dependencies: ["maplibre-gl-measures@0.0.21"],
      origin: "third-party", license: "MIT",
      description: "在地图上量距离和面积",
    },
    load: async () => (await import("./adapters/measures.js")).default,
  },
  {
    manifest: {
      id: "export", name: "地图导出", icon: "download", version: "1.0.0",
      dependencies: ["@watergis/maplibre-gl-export@6.1.0"],
      origin: "third-party", license: "MIT",
      description: "把当前地图保存成图片或 PDF",
    },
    load: async () => (await import("./adapters/export.js")).default,
  },
  {
    manifest: {
      id: "layers-control", name: "图层控制", icon: "layers", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "显示或隐藏地图上的各个图层",
    },
    load: async () => (await import("./adapters/layers-control.js")).default,
  },
  {
    manifest: {
      id: "legend", name: "图例", icon: "list", version: "1.0.0",
      dependencies: ["@watergis/maplibre-gl-legend@4.2.1"],
      origin: "third-party", license: "MIT",
      description: "看地图上颜色和符号代表什么",
    },
    load: async () => (await import("./adapters/legend.js")).default,
  },
  {
    manifest: {
      id: "minimap", name: "鹰眼", icon: "compass", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "右下角小地图，随时知道自己在哪",
    },
    load: async () => (await import("./adapters/minimap.js")).default,
  },
  {
    manifest: {
      id: "temporal", name: "时间轴", icon: "clock", version: "1.0.0",
      dependencies: ["maplibre-gl-temporal-control@1.2.0"],
      origin: "third-party", license: "MIT",
      description: "按时间顺序播放地图变化",
    },
    load: async () => (await import("./adapters/temporal.js")).default,
  },
  {
    manifest: {
      id: "draw", name: "绘制编辑", icon: "pen", version: "1.0.0",
      dependencies: ["terra-draw@1.42.1", "terra-draw-maplibre-gl-adapter@1.5.0"],
      origin: "third-party", license: "MIT",
      description: "在地图上画点、线和区域",
    },
    load: async () => (await import("./adapters/draw.js")).default,
  },
  {
    manifest: {
      id: "footprint", name: "真实尺寸摆放", icon: "building", version: "1.0.0",
      dependencies: ["maplibre-gl-footprint@1.0.0 (git tag)"],
      origin: "third-party", license: "MIT",
      description: "按真实尺寸摆放舞台、货车等矩形",
    },
    load: async () => (await import("./adapters/footprint.js")).default,
  },
  {
    manifest: {
      id: "elevation", name: "高程查询", icon: "mountain", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "点击黄山任意位置查海拔高度",
    },
    load: async () => (await import("./adapters/elevation.js")).default,
  },
  {
    manifest: {
      id: "route-snapper", name: "沿路吸附", icon: "route", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "点几个途经点，自动贴合道路连成路线",
    },
    load: async () => (await import("./adapters/route-snapper.js")).default,
  },
  {
    manifest: {
      id: "style-switcher", name: "样式切换", icon: "sliders", version: "1.0.0",
      dependencies: ["map-gl-style-switcher@0.11.0"],
      origin: "third-party", license: "MIT",
      description: "切换浅色 / 深色底图",
    },
    load: async () => (await import("./adapters/style-switcher.js")).default,
  },
  {
    manifest: {
      id: "deckgl-viz", name: "大数据可视化", icon: "chart-bar", version: "1.0.0",
      dependencies: ["@deck.gl/mapbox@9.3.12", "@deck.gl/layers@9.3.12", "@deck.gl/aggregation-layers@9.3.12"],
      origin: "third-party", license: "MIT",
      description: "万级点的热力柱、联系弧线与散点",
    },
    load: async () => (await import("./adapters/deckgl-viz.js")).default,
  },
  {
    manifest: {
      id: "daynight", name: "昼夜时间", icon: "sun-moon", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "拖动时间切换白天、黄昏与夜晚",
    },
    load: async () => (await import("./adapters/daynight.js")).default,
  },
  {
    manifest: {
      id: "poi-search", name: "找地点", icon: "map-pin-search", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "搜索地点、按咖啡停车等分类筛选",
    },
    load: async () => (await import("./adapters/poi-search.js")).default,
  },
  {
    manifest: {
      id: "circle-search", name: "画圈找附近", icon: "circle-dashed", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "在地图画一个圈，看圈里有哪些地点",
    },
    load: async () => (await import("./adapters/circle-search.js")).default,
  },
  {
    manifest: {
      id: "h3-hex", name: "六边形密集图", icon: "hexagon", version: "1.0.0",
      dependencies: ["h3-js@4.5.0"],
      origin: "third-party", license: "Apache-2.0",
      description: "用六边形格子看哪里最密集",
    },
    load: async () => (await import("./adapters/h3-hex.js")).default,
  },
  {
    manifest: {
      id: "route-card", name: "路线与时长", icon: "route", version: "1.0.0",
      dependencies: ["atlasforge:builtin"],
      origin: "builtin", license: "MIT（自研）",
      description: "选起点终点，看路线、距离与预计时长",
    },
    load: async () => (await import("./adapters/route-card.js")).default,
  },
];
