import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AtlasClient, AtlasApiError, SseParser, sseFrameToEvent,
  splitTrackSegments, isInTrackGap, normalizeServerEvent,
  resourcePositionLngLat, samplePropertiesForFields,
} from "../dist/index.js";

function fakeResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function recordingClient(handler) {
  const calls = [];
  const client = new AtlasClient({
    baseUrl: "",
    accessKey: "test-key",
    retries: 0,
    sleepFn: async () => {},
    fetchFn: async (url, init) => {
      calls.push({
        url, method: init.method,
        body: init.body ? JSON.parse(init.body) : undefined,
        headers: init.headers,
      });
      return handler(url, init);
    },
  });
  return { client, calls };
}

const polygon = {
  type: "Polygon",
  coordinates: [[[121.497, 31.241], [121.504, 31.241],
    [121.504, 31.232], [121.497, 31.232], [121.497, 31.241]]],
};

test("AtlasClient 第2期: 拓扑各操作路径/请求体/信封解包", async () => {
  const { client, calls } = recordingClient((url) => {
    if (url.endsWith("/contains")) {
      return fakeResponse(200, { data: {
        operation: "contains", result: true, engine: "postgis", note: "n" } });
    }
    if (url.endsWith("/buffer")) {
      return fakeResponse(200, { data: {
        operation: "buffer", engine: "postgis",
        result: { type: "Polygon", coordinates: [] } } });
    }
    if (url.endsWith("/nearest")) {
      return fakeResponse(200, { data: {
        operation: "nearest", engine: "postgis",
        result: { type: "FeatureCollection", features: [{
          type: "Feature", id: "f1",
          geometry: { type: "Point", coordinates: [121.5, 31.24] },
          properties: { _distanceMeters: 42 } }] } } });
    }
    if (url.endsWith("/route")) {
      return fakeResponse(200, { data: {
        operation: "route", engine: "pgrouting", note: "演示路网",
        distanceMeters: 1200, durationSeconds: 180,
        result: { type: "Feature",
          geometry: { type: "LineString", coordinates: [[121.49, 31.24], [121.5, 31.23]] },
          properties: {} } } });
    }
    if (url.endsWith("/isochrone")) {
      return fakeResponse(200, { data: {
        operation: "isochrone", engine: "pgrouting", reachableEdgeCount: 17,
        result: { type: "Feature", geometry: polygon, properties: {} } } });
    }
    return fakeResponse(200, { data: { operation: "x", result: false } });
  });
  const contains = await client.topologyContains({ a: polygon, b: [121.5, 31.236] });
  assert.equal(contains.result, true);
  assert.equal(contains.engine, "postgis");
  await client.topologyIntersects({ a: polygon, b: polygon });
  await client.topologyWithin({ a: [121.5, 31.236], b: polygon });
  await client.topologyDwithin({ a: [121.5, 31.236], b: polygon, distanceMeters: 100 });
  const buffer = await client.topologyBuffer({ a: [121.5, 31.236], distanceMeters: 300 });
  assert.equal(buffer.result.type, "Polygon");
  await client.topologyUnion({ a: polygon, b: polygon });
  await client.topologyIntersection({ a: polygon, b: polygon });
  await client.topologyDifference({ a: polygon, b: polygon });
  const nearest = await client.topologyNearest({
    point: [121.5, 31.236], layerId: "L1", limit: 3 });
  assert.equal(nearest.result.features[0].properties._distanceMeters, 42);
  const route = await client.planRoute({
    networkId: "net1", from: [121.49, 31.24], to: [121.5, 31.23] });
  assert.equal(route.distanceMeters, 1200);
  const iso = await client.isochrone({
    networkId: "net1", from: [121.5, 31.236], maxMinutes: 5 });
  assert.equal(iso.reachableEdgeCount, 17);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["POST", "/api/v1/topology/contains"],
    ["POST", "/api/v1/topology/intersects"],
    ["POST", "/api/v1/topology/within"],
    ["POST", "/api/v1/topology/dwithin"],
    ["POST", "/api/v1/topology/buffer"],
    ["POST", "/api/v1/topology/union"],
    ["POST", "/api/v1/topology/intersection"],
    ["POST", "/api/v1/topology/difference"],
    ["POST", "/api/v1/topology/nearest"],
    ["POST", "/api/v1/topology/route"],
    ["POST", "/api/v1/topology/isochrone"],
  ]);
  assert.equal(calls[3].body.distanceMeters, 100);
  assert.equal(calls[8].body.layerId, "L1");
  assert.equal(calls[9].body.networkId, "net1");
});

