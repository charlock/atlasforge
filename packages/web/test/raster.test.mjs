import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyCesiumImagery, applyCesiumTerrain, buildCesiumImagerySpec,
  buildRasterLayer, buildRasterSource, buildTerrainSource,
  loadRasterLayer, loadTerrainLayer, rasterLayerId, rasterSourceId,
  removeRasterLayer, setRasterLayerVisible, texturePackageToOptions,
} from "../dist/raster.js";

const TEMPLATE = "/textures/park/{z}/{x}/{y}.png";

function fakeMap({ terrain = true } = {}) {
  const sources = new Map();
  const layers = new Map();
  const calls = [];
  const map = {
    sources, layers, calls,
    getSource: (id) => sources.get(id),
    addSource: (id, source) => { sources.set(id, source); calls.push(["addSource", id]); },
    removeSource: (id) => { sources.delete(id); calls.push(["removeSource", id]); },
    getLayer: (id) => layers.get(id),
    addLayer: (layer, beforeId) => { layers.set(layer.id, layer); calls.push(["addLayer", layer.id, beforeId]); },
    removeLayer: (id) => { layers.delete(id); calls.push(["removeLayer", id]); },
    setLayoutProperty: (id, name, value) => calls.push(["setLayoutProperty", id, name, value]),
  };
  if (terrain) {
    map.setTerrain = (value) => calls.push(["setTerrain", value]);
  }
  return map;
}

test("buildRasterSource/Layer: raster spec 与 id 约定", () => {
  const source = buildRasterSource({
    id: "park imagery", tileUrlTemplate: TEMPLATE,
    bbox: [121.47, 31.22, 121.53, 31.26], minzoom: 12, maxzoom: 16,
    attribution: "© vendor",
  });
  assert.equal(source.type, "raster");
  assert.deepEqual(source.tiles, [TEMPLATE]);
  assert.equal(source.tileSize, 256);
  assert.deepEqual(source.bounds, [121.47, 31.22, 121.53, 31.26]);
  assert.equal(rasterSourceId("park imagery"), "atlas-texture-park_imagery");
  const layer = buildRasterLayer({ id: "park", tileUrlTemplate: TEMPLATE, opacity: 0.8 });
  assert.equal(layer.id, rasterLayerId("park"));
  assert.equal(layer.paint["raster-opacity"], 0.8);
});

test("tile 模板缺占位抛错明示", () => {
  assert.throws(
    () => buildRasterSource({ id: "x", tileUrlTemplate: "/tiles/{z}/{x}.png" }),
    /\{z\}\/\{x\}\/\{y\}/);
});

test("loadRasterLayer: 加源加层，重复加载不叠加，开关与移除", () => {
  const map = fakeMap();
  const opts = { id: "park", tileUrlTemplate: TEMPLATE, kind: "imagery" };
  const result = loadRasterLayer(map, opts);
  assert.equal(result.layerId, "atlas-texture-park-layer");
  assert.equal(map.sources.size, 1);
  assert.equal(map.layers.size, 1);
  loadRasterLayer(map, opts);
  assert.equal(map.sources.size, 1);
  assert.equal(map.layers.size, 1);
  assert.equal(setRasterLayerVisible(map, "park", false), true);
  assert.ok(map.calls.some((c) => c[0] === "setLayoutProperty" && c[3] === "none"));
  assert.equal(removeRasterLayer(map, "park"), true);
  assert.equal(map.sources.size, 0);
  assert.equal(removeRasterLayer(map, "park"), false);
});

test("loadRasterLayer 拒绝 dem kind 并指路 loadTerrainLayer", () => {
  assert.throws(
    () => loadRasterLayer(fakeMap(), { id: "d", tileUrlTemplate: TEMPLATE, kind: "dem" }),
    /loadTerrainLayer/);
});

