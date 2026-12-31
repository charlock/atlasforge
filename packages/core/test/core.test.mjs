import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EventBus, AtlasClient, AtlasApiError, AtlasTimeoutError, AtlasNetworkError,
  validateScene, assertScene, SceneValidationError,
  pointInBBox, bboxIntersects, bboxContainsBBox, selectObjectsByBBox,
  objectIntersectsBBox, haversineMeters,
} from "../dist/index.js";

const scene = {
  sceneVersion: "1.0",
  crs: "WGS84",
  basemap: { id: "cn-shanghai", version: "2026.12", style: "default@3" },
  camera: { center: [121.5, 31.24], zoom: 14 },
  objects: [
    { id: "gate-1", type: "marker", position: [121.5, 31.24], label: "正门" },
    { id: "route-1", type: "path", coordinates: [[121.49, 31.23], [121.51, 31.25]] },
    { id: "zone-1", type: "area", coordinates: [[[121.49, 31.23], [121.51, 31.23], [121.51, 31.25], [121.49, 31.25]]] },
    { id: "truck-1", type: "model", asset: "gltf/milk-truck@2", position: [121.501, 31.241], heading: 45 },
  ],
};

test("validateScene: 合法场景通过，未闭合环只警告", () => {
  const r = validateScene(scene);
  assert.equal(r.ok, true);
  assert.deepEqual(r.skippedObjectIds, []);
  assert.ok(r.issues.some((i) => i.severity === "warning" && i.path.includes("coordinates")));
  assert.equal(assertScene(scene).objects.length, 4);
});

test("validateScene: 版本过新 / 非 WGS84 / 重复 id 明确拒绝", () => {
  const r1 = validateScene({ ...scene, sceneVersion: "2.0" });
  assert.equal(r1.ok, false);
  assert.match(r1.issues[0].message, /升级 SDK/);
  const r2 = validateScene({ ...scene, crs: "GCJ-02" });
  assert.equal(r2.ok, false);
  assert.match(r2.issues.find((i) => i.path === "$.crs").message, /WGS84 单包/);
  const dup = { ...scene, objects: [scene.objects[0], scene.objects[0]] };
  assert.equal(validateScene(dup).ok, false);
  assert.throws(() => assertScene({ ...scene, crs: "GCJ-02" }), SceneValidationError);
});

test("validateScene: 未知对象类型明示跳过不整场失败", () => {
  const s = { ...scene, objects: [...scene.objects, { id: "x1", type: "hologram" }] };
  const r = validateScene(s);
  assert.equal(r.ok, true);
  assert.deepEqual(r.skippedObjectIds, ["x1"]);
});

test("geometry: bbox 包含/相交/跨反经线", () => {
  const box = [121.49, 31.23, 121.51, 31.25];
  assert.equal(pointInBBox([121.5, 31.24], box), true);
  assert.equal(pointInBBox([121.6, 31.24], box), false);
  assert.equal(pointInBBox([121.51, 31.25], box), true); // 含边界
  assert.equal(pointInBBox([179, 0], [170, -10, -170, 10]), true); // 跨线
  assert.equal(pointInBBox([0, 0], [170, -10, -170, 10]), false);
  assert.equal(bboxIntersects(box, [121.5, 31.24, 121.6, 31.3]), true);
  assert.equal(bboxIntersects(box, [122, 32, 123, 33]), false);
  assert.equal(bboxContainsBBox(box, [121.495, 31.235, 121.505, 31.245]), true);
  assert.equal(bboxContainsBBox(box, [121.48, 31.235, 121.505, 31.245]), false);
});

test("selection: 框选命中 marker/path/area/model，selectable=false 跳过", () => {
  const box = [121.495, 31.235, 121.505, 31.245];
  const hits = selectObjectsByBBox(scene.objects, box).map((o) => o.id);
  assert.deepEqual(hits.sort(), ["gate-1", "route-1", "truck-1", "zone-1"]);
  // 小框完全落在 area 内部（无顶点在框内）也应命中 area
  const inner = [121.499, 31.239, 121.500, 31.240];
  assert.equal(objectIntersectsBBox(scene.objects[2], inner), true);
  const far = [122, 32, 122.1, 32.1];
  assert.deepEqual(selectObjectsByBBox(scene.objects, far), []);
  const noSel = [{ ...scene.objects[0], selectable: false }];
  assert.deepEqual(selectObjectsByBBox(noSel, box), []);
});

test("haversine: 陆家嘴到外滩约 1.5km 量级", () => {
  const d = haversineMeters([121.4998, 31.2397], [121.4905, 31.2400]);
  assert.ok(d > 800 && d < 1200, `d=${d}`);
});

