import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILTIN_TOOLS } from "../dist/tools/index.js";
import { phaseForHour } from "../dist/tools/adapters/daynight.js";
import { aggregateH3 } from "../dist/tools/adapters/h3-hex.js";
import {
  DEMO_POIS, haversineMeters,
} from "../dist/tools/adapters/glass-poi.js";

test("借鉴 X 帖六工具已注册且可独立插拔（清单共 18）", () => {
  const ids = BUILTIN_TOOLS.map((t) => t.manifest.id);
  assert.equal(ids.length, 18);
  for (const id of ["deckgl-viz", "daynight", "poi-search",
    "circle-search", "h3-hex", "route-card"]) {
    assert.ok(ids.includes(id), id);
    const tool = BUILTIN_TOOLS.find((t) => t.manifest.id === id);
    assert.equal(typeof tool.load, "function");
    assert.ok(tool.manifest.license);
    assert.ok(tool.manifest.icon);
  }
});

test("昼夜时段划分", () => {
  assert.equal(phaseForHour(6).id, "dawn");
  assert.equal(phaseForHour(12).dark, false);
  assert.equal(phaseForHour(19).id, "dusk");
  assert.equal(phaseForHour(22).dark, true);
});

test("H3 聚合真实计数", () => {
  const pts = DEMO_POIS.map((p) => ({ position: p.position }));
  const counts = aggregateH3(pts, 9);
  const total = [...counts.values()].reduce((s, n) => s + n, 0);
  assert.equal(total, pts.length);
  assert.ok(counts.size >= 3);
});

test("POI 距离真实计算", () => {
  const d = haversineMeters([121.4998, 31.2397], [121.5016, 31.2335]);
  assert.ok(d > 600 && d < 800, String(d));
});
