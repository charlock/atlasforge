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
