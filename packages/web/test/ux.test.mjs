import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ATLAS_UX_CSS, UX_ICON_PATHS, demoNextStep, editorNextStep, uxIcon,
} from "../dist/ux.js";

test("图标集：统一线宽/圆角，16/20 两档，未知图标回退 info", () => {
  for (const name of ["menu", "pen", "layers", "save", "publish", "key",
    "chevron-down", "mountain", "puzzle"]) {
    assert.ok(UX_ICON_PATHS[name], name);
  }
  const icon = uxIcon("pen", 20);
  assert.match(icon, /width="20" height="20"/);
  assert.match(icon, /stroke-width="2"/);
  assert.match(icon, /stroke-linecap="round"/);
  assert.match(uxIcon("不存在的图标"), /viewBox="0 0 24 24"/);
  assert.match(ATLAS_UX_CSS, /--ux-accent:/);
  assert.match(ATLAS_UX_CSS, /\.ux-nextbar/);
});

test("编辑器下一步：未连接→选图层→绘制→保存→发布 全状态", () => {
  const base = {
    hasKey: false, conn: "idle", hasLayer: false, dirtyCount: 0,
    savedAwaitingPublish: false, drawing: false,
  };
  assert.equal(editorNextStep(base).id, "connect");
  assert.equal(editorNextStep({ ...base, hasKey: true, conn: "err" }).id,
    "connect");
  assert.equal(editorNextStep({ ...base, hasKey: true }).id, "connecting");
  assert.equal(
    editorNextStep({ ...base, hasKey: true, conn: "ok" }).id, "layer");
  const ready = { ...base, hasKey: true, conn: "ok", hasLayer: true };
  assert.equal(editorNextStep(ready).id, "draw");
  assert.equal(editorNextStep({ ...ready, drawing: true }).id, "drawing");
  assert.equal(editorNextStep({ ...ready, dirtyCount: 2 }).id, "save");
  assert.match(editorNextStep({ ...ready, dirtyCount: 2 }).text, /2 处/);
  assert.equal(
    editorNextStep({ ...ready, savedAwaitingPublish: true }).id, "publish");
  // 未保存优先于待发布（保存后又改了先保存）
  assert.equal(editorNextStep(
    { ...ready, dirtyCount: 1, savedAwaitingPublish: true }).id, "save");
  // 文案不带技术术语
  for (const state of [base, ready,
    { ...ready, dirtyCount: 1 },
    { ...ready, savedAwaitingPublish: true }]) {
    assert.doesNotMatch(editorNextStep(state).text,
      /access_key|scope|快照|要素|落库/);
  }
});

test("演示页下一步：勾工具→切三维→飞黄山", () => {
  assert.equal(demoNextStep({ enabledTools: 0, viewMode: "2d" }).id,
    "tools");
  assert.equal(demoNextStep({ enabledTools: 3, viewMode: "2d" }).id, "3d");
  assert.match(demoNextStep({ enabledTools: 3, viewMode: "2d" }).text,
    /3 个工具/);
  assert.equal(demoNextStep({ enabledTools: 0, viewMode: "3d" }).id,
    "terrain");
});

test("浮动控件图标：映射齐全且 CSS 清第三方背景图", async () => {
  const { decorateMapControls, observeMapControls } =
    await import("../dist/ux.js");
  assert.equal(typeof decorateMapControls, "function");
  assert.equal(typeof observeMapControls, "function");
  for (const name of ["zoom-in", "zoom-out", "current-location",
    "maximize", "minimize", "shape", "skip-back", "skip-forward",
    "sun", "moon", "eraser", "arrows-horizontal", "rotate",
    "ruler-measure", "north-star"]) {
    assert.ok(UX_ICON_PATHS[name], name);
  }
  assert.match(ATLAS_UX_CSS, /\.maplibregl-ctrl-group button/);
  assert.match(ATLAS_UX_CSS, /background-image:none!important/);
  assert.match(ATLAS_UX_CSS, /compare-swiper-vertical/);
  assert.match(ATLAS_UX_CSS, /style-switcher-item\.selected::after/);
});

test("图例弹出层单框单关闭 + 纯图标按钮 tooltip", async () => {
  const { hydrateIconButtons } = await import("../dist/ux.js");
  assert.equal(typeof hydrateIconButtons, "function");
  // 库自带 mask 关闭/折叠/样式图标关掉，只留注入的 Tabler
  assert.match(ATLAS_UX_CSS,
    /\.maplibregl-legend-close-button::before[\s\S]*?content:none!important/);
  // 展开时外层 ctrl-group 边框剥掉，只留玻璃卡一层
  assert.match(ATLAS_UX_CSS,
    /ctrl-group:has\(> \.maplibregl-legend-list\[style\*="block"\]\)/);
  assert.match(ATLAS_UX_CSS, /\.maplibregl-legend-list\{margin:0!important/);
  // 纯图标按钮：tooltip 悬停/聚焦/长按显示
  assert.match(ATLAS_UX_CSS, /\.ux-icon-btn \.ux-tip/);
  assert.match(ATLAS_UX_CSS, /\.ux-icon-btn:hover \.ux-tip/);
  assert.match(ATLAS_UX_CSS, /\.ux-icon-btn:focus-visible \.ux-tip/);
  assert.match(ATLAS_UX_CSS, /\.ux-icon-btn:active \.ux-tip/);
});

test("玻璃拟态弹出层：模糊/圆角/动效/reduced-motion/深色", () => {
  assert.match(ATLAS_UX_CSS, /\.ux-glass/);
  assert.match(ATLAS_UX_CSS, /backdrop-filter:blur\(14px\)/);
  assert.match(ATLAS_UX_CSS, /--ux-glass-radius:16px/);
  assert.match(ATLAS_UX_CSS, /prefers-reduced-motion:reduce/);
  assert.match(ATLAS_UX_CSS, /\[data-ux-theme="dark"\]/);
  assert.match(ATLAS_UX_CSS, /\.maplibregl-popup-content/);
  for (const name of ["hexagon", "chart-bar", "coffee", "bed", "parking",
    "charging", "sun-moon", "circle-dashed", "map-pin-search", "walk",
    "car", "bike"]) {
    assert.ok(UX_ICON_PATHS[name], name);
  }
});
