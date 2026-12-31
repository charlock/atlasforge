import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import {
  AtlasMobileController,
  OfflineFeatureIndex,
  TrackPlayer,
  buildAnnotationSource,
  buildMinimalOfflineStyle,
  buildOfflineStyle,
  buildTrackRenderData,
  comparePackVersions,
  decodePmtilesDirectory,
  findDirectoryEntry,
  generateProbeAnnotations,
  layerFeaturesToRenderSource,
  normalizeBasemapManifest,
  parsePmtilesHeader,
  planPackUpdate,
  pmtilesLocalSourceUrl,
  pressEventToFeatureClick,
  sceneToRenderData,
  validateOfflinePackManifest,
  validatePackImport,
  validatePmtilesStructure,
  verifyPackFiles,
  zxyToTileId,
} from "../dist/index.js";

const repoRoot = new URL("../../../", import.meta.url);
const samplePmtiles = readFileSync(
  new URL("deploy/data/pmtiles/lujiazui-sample.pmtiles", repoRoot));
const sampleManifest = JSON.parse(readFileSync(
  new URL("deploy/data/basemap/manifest.json", repoRoot), "utf8"));
const sampleStyle = JSON.parse(readFileSync(
  new URL("deploy/data/basemap/style.json", repoRoot), "utf8"));

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function makeManifest(overrides = {}) {
  const base = normalizeBasemapManifest(sampleManifest);
  return {
    ...base,
    styleFile: "style.json",
    glyphs: "glyphs/{fontstack}/{range}.pbf",
    sprite: "sprites/sprite",
    data: [{
      id: "park", file: "data/park.geojson", kind: "snapshot",
      snapshotId: "snap-1", snapshotVersion: 3, featureCount: 2,
    }],
    files: [
      { path: base.basemap.file, bytes: base.basemap.bytes, sha256: base.basemap.sha256 },
      { path: "style.json", bytes: 10, sha256: "a".repeat(64) },
      { path: "data/park.geojson", bytes: 20, sha256: "b".repeat(64) },
    ],
    ...overrides,
  };
}

// ---------- PMTiles 结构（仓库样例包实物） ----------

test("pmtiles: 样例包头解析与结构校验", () => {
  const header = parsePmtilesHeader(samplePmtiles);
  assert.equal(header.version, 3);
  assert.equal(header.minZoom, 10);
  assert.equal(header.maxZoom, 14);
  assert.equal(header.numAddressedTiles, 16);
  assert.equal(header.tileType, 1); // mvt
  assert.ok(Math.abs(header.center[0] - 121.505) < 1e-6);
  const report = validatePmtilesStructure(samplePmtiles);
  assert.equal(report.ok, true, report.errors.join(";"));
  assert.equal(report.fileBytes, sampleManifest.bytes);
});

test("pmtiles: 坏 magic/截断/分段越界明示报错", () => {
  assert.throws(() => parsePmtilesHeader(new Uint8Array(200)), /magic/);
  assert.throws(() => parsePmtilesHeader(samplePmtiles.subarray(0, 100)), /过短/);
  const truncated = validatePmtilesStructure(
    samplePmtiles.subarray(0, 127), 200);
  assert.equal(truncated.ok, false);
  assert.ok(truncated.errors.some((e) => e.includes("超出文件大小")));
});

test("pmtiles: 目录解码与 tile 查找（gzip 目录，Node 解压注入）", () => {
  const header = parsePmtilesHeader(samplePmtiles);
  const rootRaw = gunzipSync(samplePmtiles.subarray(
    header.rootOffset, header.rootOffset + header.rootLength));
  const entries = decodePmtilesDirectory(rootRaw);
  assert.equal(entries.length, header.numTileEntries);
  assert.equal(
    entries.reduce((sum, e) => sum + e.runLength, 0),
    header.numAddressedTiles);
  for (const e of entries) {
    assert.ok(e.offset + e.length <= header.tileDataLength);
    assert.equal(findDirectoryEntry(entries, e.tileId), e);
  }
  assert.equal(findDirectoryEntry(entries, 0), null); // z0 不在包内
});

test("pmtiles: zxyToTileId Hilbert 已知值", () => {
  assert.equal(zxyToTileId(0, 0, 0), 0);
  assert.equal(zxyToTileId(1, 0, 0), 1);
  assert.equal(zxyToTileId(1, 0, 1), 2);
  assert.equal(zxyToTileId(1, 1, 1), 3);
  assert.equal(zxyToTileId(1, 1, 0), 4);
  assert.throws(() => zxyToTileId(2, 4, 0), /超出范围/);
});