test("EventBus: on/off/once 与退订函数", async () => {
  const bus = new EventBus();
  const seen = [];
  const off = bus.on("feature:click", (p) => seen.push(p.features.length));
  bus.once("feature:click", () => seen.push("once"));
  await bus.emit("feature:click", { lngLat: [121.5, 31.24], features: [{}] });
  off();
  await bus.emit("feature:click", { lngLat: [121.5, 31.24], features: [] });
  assert.deepEqual(seen, [1, "once"]);
});

test("EventBus: 中间件拦截与改写选中集", async () => {
  const bus = new EventBus();
  const seen = [];
  bus.on("boxselect", (p) => seen.push(p.features.map((f) => f.id)));
  // 改写：过滤掉 id=drop
  bus.use(({ type, payload }) => {
    if (type === "boxselect") {
      return { ...payload, features: payload.features.filter((f) => f.id !== "drop") };
    }
  });
  const r = await bus.emit("boxselect", {
    bbox: [0, 0, 1, 1], mode: "replace",
    features: [{ id: "keep", type: "marker", properties: {} },
               { id: "drop", type: "marker", properties: {} }],
  });
  assert.equal(r.cancelled, false);
  assert.deepEqual(seen, [["keep"]]);

  const bus2 = new EventBus();
  let called = false;
  bus2.on("feature:click", () => { called = true; });
  bus2.use(() => false); // 拦截
  const r2 = await bus2.emit("feature:click", { lngLat: [0, 0], features: [] });
  assert.equal(r2.cancelled, true);
  assert.equal(called, false);
});

test("EventBus: 处理器错误收集不吞", async () => {
  const errors = [];
  const bus = new EventBus({ onHandlerError: (t, e) => errors.push([t, e.message]) });
  bus.on("map:load", () => { throw new Error("boom"); });
  const r = await bus.emit("map:load", { degraded: false });
  assert.equal(r.handlerErrors.length, 1);
  assert.deepEqual(errors, [["map:load", "boom"]]);
});

function fakeResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k] ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("AtlasClient: access_key 头、成功解析", async () => {
  let seenHeaders;
  const client = new AtlasClient({
    baseUrl: "https://example.test/", accessKey: "k-123",
    fetchFn: async (url, init) => {
      seenHeaders = init.headers;
      assert.equal(url, "https://example.test/api/v1/basemaps");
      return fakeResponse(200, [{ id: "cn", version: "2026.12" }]);
    },
  });
  const list = await client.getBasemaps();
  assert.equal(list[0].id, "cn");
  assert.equal(seenHeaders["Authorization"], "Bearer k-123");
});

test("AtlasClient: 5xx 重试后成功；4xx 不重试且错误类型化", async () => {
  let calls = 0;
  const client = new AtlasClient({
    retries: 2, sleepFn: async () => {}, randomFn: () => 0,
    fetchFn: async () => (++calls < 3
      ? fakeResponse(503, { code: "UPSTREAM", message: "busy" })
      : fakeResponse(200, { ok: true })),
  });
  assert.deepEqual(await client.request("/api/v1/basemaps"), { ok: true });
  assert.equal(calls, 3);

  let calls4 = 0;
  const client4 = new AtlasClient({
    retries: 2, sleepFn: async () => {},
    fetchFn: async () => { calls4++; return fakeResponse(404, { code: "SNAPSHOT_NOT_FOUND", message: "no", requestId: "r1" }); },
  });
  await assert.rejects(client4.getSnapshot("x"), (e) =>
    e instanceof AtlasApiError && e.status === 404 &&
    e.code === "SNAPSHOT_NOT_FOUND" && e.requestId === "r1");
  assert.equal(calls4, 1);
});