test("AtlasClient 第2期: 路网/围栏/事件 CRUD 路径", async () => {
  const { client, calls } = recordingClient((url, init) => {
    if (init.method === "DELETE") return fakeResponse(204, "");
    if (url.endsWith("/road-networks") && init.method === "GET") {
      return fakeResponse(200, { data: [{ id: "net1", name: "演示", edgeCount: 9 }] });
    }
    if (url.endsWith("/road-networks")) {
      return fakeResponse(201, { data: {
        id: "net1", name: "演示", edgeCount: 9, nodeCount: 8,
        componentCount: 1, isolatedEdgeCount: 0 } });
    }
    if (url.includes("/events?")) {
      return fakeResponse(200, { data: [{
        id: "e1", type: "geofence:enter", geofenceId: "g1", trackId: "t1",
        lngLat: [121.5, 31.236], at: "2026-12-31T10:00:00Z" }] });
    }
    if (url.endsWith("/geofences") && init.method === "GET") {
      return fakeResponse(200, { data: [{ id: "g1", name: "核心区", geometry: polygon }] });
    }
    return fakeResponse(200, { data: {
      id: "g1", name: "核心区", geometry: polygon,
      hysteresisMeters: 10, minDwellSeconds: 60, enabled: true, version: 1 } });
  });
  const net = await client.createRoadNetwork({
    name: "演示路网", source: "demo",
    geojson: { type: "FeatureCollection", features: [] } });
  assert.equal(net.edgeCount, 9);
  assert.equal((await client.listRoadNetworks())[0].id, "net1");
  await client.getRoadNetwork("net1");
  assert.equal((await client.listGeofences())[0].id, "g1");
  const fence = await client.createGeofence({
    name: "核心区", geometry: polygon, hysteresisMeters: 10,
    minDwellSeconds: 60, enabled: true });
  assert.equal(fence.version, 1);
  await client.getGeofence("g1");
  await client.updateGeofence("g1", { enabled: false, expectedVersion: 1 });
  await client.deleteGeofence("g1");
  const events = await client.listEvents({ trackId: "t1", geofenceId: "g1" });
  assert.equal(events[0].kind, "enter");
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["POST", "/api/v1/topology/road-networks"],
    ["GET", "/api/v1/topology/road-networks"],
    ["GET", "/api/v1/topology/road-networks/net1"],
    ["GET", "/api/v1/geofences"],
    ["POST", "/api/v1/geofences"],
    ["GET", "/api/v1/geofences/g1"],
    ["PATCH", "/api/v1/geofences/g1"],
    ["DELETE", "/api/v1/geofences/g1"],
    ["GET", "/api/v1/events?trackId=t1&geofenceId=g1"],
  ]);
});

test("AtlasClient 第2期: 轨迹创建/上报/采样/事件路径与归一化", async () => {
  const { client, calls } = recordingClient((url, init) => {
    if (url.endsWith("/tracks/positions")) {
      return fakeResponse(200, { data: {
        accepted: 3,
        events: [{ type: "exit", geofenceId: "g1", trackId: "t1",
          lngLat: [121.506, 31.236], at: "2026-12-31T10:10:00Z" }],
        gaps: [{ fromAt: "2026-12-31T10:03:00Z",
          toAt: "2026-12-31T10:09:00Z", gapSeconds: 360 }] } });
    }
    if (url.includes("/positions?")) {
      return fakeResponse(200, { data: {
        points: [{ lngLat: [121.5, 31.236], at: "2026-12-31T10:00:00Z" }],
        gaps: [] } });
    }
    if (url.endsWith("/events")) {
      return fakeResponse(200, { data: [{ type: "geofence:uncertain",
        trackId: "t1", at: "2026-12-31T10:05:00Z" }] });
    }
    if (url.endsWith("/tracks") && init.method === "GET") {
      return fakeResponse(200, { data: [{ id: "t1", name: "演示轨迹" }] });
    }
    return fakeResponse(201, { data: { id: "t1", name: "演示轨迹" } });
  });
  await client.createTrack({ id: "t1", name: "演示轨迹", subjectId: "s1" });
  assert.equal((await client.listTracks())[0].id, "t1");
  await client.getTrack("t1");
  const reported = await client.reportPositions({
    trackId: "t1",
    positions: [{ lngLat: [121.5, 31.236], at: "2026-12-31T10:00:00Z",
      accuracyMeters: 8, source: "demo" }] });
  assert.equal(reported.accepted, 3);
  assert.equal(reported.events[0].kind, "exit");
  assert.equal(reported.gaps[0].gapSeconds, 360);
  const positions = await client.getTrackPositions("t1", { gapSeconds: 120 });
  assert.equal(positions.points.length, 1);
  const trackEvents = await client.getTrackEvents("t1");
  assert.equal(trackEvents[0].kind, "uncertain");
  assert.equal(trackEvents[0].uncertain, true);
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["POST", "/api/v1/tracks"],
    ["GET", "/api/v1/tracks"],
    ["GET", "/api/v1/tracks/t1"],
    ["POST", "/api/v1/tracks/positions"],
    ["GET", "/api/v1/tracks/t1/positions?gapSeconds=120"],
    ["GET", "/api/v1/tracks/t1/events"],
  ]);
  assert.equal(calls[3].body.positions[0].accuracyMeters, 8);
});