// ---------- 离线包清单/版本/导入 ----------

test("offline-pack: 样例 manifest 收编后校验通过", () => {
  const manifest = makeManifest();
  const r = validateOfflinePackManifest(manifest);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(manifest.basemap.sha256, sampleManifest.sha256);
  assert.equal(sha256(samplePmtiles), sampleManifest.sha256);
});

test("offline-pack: GCJ-02/缺署名/路径穿越/坏哈希明确拒绝", () => {
  const bad = makeManifest({ crs: "GCJ-02", attribution: "" });
  bad.files.push({ path: "../evil.pmtiles", bytes: 1, sha256: "xyz" });
  const r = validateOfflinePackManifest(bad);
  assert.equal(r.ok, false);
  const text = r.issues.map((i) => i.message).join(";");
  assert.match(text, /WGS84 单包/);
  assert.match(text, /署名/);
  assert.match(text, /相对路径/);
  assert.match(text, /sha256/);
});

test("offline-pack: 版本比较与升级计划（降级阻断）", () => {
  assert.equal(comparePackVersions("2026.12.31", "2026.12.9"), 1);
  assert.equal(comparePackVersions("1.10.0", "1.9.9"), 1);
  assert.equal(comparePackVersions("1.0", "1.0.0"), 0);
  const installed = { name: "lujiazui-sample", version: "2026.12.31" };
  assert.equal(planPackUpdate(null, installed).action, "install");
  assert.equal(
    planPackUpdate(installed, { ...installed, version: "2027.01.01" }).action,
    "upgrade");
  assert.equal(planPackUpdate(installed, installed).action, "same");
  assert.equal(
    planPackUpdate(installed, { ...installed, version: "2026.12.01" }).action,
    "downgrade-blocked");
  assert.equal(
    planPackUpdate(installed, { ...installed, version: "2026.12.01" },
      { allowDowngrade: true }).action,
    "upgrade");
});

test("offline-pack: 文件核对缺失/哈希不符/多余文件明示", () => {
  const manifest = makeManifest();
  const report = verifyPackFiles(manifest, [
    { path: manifest.basemap.file, bytes: manifest.basemap.bytes, sha256: "0".repeat(64) },
    { path: "style.json", bytes: 10, sha256: "a".repeat(64) },
    { path: "extra.txt", bytes: 1, sha256: "c".repeat(64) },
  ]);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missing, ["data/park.geojson"]);
  assert.deepEqual(report.extra, ["extra.txt"]);
  assert.equal(report.mismatched[0].field, "sha256");
});

test("offline-pack: 导入校验全流程（内存适配器注入）", async () => {
  const manifest = makeManifest();
  const files = new Map([
    ["manifest.json", Buffer.from(JSON.stringify(manifest))],
    [manifest.basemap.file, samplePmtiles],
    ["style.json", Buffer.alloc(10, 1)],
    ["data/park.geojson", Buffer.alloc(20, 2)],
  ]);
  // 清单哈希与内存文件对齐（style/data 用真实哈希重写清单）
  manifest.files = manifest.files.map((f) => ({
    ...f, sha256: sha256(files.get(f.path)), bytes: files.get(f.path).length,
  }));
  files.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
  const adapter = {
    readTextFile: async (p) => files.get(p).toString("utf8"),
    readBinaryFile: async (p) => files.get(p),
    statFile: async (p) => files.has(p) ? { bytes: files.get(p).length } : null,
    hashFile: async (p) => sha256(files.get(p)),
    listFiles: async () => [...files.keys()],
  };
  const ok = await validatePackImport(adapter, { installed: null });
  assert.equal(ok.ok, true, JSON.stringify(ok.verify));
  assert.equal(ok.plan.action, "install");

  files.set("style.json", Buffer.alloc(10, 9)); // 篡改
  const bad = await validatePackImport(adapter, { installed: null });
  assert.equal(bad.ok, false);
  assert.ok(bad.verify.mismatched.some((m) => m.path === "style.json"));
});

// ---------- style 生成 ----------

