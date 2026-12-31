import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoryColor, categoryIconText, filterResourcesLocal,
  geofencesToGeoJSON, overlayLayerIds, resourcesToGeoJSON,
  topologyResultToGeoJSON, trackToGeoJSON,
  TOPOLOGY_SOURCE_ID, RESOURCE_SOURCE_ID,
} from "../dist/phase2.js";

const at = (min) => `2026-12-31T10:${String(min).padStart(2, "0")}:00Z`;

test("trackToGeoJSON: gap 分段断开、采样点全保留、单点段不造线", () => {
  const points = [
    { lngLat: [121.498, 31.236], at: at(0) },
    { lngLat: [121.499, 31.236], at: at(1) },
    { lngLat: [121.502, 31.236], at: at(9) },
    { lngLat: [121.503, 31.236], at: at(10) },
    { lngLat: [121.506, 31.236], at: at(20) },
  ];
  const gaps = [
    { fromAt: at(1), toAt: at(9), gapSeconds: 480 },
    { fromAt: at(10), toAt: at(20), gapSeconds: 600 },
  ];
  const { collection, segmentCount, pointCount } =
    trackToGeoJSON("t1", points, { gaps });
  assert.equal(segmentCount, 3);
  assert.equal(pointCount, 5);
  const lines = collection.features.filter(
    (f) => f.geometry.type === "LineString");
  assert.equal(lines.length, 2); // 单点段无连线
  assert.deepEqual(lines[0].geometry.coordinates,
    [[121.498, 31.236], [121.499, 31.236]]);
  const pts = collection.features.filter(
    (f) => f.geometry.type === "Point");
  assert.equal(pts.length, 5);
  assert.equal(pts[0].properties.__atlasKind, "track-point");
  assert.equal(pts[0].properties.__atlasTrackId, "t1");
});

test("topologyResultToGeoJSON: 几何/要素/要素集打戳，boolean 不渲染", () => {
  const buffer = topologyResultToGeoJSON("buffer", {
    type: "Polygon",
    coordinates: [[[121.49, 31.24], [121.51, 31.24], [121.51, 31.23]]],
  });
  assert.equal(buffer.features.length, 1);
  assert.equal(buffer.features[0].properties.__atlasKind, "topology");
  assert.equal(buffer.features[0].properties.__atlasOperation, "buffer");

  const route = topologyResultToGeoJSON("route", {
    type: "Feature",
    geometry: { type: "LineString", coordinates: [[121.49, 31.24], [121.5, 31.23]] },
    properties: { name: "世纪大道" },
  });
  assert.equal(route.features[0].properties.__atlasLabel, "世纪大道");
  assert.equal(route.features[0].properties.__atlasColor, "#dc2626");

  const nearest = topologyResultToGeoJSON("nearest", {
    type: "FeatureCollection",
    features: [
      { type: "Feature", id: "a",
        geometry: { type: "Point", coordinates: [121.5, 31.24] },
        properties: { _distanceMeters: 10 } },
      { type: "Feature", id: "b", geometry: null, properties: {} },
    ],
  });
  assert.equal(nearest.features.length, 1);
  assert.equal(nearest.features[0].properties._distanceMeters, 10);

  assert.equal(topologyResultToGeoJSON("contains", true).features.length, 0);
  assert.equal(topologyResultToGeoJSON("buffer", null).features.length, 0);
});

test("geofencesToGeoJSON: 停用灰显、来源戳完整", () => {
  const fc = geofencesToGeoJSON([
    { id: "g1", name: "核心区", enabled: true,
      geometry: { type: "Polygon", coordinates: [] } },
    { id: "g2", name: "停用区", enabled: false,
      geometry: { type: "Polygon", coordinates: [] } },
    { id: "g3", name: "无几何", geometry: null },
  ]);
  assert.equal(fc.features.length, 2);
  assert.equal(fc.features[0].properties.__atlasGeofenceId, "g1");
  assert.notEqual(fc.features[0].properties.__atlasColor,
    fc.features[1].properties.__atlasColor);
});

test("resourcesToGeoJSON: 类别色/图标打戳、坏位置明示跳过", () => {
  const categories = new Map([
    ["hotel", { id: "hotel", name: "酒店", icon: "🏨", fields: [] }],
    ["scenic", { id: "scenic", name: "景点", fields: [] }],
  ]);
  const { collection, skippedIds } = resourcesToGeoJSON([
    { id: "r1", categoryId: "hotel", name: "演示酒店",
      position: [121.5012, 31.2344], properties: { star: 5 } },
    { id: "r2", categoryId: "scenic", name: "东方明珠",
      position: { type: "Point", coordinates: [121.4998, 31.2397] },
      properties: {} },
    { id: "r3", categoryId: "hotel", name: "坏位置",
      position: { type: "Point", coordinates: ["x", "y"] }, properties: {} },
  ], categories);
  assert.equal(collection.features.length, 2);
  assert.deepEqual(skippedIds, ["r3"]);
  assert.equal(collection.features[0].properties.__atlasKind, "resource");
  assert.equal(collection.features[0].properties.__atlasResourceId, "r1");
  assert.equal(collection.features[0].properties.__atlasIcon, "🏨");
  assert.equal(collection.features[0].properties.star, 5);
  assert.equal(collection.features[1].properties.__atlasIcon, "景");
  assert.notEqual(collection.features[0].properties.__atlasColor,
    collection.features[1].properties.__atlasColor);
});

test("categoryColor/IconText: 已知固定色、未知稳定哈希、长 icon 取首字", () => {
  assert.equal(categoryColor("hotel"), categoryColor("hotel"));
  assert.notEqual(categoryColor("hotel"), categoryColor("scenic"));
  assert.equal(categoryColor("custom-x"), categoryColor("custom-x"));
  assert.equal(categoryIconText({ name: "酒店", icon: "hotel-icon" }, "hotel"), "酒");
  assert.equal(categoryIconText({ name: "停车场", icon: "P" }, "parking"), "P");
  assert.equal(categoryIconText(undefined, "cafe"), "C");
});

test("filterResourcesLocal: 类别/关键词/属性筛选", () => {
  const resources = [
    { id: "r1", categoryId: "hotel", name: "柏悦酒店",
      position: [121.5, 31.23], properties: { star: 5 } },
    { id: "r2", categoryId: "hotel", name: "快捷酒店",
      position: [121.5, 31.23], properties: { star: 3 } },
    { id: "r3", categoryId: "scenic", name: "东方明珠",
      position: [121.5, 31.24], properties: { level: "5A" } },
  ];
  assert.deepEqual(
    filterResourcesLocal(resources, { categoryId: "hotel" }).map((r) => r.id),
    ["r1", "r2"]);
  assert.deepEqual(
    filterResourcesLocal(resources, { q: "柏悦" }).map((r) => r.id), ["r1"]);
  assert.deepEqual(
    filterResourcesLocal(resources, { props: { star: 5 } }).map((r) => r.id),
    ["r1"]);
  assert.equal(filterResourcesLocal(resources).length, 3);
});

test("overlayLayerIds: 源/图层 id 约定稳定", () => {
  assert.deepEqual(overlayLayerIds(TOPOLOGY_SOURCE_ID), {
    fill: "atlas-p2-topology-fill",
    line: "atlas-p2-topology-line",
    circle: "atlas-p2-topology-circle",
  });
  assert.equal(overlayLayerIds(RESOURCE_SOURCE_ID).circle,
    "atlas-p2-resource-circle");
});