test("AtlasClient: 超时与网络错误类型化；非幂等不重试", async () => {
  const slow = new AtlasClient({
    timeoutMs: 10, retries: 0,
    fetchFn: (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  await assert.rejects(slow.getBasemaps(), AtlasTimeoutError);

  let posts = 0;
  const net = new AtlasClient({
    retries: 3, sleepFn: async () => {},
    fetchFn: async () => { posts++; throw new Error("conn refused"); },
  });
  await assert.rejects(net.request("/api/v1/layers", { method: "POST", body: {} }),
    AtlasNetworkError);
  assert.equal(posts, 1);
});

// ---------- 第 1 期：图层/要素/快照/聚合/资产客户端 ----------

function recordingClient(handler) {
  const calls = [];
  const client = new AtlasClient({
    accessKey: "k-write", retries: 0,
    fetchFn: async (url, init) => {
      calls.push({ url, method: init.method,
        body: init.body ? JSON.parse(init.body) : undefined,
        headers: init.headers });
      return handler(url, init);
    },
  });
  return { client, calls };
}

test("AtlasClient: {data} 信封解包（含 getBasemaps 口径统一）", async () => {
  const { client } = recordingClient(() =>
    fakeResponse(200, { data: [{ id: "cn", version: "2026.12" }], source: "x" }));
  const list = await client.getBasemaps();
  assert.equal(Array.isArray(list), true);
  assert.equal(list[0].id, "cn");
});

test("AtlasClient: 图层 CRUD 路径/方法/请求体", async () => {
  const layer = { id: "L1", name: "园区POI", geometryType: "point", version: 3 };
  const { client, calls } = recordingClient((url, init) => {
    if (init.method === "DELETE") return fakeResponse(204, "");
    return fakeResponse(200, { data: init.method === "GET" && url.endsWith("/layers") ? [layer] : layer });
  });
  assert.deepEqual((await client.listLayers()).map((l) => l.id), ["L1"]);
  await client.createLayer({ name: "园区POI", geometryType: "point" });
  await client.getLayer("L1");
  await client.updateLayer("L1", { name: "改名", expectedVersion: 3 });
  await client.deleteLayer("L1");
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["GET", "/api/v1/layers"],
    ["POST", "/api/v1/layers"],
    ["GET", "/api/v1/layers/L1"],
    ["PATCH", "/api/v1/layers/L1"],
    ["DELETE", "/api/v1/layers/L1"],
  ]);
  assert.equal(calls[3].body.expectedVersion, 3);
  assert.equal(calls[0].headers["Authorization"], "Bearer k-write");
});

test("AtlasClient: 要素查询 meta 透传、批量建/改/删路径", async () => {
  const fc = { type: "FeatureCollection", features: [
    { type: "Feature", id: "f1", geometry: { type: "Point", coordinates: [121.5, 31.24] },
      properties: { name: "正门", _version: 2 } }] };
  const { client, calls } = recordingClient((url, init) => {
    if (init.method === "GET") return fakeResponse(200, { data: fc, meta: { total: 1, limit: 10, offset: 0 } });
    if (init.method === "POST") return fakeResponse(201, { data: fc });
    if (init.method === "DELETE") return fakeResponse(204, "");
    return fakeResponse(200, { data: fc.features[0] });
  });
  const listed = await client.listFeatures("L1", { bbox: [121.49, 31.23, 121.51, 31.25], limit: 10, offset: 0 });
  assert.equal(listed.features[0].properties._version, 2);
  assert.equal(listed.meta.total, 1);
  assert.match(calls[0].url, /bbox=121\.49%2C31\.23%2C121\.51%2C31\.25/);
  const created = await client.createFeatures("L1", fc.features);
  assert.equal(created[0].id, "f1");
  assert.deepEqual(Object.keys(calls[1].body), ["features"]);
  await client.updateFeature("L1", "f1", { properties: { name: "南门" }, expectedVersion: 2 });
  await client.deleteFeature("L1", "f1", 2);
  assert.deepEqual(calls.slice(2).map((c) => [c.method, c.url]), [
    ["PATCH", "/api/v1/layers/L1/features/f1"],
    ["DELETE", "/api/v1/layers/L1/features/f1"],
  ]);
  assert.equal(calls[3].body.expectedVersion, 2);
});

test("AtlasClient: 导入/导出/发布/快照/回滚/聚合/资产/Scene 路径", async () => {
  const { client, calls } = recordingClient((url) => {
    if (url.endsWith("/export")) return fakeResponse(200, { data: { type: "FeatureCollection", features: [] } });
    if (url.endsWith("/snapshots")) return fakeResponse(200, { data: [{ id: "S1", layerId: "L1", version: 1 }] });
    if (url.includes("/snapshots/")) return fakeResponse(200, { data: {
      meta: { id: "S1", layerId: "L1", version: 1 },
      content: { type: "FeatureCollection", features: [] } } });
    if (url.endsWith("/aggregate")) return fakeResponse(200, { data: {
      method: "grid", totalFeatures: 3, clusters: [{ id: 1, count: 3, center: [121.5, 31.24] }], note: "仅展示" } });
    if (url.endsWith("/assets/presign-upload")) return fakeResponse(200, { data: {
      url: "https://example.test/up", method: "PUT", key: "tenants/t/assets/icon/a.png" } });
    if (url.endsWith("/assets")) return fakeResponse(200, { data: [{ id: "A1", assetType: "icon", metadata: { group: "园区" } }] });
    return fakeResponse(200, { data: { id: "S1", layerId: "L1", version: 1 } });
  });
  await client.importLayerGeoJSON("L1", { type: "FeatureCollection", features: [] });
  assert.equal((await client.exportLayerGeoJSON("L1")).type, "FeatureCollection");
  assert.equal((await client.publishLayer("L1", "首发")).version, 1);
  assert.equal((await client.listSnapshots("L1"))[0].id, "S1");
  assert.equal((await client.getSnapshot("S1")).meta.version, 1);
  await client.rollbackLayer("L1", 1);
  const agg = await client.aggregate({ layerId: "L1", method: "grid", cellSizeMeters: 200 });
  assert.equal(agg.clusters[0].count, 3);
  assert.equal((await client.listAssets())[0].metadata.group, "园区");
  await client.createAsset({ assetType: "icon", objectKey: "tenants/t/assets/icon/a.png", metadata: { group: "园区" } });
  assert.match((await client.presignUpload({ assetType: "icon", filename: "a.png" })).key, /icon/);
  await client.putScene("scene-1", scene);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["POST", "/api/v1/layers/L1/import"],
    ["GET", "/api/v1/layers/L1/export"],
    ["POST", "/api/v1/layers/L1/publish"],
    ["GET", "/api/v1/layers/L1/snapshots"],
    ["GET", "/api/v1/snapshots/S1"],
    ["POST", "/api/v1/layers/L1/rollback"],
    ["POST", "/api/v1/aggregate"],
    ["GET", "/api/v1/assets"],
    ["POST", "/api/v1/assets"],
    ["POST", "/api/v1/assets/presign-upload"],
    ["PUT", "/api/v1/scenes/scene-1"],
  ]);
  assert.deepEqual(calls[0].body.geojson.type, "FeatureCollection");
  assert.deepEqual(calls[5].body, { version: 1 });
});