test("style: pmtiles 本地源 URL 规则", () => {
  assert.equal(
    pmtilesLocalSourceUrl("/data/pack/basemap.pmtiles"),
    "pmtiles://file:///data/pack/basemap.pmtiles");
  assert.equal(
    pmtilesLocalSourceUrl("file:///data/pack/basemap.pmtiles"),
    "pmtiles://file:///data/pack/basemap.pmtiles");
  assert.equal(
    pmtilesLocalSourceUrl("asset://basemap.pmtiles"),
    "pmtiles://asset://basemap.pmtiles");
  assert.throws(() => pmtilesLocalSourceUrl("https://x/y.pmtiles"), /本地文件/);
  assert.throws(() => pmtilesLocalSourceUrl("basemap.pmtiles"), /绝对路径/);
});

test("style: 服务端 style 改写为离线本地源，2D 口径", () => {
  const manifest = makeManifest();
  const base = { ...sampleStyle, terrain: { source: "dem" } };
  const { style, warnings } = buildOfflineStyle(
    base, manifest, "file:///data/atlasforge/packs/lujiazui");
  assert.equal(
    style.sources.basemap.url,
    `pmtiles://file:///data/atlasforge/packs/lujiazui/${manifest.basemap.file}`);
  assert.equal(style.sources.basemap.tiles, undefined);
  assert.match(style.sources.basemap.attribution, /OpenStreetMap/);
  assert.equal(style.terrain, undefined);
  const extrusion = style.layers.find((l) => l.type === "fill-extrusion");
  assert.equal(extrusion.layout.visibility, "none");
  assert.equal(
    style.glyphs,
    "file:///data/atlasforge/packs/lujiazui/glyphs/{fontstack}/{range}.pbf");
  assert.equal(
    style.sprite, "file:///data/atlasforge/packs/lujiazui/sprites/sprite");
  assert.ok(warnings.some((w) => w.includes("terrain")));
  // 原 style 不被改动
  assert.ok(sampleStyle.sources.basemap.tiles);
});

test("style: 最小兜底 style 无 glyphs 时省略标签层并警告", () => {
  const { style, warnings } = buildMinimalOfflineStyle(
    "/data/pack/basemap.pmtiles",
    { attribution: "© OpenStreetMap contributors", minZoom: 10, maxZoom: 14 });
  assert.equal(style.sources.basemap.url, "pmtiles://file:///data/pack/basemap.pmtiles");
  assert.ok(!style.layers.some((l) => l.type === "symbol"));
  assert.ok(warnings.some((w) => w.includes("glyphs")));
});

// ---------- 标注/Scene/图层 ----------

test("annotations: 千级探针数据确定性 + 聚合图层", () => {
  const bounds = [121.46, 31.20, 121.53, 31.26];
  const a = generateProbeAnnotations(5000, bounds, 42);
  const b = generateProbeAnnotations(5000, bounds, 42);
  assert.deepEqual(a, b);
  assert.equal(a.length, 5000);
  for (const p of a) {
    assert.ok(p.lngLat[0] >= bounds[0] && p.lngLat[0] <= bounds[2]);
    assert.ok(p.lngLat[1] >= bounds[1] && p.lngLat[1] <= bounds[3]);
  }
  const source = buildAnnotationSource(a);
  assert.equal(source.cluster, true);
  assert.equal(source.data.features.length, 5000);
  assert.ok(source.layers.some((l) => l.id.endsWith("-cluster")));
  assert.ok(source.layers.some((l) => l.id.endsWith("-circle")));
});

test("annotations: Scene 转渲染数据，model 明示点标记", () => {
  const data = sceneToRenderData({
    sceneVersion: "1.0", crs: "WGS84",
    objects: [
      { id: "gate", type: "marker", position: [121.5, 31.24], label: "正门" },
      { id: "route", type: "path", coordinates: [[121.49, 31.23], [121.51, 31.25]] },
      {
        id: "zone", type: "area",
        coordinates: [[[121.49, 31.23], [121.51, 31.23], [121.51, 31.25], [121.49, 31.25]]],
      },
      { id: "truck", type: "model", asset: "gltf/truck@1", position: [121.501, 31.241] },
    ],
  });
  assert.equal(data.source.data.features.length, 4);
  assert.equal(data.markers.length, 2);
  assert.match(data.modelNote, /不渲染 glTF/);
  const polygon = data.source.data.features.find((f) => f.id === "zone");
  const ring = polygon.geometry.coordinates[0];
  assert.deepEqual(ring[0], ring[ring.length - 1]); // 外环已闭合
});

