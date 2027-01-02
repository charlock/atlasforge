import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cesiumCameraToMapLibre,
  heightToMetersPerPixel,
  mapLibreCameraToCesium,
  metersPerPixelToHeight,
  metersPerPixelToZoom,
  normalizeBearingDeg,
  zoomToMetersPerPixel,
} from "../dist/cesium-camera.js";
import {
  modelObjectFromProperties,
  resolveModelAssetUrl,
  sceneObjectToCesiumDescriptor,
  sceneObjectsToCesiumDescriptors,
} from "../dist/cesium-scene.js";
import {
  ellipsoidTerrainState,
  fixedLightDirectionEcef,
  isWithinTerrainBounds,
  normalizeTerrainUrl,
  quantizedMeshTerrainState,
  terrainCoversPoint,
} from "../dist/cesium-terrain.js";

test("相机换算：zoom↔地面分辨率↔高度往返一致", () => {
  const mpp = zoomToMetersPerPixel(14.5, 31.2365);
  assert.ok(Math.abs(metersPerPixelToZoom(mpp, 31.2365) - 14.5) < 1e-9);
  const height = metersPerPixelToHeight(mpp, { viewportHeightPx: 900 });
  assert.ok(Math.abs(
    heightToMetersPerPixel(height, { viewportHeightPx: 900 }) - mpp) < 1e-9);
  // 陆家嘴 z14.5 视口 900px：等效高度应在千米量级
  assert.ok(height > 500 && height < 5000, `height=${height}`);
});

test("相机换算：MapLibre→Cesium→MapLibre 往返（中心/朝向/俯仰/zoom）", () => {
  const camera = {
    center: [121.5005, 31.2365], zoom: 14.5, pitch: 45, bearing: 30,
  };
  const cesium = mapLibreCameraToCesium(camera, { viewportHeightPx: 900 });
  assert.deepEqual(cesium.center, camera.center);
  assert.equal(cesium.headingDeg, 30);
  assert.equal(cesium.pitchDeg, -45);
  assert.ok(cesium.rangeMeters > cesium.equivalentHeightMeters);
  const back = cesiumCameraToMapLibre(cesium, { viewportHeightPx: 900 });
  assert.deepEqual(back.center, camera.center);
  assert.ok(Math.abs(back.zoom - 14.5) < 1e-6);
  assert.equal(back.pitch, 45);
  assert.equal(back.bearing, 30);
});

test("相机换算：正俯视 pitch 0↔-90，超限俯仰钳制，朝向归一化", () => {
  const top = mapLibreCameraToCesium(
    { center: [121.5, 31.24], zoom: 13, pitch: 0, bearing: 370 });
  assert.equal(top.pitchDeg, -90);
  assert.equal(top.headingDeg, 10);
  assert.equal(top.rangeMeters, top.equivalentHeightMeters);
  const steep = cesiumCameraToMapLibre({
    center: [121.5, 31.24], headingDeg: -190, pitchDeg: -2,
    rangeMeters: 1000, equivalentHeightMeters: 100,
  });
  assert.equal(steep.pitch, 65); // Cesium 近水平视角回 2D 钳制明示
  assert.equal(steep.bearing, 170);
  assert.equal(normalizeBearingDeg(180), 180);
  assert.equal(normalizeBearingDeg(-180), 180);
});

test("相机换算：极端俯仰/缩放钳制到可读范围（防地面拉伸纯色）", () => {
  // 2D pitch 85（近地平线）切三维钳制到 65（Cesium -25°）
  const flat = mapLibreCameraToCesium(
    { center: [121.5, 31.24], zoom: 14.5, pitch: 85, bearing: 0 },
    { viewportHeightPx: 1100 });
  assert.equal(flat.pitchDeg, -25);
  // 极端放大 zoom 22：距离不低于下限，底图不糊成一片
  const close = mapLibreCameraToCesium(
    { center: [121.5, 31.24], zoom: 22, pitch: 48, bearing: 0 },
    { viewportHeightPx: 1100 });
  assert.ok(close.rangeMeters >= 1500, `range=${close.rangeMeters}`);
  // 极端缩小 zoom 2：距离不高于上限，地面不缩成一点
  const far = mapLibreCameraToCesium(
    { center: [121.5, 31.24], zoom: 2, pitch: 0, bearing: 0 },
    { viewportHeightPx: 1100 });
  assert.ok(far.rangeMeters <= 80000, `range=${far.rangeMeters}`);
  // 正常斜视不受钳制影响（deck 热力柱 pitch 48 / 曼哈顿 55）
  const normal = mapLibreCameraToCesium(
    { center: [121.5, 31.24], zoom: 14.5, pitch: 55, bearing: 0 },
    { viewportHeightPx: 1100 });
  assert.equal(normal.pitchDeg, -35);
  assert.ok(normal.rangeMeters > 1500 && normal.rangeMeters < 80000);
});