test("AtlasClient 第2期: 富资源类别模板/注册/资源筛选 CRUD", async () => {
  const { client, calls } = recordingClient((url, init) => {
    if (init.method === "DELETE") return fakeResponse(204, "");
    if (url.endsWith("/resource-categories/templates")) {
      return fakeResponse(200, { data: [
        { id: "hotel", name: "酒店", fields: [{ name: "star", type: "integer" }] },
        { id: "scenic", name: "景点", fields: [] }] });
    }
    if (url.includes("/resources?")) {
      return fakeResponse(200, { data: [{
        id: "r1", categoryId: "hotel", name: "演示酒店",
        position: [121.5012, 31.2344], properties: { star: 5 }, version: 1 }] });
    }
    if (url.endsWith("/resource-categories") && init.method === "GET") {
      return fakeResponse(200, { data: [{ id: "hotel", name: "酒店", fields: [] }] });
    }
    if (url.includes("/resource-categories")) {
      return fakeResponse(200, { data: { id: "hotel", name: "酒店", fields: [] } });
    }
    return fakeResponse(200, { data: {
      id: "r1", categoryId: "hotel", name: "演示酒店",
      position: [121.5012, 31.2344], properties: { star: 5 }, version: 1 } });
  });
  const templates = await client.listResourceCategoryTemplates();
  assert.deepEqual(templates.map((t) => t.id), ["hotel", "scenic"]);
  await client.listResourceCategories();
  await client.registerResourceCategory({
    id: "hotel", name: "酒店", fields: templates[0].fields, icon: "H" });
  await client.getResourceCategory("hotel");
  await client.updateResourceCategory("hotel", { icon: "🏨" });
  await client.deleteResourceCategory("hotel");
  const resources = await client.listResources({
    category: "hotel", bbox: [121.49, 31.23, 121.51, 31.25],
    q: "演示", props: { star: 5 } });
  assert.equal(resources[0].properties.star, 5);
  await client.createResource({
    categoryId: "hotel", name: "演示酒店",
    position: [121.5012, 31.2344], properties: { star: 5 } });
  await client.getResource("r1");
  await client.updateResource("r1", { name: "改名", expectedVersion: 1 });
  await client.deleteResource("r1");
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["GET", "/api/v1/resource-categories/templates"],
    ["GET", "/api/v1/resource-categories"],
    ["POST", "/api/v1/resource-categories"],
    ["GET", "/api/v1/resource-categories/hotel"],
    ["PATCH", "/api/v1/resource-categories/hotel"],
    ["DELETE", "/api/v1/resource-categories/hotel"],
    ["GET", "/api/v1/resources?category=hotel&bbox=121.49%2C31.23%2C121.51%2C31.25&q=%E6%BC%94%E7%A4%BA&prop.star=5"],
    ["POST", "/api/v1/resources"],
    ["GET", "/api/v1/resources/r1"],
    ["PATCH", "/api/v1/resources/r1"],
    ["DELETE", "/api/v1/resources/r1"],
  ]);
});

test("SseParser: 分片/心跳/多行 data/id/event 与 flush", () => {
  const parser = new SseParser();
  assert.deepEqual(parser.feed(": heartbeat\n\n"), []);
  assert.deepEqual(parser.feed("id: 7\nevent: geofence:enter\nda"), []);
  const frames = parser.feed(
    "ta: {\"geofenceId\":\"g1\",\"trackId\":\"t1\"}\n\n" +
    "data: {\"type\":\"geofence:exit\"}\r\n\r\n");
  assert.equal(frames.length, 2);
  assert.equal(frames[0].id, "7");
  const enter = sseFrameToEvent(frames[0]);
  assert.equal(enter.kind, "enter");
  assert.equal(enter.geofenceId, "g1");
  assert.equal(enter.id, "7");
  assert.equal(sseFrameToEvent(frames[1]).kind, "exit");
  const tail = parser.feed("data: {\"type\":\"track:update\"}");
  assert.deepEqual(tail, []);
  assert.equal(sseFrameToEvent(parser.flush()[0]).kind, "track");
});