test("annotations: 图层要素无 geometry 明示跳过计数", () => {
  const { source, skippedNoGeometry } = layerFeaturesToRenderSource("park", [
    { type: "Feature", id: 1, geometry: { type: "Point", coordinates: [121.5, 31.24] }, properties: { name: "甲" } },
    { type: "Feature", id: 2, geometry: null, properties: {} },
  ], { snapshotId: "snap-1", snapshotVersion: 3 });
  assert.equal(skippedNoGeometry, 1);
  assert.equal(source.data.features.length, 1);
  assert.equal(source.data.features[0].properties.__atlasSnapshotVersion, 3);
});

// ---------- 离线查询 ----------

function makeIndex() {
  const points = generateProbeAnnotations(5000, [121.46, 31.20, 121.53, 31.26], 7);
  const features = points.map((p) => ({
    type: "Feature", id: p.id,
    geometry: { type: "Point", coordinates: p.lngLat },
    properties: { name: p.label },
  }));
  features.push({
    type: "Feature", id: "zone-1",
    geometry: {
      type: "Polygon",
      coordinates: [[[121.49, 31.23], [121.51, 31.23], [121.51, 31.25], [121.49, 31.25], [121.49, 31.23]]],
    },
    properties: { name: "核心区" },
  });
  return new OfflineFeatureIndex([
    { layerId: "probe", snapshotId: "snap-1", snapshotVersion: 3, features },
  ]);
}

test("query: bbox/点半径/文本/id 查询与截断明示", () => {
  const index = makeIndex();
  assert.equal(index.featureCount, 5001);

  const all = index.queryBBox([121.46, 31.20, 121.53, 31.26], { limit: 10 });
  assert.equal(all.total, 5001);
  assert.equal(all.features.length, 10);
  assert.equal(all.truncated, true);
  assert.equal(all.features[0].layerId, "probe");
  assert.equal(all.features[0].snapshotVersion, 3);

  const none = index.queryBBox([100, 20, 100.1, 20.1]);
  assert.equal(none.total, 0);

  const near = index.queryPoint([121.5, 31.24], { radiusMeters: 300, limit: 5 });
  assert.ok(near.total > 0);
  assert.equal(near.features[0].id, "zone-1"); // 面内距离 0 排第一
  assert.equal(near.features[0].properties._distanceMeters, 0);
  const distances = near.features.map((f) => f.properties._distanceMeters);
  assert.deepEqual(distances, [...distances].sort((x, y) => x - y));

  const text = index.queryText("核心区");
  assert.equal(text.total, 1);
  assert.equal(index.queryText("").total, 0);
  assert.equal(index.getById("probe", "zone-1").label, "核心区");
  assert.equal(index.getById("probe", "nope"), null);
});

// ---------- 轨迹 ----------

const trackPoints = [
  { lngLat: [121.50, 31.24], at: "2026-12-31T00:00:00Z" },
  { lngLat: [121.501, 31.241], at: "2026-12-31T00:00:10Z" },
  { lngLat: [121.502, 31.242], at: "2026-12-31T00:00:20Z" },
  // gap 60s
  { lngLat: [121.51, 31.25], at: "2026-12-31T00:01:20Z" },
  { lngLat: [121.511, 31.251], at: "2026-12-31T00:01:30Z" },
];
const trackGaps = [{
  fromAt: "2026-12-31T00:00:20Z", toAt: "2026-12-31T00:01:20Z", gapSeconds: 60,
}];

test("track: gap 断段不插值", () => {
  const data = buildTrackRenderData("t1", trackPoints, { gaps: trackGaps });
  assert.equal(data.segmentCount, 2);
  assert.equal(data.pointCount, 5);
  const lines = data.source.data.features.filter(
    (f) => f.geometry.type === "LineString");
  assert.equal(lines.length, 2);
  assert.equal(lines[0].geometry.coordinates.length, 3);
  assert.equal(lines[1].geometry.coordinates.length, 2);
});

test("track: 回放 gap 内停在最后真实采样并产出事件", () => {
  const player = new TrackPlayer("t1", trackPoints, { gaps: trackGaps });
  player.play();
  const t0 = Date.parse("2026-12-31T00:00:00Z");
  let r = player.tick(t0);
  assert.equal(r.state.sampleIndex, 0);
  r = player.tick(t0 + 15_000); // 00:00:15，采样间不插值 -> 停在 00:00:10 采样
  assert.deepEqual(r.state.lngLat, [121.501, 31.241]);
  assert.equal(r.state.inGap, false);
  r = player.tick(t0 + 50_000); // gap 内
  assert.equal(r.state.inGap, true);
  assert.deepEqual(r.state.lngLat, [121.502, 31.242]);
  assert.ok(r.events.some((e) => e.type === "track:gap"));
  const playback = r.events.find((e) => e.type === "track:playback");
  assert.equal(playback.payload.inGap, true);
  r = player.tick(t0 + 55_000); // 仍在 gap，不重复发 track:gap
  assert.ok(!r.events.some((e) => e.type === "track:gap"));
  r = player.tick(t0 + 200_000); // 越过末采样自动停
  assert.equal(r.state.ended, true);
  assert.equal(r.state.playing, false);
  assert.deepEqual(r.state.lngLat, [121.511, 31.251]);
});