test("AtlasClient: 401/403/409 错误类型化不吞", async () => {
  for (const [status, code] of [[401, "UNAUTHORIZED"], [403, "FORBIDDEN"], [409, "VERSION_CONFLICT"]]) {
    const { client } = recordingClient(() =>
      fakeResponse(status, { code, message: "m", requestId: "r" }));
    await assert.rejects(client.updateLayer("L1", { expectedVersion: 1 }), (e) =>
      e instanceof AtlasApiError && e.status === status && e.code === code);
  }
});

test("EventBus: 第 1 期 layer/snapshot/aggregate 事件", async () => {
  const bus = new EventBus();
  const seen = [];
  bus.on("layer:load", (p) => seen.push(["layer:load", p.layerId, p.featureCount]));
  bus.on("snapshot:change", (p) => seen.push(["snapshot:change", p.snapshotId, p.version]));
  bus.on("aggregate:load", (p) => seen.push(["aggregate:load", p.method, p.clusterCount]));
  bus.on("layer:visibility", (p) => seen.push(["layer:visibility", p.visible]));
  await bus.emit("layer:load", { layerId: "L1", source: "snapshot", snapshotId: "S1", snapshotVersion: 2, featureCount: 5 });
  await bus.emit("snapshot:change", { layerId: "L1", snapshotId: "S1", version: 2 });
  await bus.emit("aggregate:load", { layerId: "L1", method: "dbscan", totalFeatures: 9, clusterCount: 2 });
  await bus.emit("layer:visibility", { layerId: "L1", visible: false });
  assert.deepEqual(seen, [
    ["layer:load", "L1", 5],
    ["snapshot:change", "S1", 2],
    ["aggregate:load", "dbscan", 2],
    ["layer:visibility", false],
  ]);
});

test("AtlasClient: 快照扁平形态与 Scene document 包裹归一化", async () => {
  const { client } = recordingClient((url) => {
    if (url.includes("/snapshots/")) return fakeResponse(200, { data: {
      id: "S9", layerId: "L1", version: 4, hash: "h", featureCount: 1,
      style: { color: "#111111" }, schema: { fields: [] },
      content: { type: "FeatureCollection", features: [] }, aggregate: null } });
    if (url.includes("/scenes/")) return fakeResponse(200, { data: {
      id: "scene-1", version: 2, document: scene } });
    if (url.endsWith("/features")) return fakeResponse(201, { data: {
      created: ["f1"],
      features: { type: "FeatureCollection", features: [
        { type: "Feature", id: "f1", geometry: null, properties: {} }] } } });
    return fakeResponse(200, { data: {} });
  });
  const snap = await client.getSnapshot("S9");
  assert.equal(snap.meta.layerId, "L1");
  assert.equal(snap.meta.version, 4);
  assert.equal(snap.style.color, "#111111");
  assert.equal((await client.getScene("scene-1")).sceneVersion, "1.0");
  const created = await client.createFeatures("L1", []);
  assert.equal(created[0].id, "f1");
});