test("Scene→Cesium 描述符：四类对象全映射，area 环闭合", () => {
  const descriptors = sceneObjectsToCesiumDescriptors([
    { id: "m1", type: "marker", position: [121.4998, 31.2397],
      label: "东方明珠", style: { color: "#dc2626" } },
    { id: "p1", type: "path", coordinates: [[121.49, 31.24], [121.50, 31.24]] },
    { id: "a1", type: "area", coordinates: [[
      [121.49, 31.24], [121.50, 31.24], [121.50, 31.23]]] },
    { id: "mod1", type: "model", asset: "gltf/demo-tower@1",
      position: [121.5025, 31.2375], heading: 45, scale: 2 },
  ], { modelBaseUrl: "./3d/models/" });
  assert.deepEqual(descriptors.map((d) => d.kind),
    ["marker", "path", "area", "model"]);
  assert.equal(descriptors[0].label, "东方明珠");
  const ring = descriptors[2].rings[0];
  assert.deepEqual(ring[0], ring[ring.length - 1]);
  assert.equal(descriptors[3].uri, "./3d/models/demo-tower.glb");
  assert.equal(descriptors[3].headingDeg, 45);
  assert.equal(descriptors[3].scale, 2);
});

test("model 资产解析口径：引用/路径/URL/resolver/无法解析明示跳过", () => {
  const obj = { id: "x", type: "model", position: [121.5, 31.24],
    asset: "gltf/demo-tower@1" };
  assert.equal(resolveModelAssetUrl(obj, { modelBaseUrl: "/models" }),
    "/models/demo-tower.glb");
  assert.equal(resolveModelAssetUrl(obj, {}), null);
  assert.equal(
    resolveModelAssetUrl({ ...obj, asset: "https://example.test/a.glb" }, {}),
    "https://example.test/a.glb");
  assert.equal(
    resolveModelAssetUrl({ ...obj, asset: "./assets/a.glb" }, {}),
    "./assets/a.glb");
  assert.equal(
    resolveModelAssetUrl({ ...obj, asset: "uploads/tower.glb" },
      { modelBaseUrl: "/models/" }),
    "/models/tower.glb");
  assert.equal(
    resolveModelAssetUrl(obj, { assetResolver: () => null }), null);
  const skipped = sceneObjectToCesiumDescriptor(obj, {});
  assert.equal(skipped.kind, "skipped");
  assert.match(skipped.reason, /无法解析/);
});

test("编辑器摆放 properties→ModelObject：assetRef/heading/scale 口径", () => {
  const fromEditor = modelObjectFromProperties("f1", [121.501, 31.24], {
    name: "塔楼", assetId: "asset-123", assetType: "gltf",
    assetRef: "uploads/tower.glb", heading: 90, scale: 1.5,
  });
  assert.equal(fromEditor.asset, "uploads/tower.glb");
  assert.equal(fromEditor.heading, 90);
  assert.equal(fromEditor.scale, 1.5);
  assert.equal(fromEditor.label, "塔楼");
  const idOnly = modelObjectFromProperties("f2", [121.501, 31.24],
    { assetId: "asset-9", heading: "bad", scale: -1 });
  assert.equal(idOnly.asset, "asset:asset-9");
  assert.equal(idOnly.heading, 0);
  assert.equal(idOnly.scale, 1);
  assert.equal(modelObjectFromProperties("f3", [121.501, 31.24], {}), null);
  assert.equal(modelObjectFromProperties("f4", [121.501, 31.24], null), null);
});

test("真地形 URL 规范化：目录补斜杠、layer.json 直链转目录、空为 null", () => {
  assert.equal(normalizeTerrainUrl("/terrain/huangshan"),
    "/terrain/huangshan/");
  assert.equal(normalizeTerrainUrl("/terrain/huangshan/"),
    "/terrain/huangshan/");
  assert.equal(normalizeTerrainUrl("/terrain/huangshan/layer.json"),
    "/terrain/huangshan/");
  assert.equal(normalizeTerrainUrl(""), null);
  assert.equal(normalizeTerrainUrl("  "), null);
  assert.equal(normalizeTerrainUrl(null), null);
  assert.equal(normalizeTerrainUrl(undefined), null);
});