// ---------- 事件与控制器 ----------

test("events: RN 点选载荷归一（features 与坐标形态）", () => {
  const payload = pressEventToFeatureClick({
    nativeEvent: {
      lngLat: [121.5, 31.24],
      features: [{
        id: "x1",
        geometry: { type: "Point", coordinates: [121.5, 31.24] },
        properties: {
          __atlasLayerId: "park", __atlasFeatureId: "f1",
          __atlasLabel: "甲", __atlasSnapshotVersion: 3,
        },
      }],
    },
  });
  assert.deepEqual(payload.lngLat, [121.5, 31.24]);
  assert.equal(payload.features[0].id, "f1");
  assert.equal(payload.features[0].layerId, "park");
  assert.equal(payload.features[0].snapshotVersion, 3);
  assert.equal(pressEventToFeatureClick({ nativeEvent: {} }), null);
  assert.deepEqual(
    pressEventToFeatureClick({
      nativeEvent: { coordinate: { longitude: 121.5, latitude: 31.24 } },
    }).lngLat,
    [121.5, 31.24]);
});

test("controller: 离线准备/Scene/数据集/点选兜底/框选事件", async () => {
  const controller = new AtlasMobileController();
  const seen = [];
  for (const type of ["map:load", "scene:load", "layer:load",
    "feature:click", "boxselect", "selection:change", "map:error"]) {
    controller.bus.on(type, (p) => seen.push([type, p]));
  }

  const manifest = makeManifest();
  const prepared = controller.prepareOfflineMap(
    manifest, "file:///data/packs/lujiazui", sampleStyle);
  assert.match(prepared.style.sources.basemap.url, /^pmtiles:\/\/file:\/\//);
  assert.equal(prepared.camera.pitch, 0);
  assert.match(prepared.attribution, /OpenStreetMap/);
  await controller.notifyMapLoaded(false);

  await controller.loadScene({
    sceneVersion: "1.0", crs: "WGS84",
    objects: [{ id: "gate", type: "marker", position: [121.5, 31.24] }],
  });
  await assert.rejects(
    () => controller.loadScene({ sceneVersion: "1.0", crs: "GCJ-02", objects: [] }),
    /WGS84/);

  await controller.registerDataset({
    layerId: "park", snapshotId: "snap-1", snapshotVersion: 3,
    features: [{
      type: "Feature", id: "f1",
      geometry: { type: "Point", coordinates: [121.5, 31.24] },
      properties: { name: "甲公园" },
    }],
  });

  // 原生未命中 -> 离线索引半径兜底
  const click = await controller.handlePress(
    { nativeEvent: { lngLat: [121.5001, 31.2401], features: [] } });
  assert.equal(click.features[0].id, "f1");

  // 坐标提取失败 -> map:error 明示
  assert.equal(await controller.handlePress({ nativeEvent: {} }), null);

  const box = await controller.boxSelect([121.49, 31.23, 121.51, 31.25]);
  assert.equal(box.total, 1);
  assert.deepEqual(controller.selection, ["f1"]);
  await controller.boxSelect([121.49, 31.23, 121.51, 31.25], "invert");
  assert.deepEqual(controller.selection, []);

  const types = seen.map(([t]) => t);
  for (const expected of ["map:load", "scene:load", "layer:load",
    "feature:click", "boxselect", "selection:change", "map:error"]) {
    assert.ok(types.includes(expected), `缺少事件 ${expected}`);
  }
});

test("controller: 轨迹回放事件进总线", async () => {
  const controller = new AtlasMobileController();
  const playback = [];
  controller.bus.on("track:playback", (p) => playback.push(p));
  controller.loadTrack("t1", trackPoints, { gaps: trackGaps });
  controller.player.play();
  const t0 = Date.parse("2026-12-31T00:00:00Z");
  await controller.tickPlayback(t0);
  await controller.tickPlayback(t0 + 50_000);
  assert.equal(playback.length, 2);
  assert.equal(playback[1].inGap, true);
});