test("loadTerrainLayer: raster-dem + setTerrain + hillshade 复用源", () => {
  const map = fakeMap();
  const result = loadTerrainLayer(map, {
    id: "huangshan-dem", tileUrlTemplate: "/textures/dem/{z}/{x}/{y}.png",
    encoding: "terrarium", exaggeration: 1.5, hillshade: true,
    bbox: [118.125, 30.069, 118.213, 30.145], minzoom: 10, maxzoom: 13,
  });
  assert.equal(result.encoding, "terrarium");
  const source = map.sources.get("atlas-texture-huangshan-dem");
  assert.equal(source.type, "raster-dem");
  assert.equal(source.encoding, "terrarium");
  assert.ok(map.calls.some((c) => c[0] === "setTerrain" &&
    c[1].source === "atlas-texture-huangshan-dem" && c[1].exaggeration === 1.5));
  assert.equal(result.hillshadeLayerId, "atlas-texture-huangshan-dem-hillshade");
  assert.equal(map.layers.get(result.hillshadeLayerId).type, "hillshade");
  removeRasterLayer(map, "huangshan-dem");
  assert.ok(map.calls.some((c) => c[0] === "setTerrain" && c[1] === null));
});

test("loadTerrainLayer: 非法 encoding / 无 setTerrain 明示抛错", () => {
  assert.throws(
    () => buildTerrainSource({ id: "d", tileUrlTemplate: TEMPLATE, encoding: "mapbox" }),
    /terrarium \/ terrain-rgb/);
  assert.throws(
    () => loadTerrainLayer(fakeMap({ terrain: false }),
      { id: "d", tileUrlTemplate: TEMPLATE }),
    /无 setTerrain/);
});

test("Cesium 影像 spec 与 apply（结构化假 Cesium）", () => {
  const spec = buildCesiumImagerySpec({
    id: "park", tileUrlTemplate: TEMPLATE, minzoom: 12, maxzoom: 16,
    bbox: [121.47, 31.22, 121.53, 31.26], attribution: "© vendor",
  });
  assert.equal(spec.provider, "UrlTemplateImageryProvider");
  assert.equal(spec.credit, "© vendor");
  const added = [];
  class FakeProvider { constructor(options) { this.options = options; } }
  class FakeLayer { constructor(provider, options) { this.provider = provider; this.options = options; } }
  const Cesium = {
    UrlTemplateImageryProvider: FakeProvider,
    ImageryLayer: FakeLayer,
    Rectangle: { fromDegrees: (...args) => ({ degrees: args }) },
  };
  const viewer = { imageryLayers: { add: (l) => added.push(l), remove: () => true } };
  const result = applyCesiumImagery(Cesium, viewer, {
    id: "park", tileUrlTemplate: TEMPLATE, bbox: [121.47, 31.22, 121.53, 31.26],
  });
  assert.equal(added.length, 1);
  assert.equal(result.layer.provider.options.url, TEMPLATE);
  assert.deepEqual(result.layer.provider.options.rectangle.degrees,
    [121.47, 31.22, 121.53, 31.26]);
});

test("Cesium 地形：无 terrainUrl 明示降级椭球，有则真加载", async () => {
  class FakeEllipsoid {}
  const Cesium = {
    EllipsoidTerrainProvider: FakeEllipsoid,
    CesiumTerrainProvider: { fromUrl: async (url) => ({ url }) },
  };
  const viewer = { imageryLayers: { add() {}, remove: () => true }, scene: {} };
  const degraded = await applyCesiumTerrain(Cesium, viewer, { exaggeration: 2 });
  assert.equal(degraded.terrain, "ellipsoid");
  assert.match(degraded.note, /降级椭球地形/);
  assert.equal(viewer.scene.verticalExaggeration, 2);
  const real = await applyCesiumTerrain(Cesium, viewer,
    { terrainUrl: "/terrain/" });
  assert.equal(real.terrain, "quantized-mesh");
  assert.equal(viewer.terrainProvider.url, "/terrain/");
});

test("texturePackageToOptions: manifest 字段透传", () => {
  const options = texturePackageToOptions({
    id: "huangshan-dem", kind: "dem", bbox: [118.125, 30.069, 118.213, 30.145],
    minzoom: 10, maxzoom: 13, encoding: "terrarium",
    attribution: "Terrain: AWS Terrain Tiles / SRTM", synthetic: false,
  }, "/textures/huangshan-dem/{z}/{x}/{y}.png");
  assert.equal(options.encoding, "terrarium");
  assert.equal(options.kind, "dem");
  assert.equal(options.maxzoom, 13);
});