test("真地形状态文案：范围外椭球明示，降级原因不吞", () => {
  const bounds = [118.125, 30.069, 118.213, 30.145];
  const state = quantizedMeshTerrainState({
    terrainUrl: "/terrain/huangshan",
    terrainBounds: bounds,
    terrainCredit: "Terrain: AWS Terrain Tiles / SRTM",
  });
  assert.equal(state.kind, "quantized-mesh");
  assert.equal(state.url, "/terrain/huangshan/");
  assert.match(state.note, /真实地形已加载/);
  assert.match(state.note, /范围外平滑过渡到平地/);
  assert.equal(quantizedMeshTerrainState({}).kind, "ellipsoid");
  const degraded = ellipsoidTerrainState("layer.json 404");
  assert.equal(degraded.kind, "ellipsoid");
  assert.match(degraded.note, /真实地形没能加载.*layer\.json 404/);
  assert.match(degraded.note, /地面暂时是平的/);
});

test("地形范围判断：黄山内 true、陆家嘴 false、椭球恒 false", () => {
  const bounds = [118.125, 30.069, 118.213, 30.145];
  assert.equal(isWithinTerrainBounds([118.169, 30.107], bounds), true);
  assert.equal(isWithinTerrainBounds([121.5005, 31.2365], bounds), false);
  assert.equal(isWithinTerrainBounds([118.169, 30.107], null), false);
  const state = quantizedMeshTerrainState({
    terrainUrl: "/terrain/huangshan/", terrainBounds: bounds,
  });
  assert.equal(terrainCoversPoint(state, [118.169, 30.107]), true);
  assert.equal(terrainCoversPoint(state, [121.5005, 31.2365]), false);
  assert.equal(
    terrainCoversPoint(ellipsoidTerrainState(), [118.169, 30.107]), false);
});

test("固定光方向：单位向量、向下照（与当地 up 反向分量 = -sin 高度角）", () => {
  const center = [118.169, 30.107];
  const dir = fixedLightDirectionEcef({ center });
  const mag = Math.hypot(...dir);
  assert.ok(Math.abs(mag - 1) < 1e-12, `mag=${mag}`);
  const lng = center[0] * Math.PI / 180, lat = center[1] * Math.PI / 180;
  const up = [Math.cos(lat) * Math.cos(lng), Math.cos(lat) * Math.sin(lng),
    Math.sin(lat)];
  const dotUp = dir[0] * up[0] + dir[1] * up[1] + dir[2] * up[2];
  // 缺省高度角 45°：光线传播方向与 up 点积 = -sin45（自上而下照）
  assert.ok(Math.abs(dotUp + Math.SQRT1_2) < 1e-12, `dotUp=${dotUp}`);
  // 方位 315（西北来光）：指向太阳的水平分量朝西北，即光线朝东南，
  // 与当地 east/north 点积分别为 +0.5 / -0.5（高度角 45 时）
  const east = [-Math.sin(lng), Math.cos(lng), 0];
  const north = [-Math.sin(lat) * Math.cos(lng),
    -Math.sin(lat) * Math.sin(lng), Math.cos(lat)];
  const dot = (v) => dir[0] * v[0] + dir[1] * v[1] + dir[2] * v[2];
  assert.ok(Math.abs(dot(east) - 0.5) < 1e-12, `east=${dot(east)}`);
  assert.ok(Math.abs(dot(north) + 0.5) < 1e-12, `north=${dot(north)}`);
});

import {
  DEFAULT_CESIUM_BASEMAP, cesiumBasemapState, resolveCesiumBasemap,
} from "../dist/cesium-basemap.js";

test("三维底图：缺省启用默认同源底图，false 关闭，对象合并覆盖", () => {
  const def = resolveCesiumBasemap(undefined);
  assert.equal(def.urlTemplate, "/basemap-raster/{z}/{x}/{y}.png");
  assert.deepEqual(def.rectangle, [121.47, 31.22, 121.53, 31.26]);
  assert.equal(def.credit, "© OpenStreetMap contributors");
  assert.equal(resolveCesiumBasemap(false), null);
  assert.equal(resolveCesiumBasemap(null), null);
  const custom = resolveCesiumBasemap({
    urlTemplate: "/my/{z}/{x}/{y}.png", maximumLevel: 16,
  });
  assert.equal(custom.urlTemplate, "/my/{z}/{x}/{y}.png");
  assert.equal(custom.maximumLevel, 16);
  assert.deepEqual(custom.rectangle, DEFAULT_CESIUM_BASEMAP.rectangle);
  const off = cesiumBasemapState(null);
  assert.equal(off.enabled, false);
  assert.match(off.note, /纯色/);
  const on = cesiumBasemapState(def);
  assert.equal(on.enabled, true);
  assert.match(on.note, /范围外为纯色地面/);
});