test("AtlasClient.streamEvents: Bearer 头流式读、401 类型化不吞", async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        "id: 1\ndata: {\"type\":\"geofence:enter\",\"geofenceId\":\"g1\",\"trackId\":\"t1\",\"lngLat\":[121.5,31.236],\"at\":\"2026-12-31T10:00:00Z\"}\n\n"));
      controller.enqueue(encoder.encode(
        "data: {\"type\":\"geofence:uncertain\",\"trackId\":\"t1\",\"at\":\"2026-12-31T10:05:00Z\"}\n\n"));
      controller.close();
    },
  });
  let seenHeaders;
  let seenUrl;
  const client = new AtlasClient({
    accessKey: "k1",
    fetchFn: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return { ok: true, status: 200, body: stream,
        headers: { get: () => null }, text: async () => "" };
    },
  });
  const events = [];
  await client.streamEvents({
    since: "2026-12-31T09:00:00Z",
    onEvent: (e) => events.push(e),
  });
  assert.equal(seenUrl, "/api/v1/events/stream?since=2026-12-31T09%3A00%3A00Z");
  assert.equal(seenHeaders.Authorization, "Bearer k1");
  assert.equal(seenHeaders.Accept, "text/event-stream");
  assert.deepEqual(events.map((e) => e.kind), ["enter", "uncertain"]);
  assert.equal(events[1].uncertain, true);

  const denied = new AtlasClient({
    fetchFn: async () => ({
      ok: false, status: 401, body: null,
      headers: { get: () => null },
      text: async () => JSON.stringify({ code: "UNAUTHORIZED", message: "无 key" }),
    }),
  });
  await assert.rejects(
    denied.streamEvents({ onEvent: () => {} }),
    (e) => e instanceof AtlasApiError && e.status === 401);
});

test("splitTrackSegments: gap 断开不插值、阈值断开、排序", () => {
  const at = (min) => `2026-12-31T10:${String(min).padStart(2, "0")}:00Z`;
  const points = [
    { lngLat: [121.502, 31.236], at: at(9) },
    { lngLat: [121.498, 31.236], at: at(0) },
    { lngLat: [121.499, 31.236], at: at(1) },
    { lngLat: [121.503, 31.236], at: at(10) },
  ];
  const gaps = [{ fromAt: at(1), toAt: at(9), gapSeconds: 480 }];
  const segments = splitTrackSegments(points, { gaps });
  assert.deepEqual(segments.map((s) => s.length), [2, 2]);
  assert.equal(segments[0][0].lngLat[0], 121.498);
  // 无 gap 信息时按阈值断开
  assert.deepEqual(
    splitTrackSegments(points, { gapSeconds: 120 }).map((s) => s.length),
    [2, 2]);
  // 无 gap 无阈值：单段（只连真实采样）
  assert.deepEqual(splitTrackSegments(points).map((s) => s.length), [4]);
  assert.equal(isInTrackGap(Date.parse(at(5)), gaps), true);
  assert.equal(isInTrackGap(Date.parse(at(1)), gaps), false);
});

test("normalizeServerEvent / resourcePositionLngLat / sampleProperties", () => {
  const ev = normalizeServerEvent({
    eventId: "e9", type: "geofence_exit", position: { lng: 121.5, lat: 31.2 },
    timestamp: "2026-12-31T10:00:00Z" });
  assert.equal(ev.kind, "exit");
  assert.equal(ev.id, "e9");
  assert.deepEqual(ev.lngLat, [121.5, 31.2]);
  assert.equal(ev.at, "2026-12-31T10:00:00Z");

  assert.deepEqual(resourcePositionLngLat([121.5, 31.2]), [121.5, 31.2]);
  assert.deepEqual(
    resourcePositionLngLat({ type: "Point", coordinates: [121.5, 31.2] }),
    [121.5, 31.2]);
  assert.equal(resourcePositionLngLat({ type: "Point", coordinates: ["x"] }), null);
  assert.equal(resourcePositionLngLat(null), null);

  const props = samplePropertiesForFields([
    { name: "star", type: "integer", required: true },
    { name: "rating", type: "number" },
    { name: "phone", type: "string" },
    { name: "address", type: "string" },
    { name: "level", type: "string", options: ["5A", "4A"] },
    { name: "open", type: "boolean" },
  ], "演示酒店");
  assert.equal(props.star, 5);
  assert.equal(props.rating, 4.8);
  assert.match(props.phone, /演示/);
  assert.equal(props.level, "5A");
  assert.equal(props.open, true);
});
