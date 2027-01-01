import assert from "node:assert/strict";
import test from "node:test";
import {
  lngLatToTilePixel, terrariumElevation,
} from "../dist/tools/adapters/elevation.js";
import { RoadGraph } from "../dist/tools/adapters/route-snapper.js";

test("terrarium 解码与瓦片像素定位", () => {
  // 1822m: (1822+32768)=34590 = 135*256+30
  assert.ok(Math.abs(terrariumElevation(135, 30, 0) - 1822) < 0.01);
  assert.equal(terrariumElevation(128, 0, 0), 0);
  const tile = lngLatToTilePixel(118.17, 30.13, 13);
  assert.ok(tile.x > 0 && tile.y > 0 && tile.px < 256 && tile.py < 256);
});

test("沿路吸附：吸附到路段且沿路求径不直连", () => {
  const graph = new RoadGraph({
    features: [{
      geometry: {
        type: "LineString",
        coordinates: [[0, 0], [0.01, 0], [0.01, 0.01], [0.02, 0.01]],
      },
    }],
  });
  const a = graph.snap([0.002, 0.001]);
  const b = graph.snap([0.018, 0.009]);
  assert.ok(a && b);
  assert.ok(Math.abs(a.point[1]) < 1e-9);
  const route = graph.route(a, b);
  assert.ok(route && route.length >= 4);
  assert.ok(route.some(([lng, lat]) => lng === 0.01 && lat === 0));
});

test("沿路吸附：不连通路网返回 null 不造线", () => {
  const graph = new RoadGraph({
    features: [
      { geometry: { type: "LineString", coordinates: [[0, 0], [0.01, 0]] } },
      { geometry: { type: "LineString", coordinates: [[1, 1], [1.01, 1]] } },
    ],
  });
  const a = graph.snap([0.005, 0]);
  const b = graph.snap([1.005, 1]);
  assert.equal(graph.route(a, b), null);
});
