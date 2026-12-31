import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateToGeoJSON, featuresToGeoJSON, layerRenderLayerIds,
  layerSourceId, normalizeLayerStyle,
} from "../dist/layer.js";

test("normalizeLayerStyle: 缺省与非法值回退，fillColor 跟随 color", () => {
  const d = normalizeLayerStyle(undefined);
  assert.equal(d.color, "#2563eb");
  assert.equal(d.fillColor, "#2563eb");
  const s = normalizeLayerStyle({ color: "#dc2626", width: "wide", radius: 9 });
  assert.equal(s.fillColor, "#dc2626");
  assert.equal(s.width, 3);
  assert.equal(s.radius, 9);
});

test("featuresToGeoJSON: 来源标记打戳、无 geometry 明示跳过", () => {
  const { collection, skippedNoGeometry } = featuresToGeoJSON([
    { type: "Feature", id: "f1",
      geometry: { type: "Point", coordinates: [121.5, 31.24] },
      properties: { name: "正门", _version: 2 } },
    { type: "Feature", id: "f2", geometry: null, properties: {} },
  ], { layerId: "L1", snapshotId: "S1", snapshotVersion: 3 });
  assert.equal(skippedNoGeometry, 1);
  assert.equal(collection.features.length, 1);
  const props = collection.features[0].properties;
  assert.equal(props.__atlasLayerId, "L1");
  assert.equal(props.__atlasFeatureId, "f1");
  assert.equal(props.__atlasSnapshotVersion, 3);
  assert.equal(props.__atlasLabel, "正门");
  assert.equal(props._version, 2);
});

test("aggregateToGeoJSON: 数组/对象 center 都认，坏 center 跳过计数", () => {
  const { collection, skipped } = aggregateToGeoJSON({
    method: "grid", totalFeatures: 12,
    clusters: [
      { id: 1, count: 5, center: [121.5, 31.24], bbox: [121.49, 31.23, 121.51, 31.25] },
      { id: 2, count: 7, center: { lng: 121.51, lat: 31.25 } },
      { id: 3, count: 1, center: "nowhere" },
    ],
  }, "L1");
  assert.equal(skipped, 1);
  assert.equal(collection.features.length, 2);
  assert.deepEqual(collection.features[0].geometry.coordinates, [121.5, 31.24]);
  assert.deepEqual(collection.features[1].geometry.coordinates, [121.51, 31.25]);
  assert.equal(collection.features[0].properties.count, 5);
  assert.equal(collection.features[0].properties.__atlasAggregate, true);
});

test("源/图层 id 约定稳定且转义特殊字符", () => {
  assert.equal(layerSourceId("park/poi 1"), "atlas-layer-park_poi_1");
  const ids = layerRenderLayerIds("L1");
  assert.deepEqual(Object.values(ids), [
    "atlas-layer-L1-fill", "atlas-layer-L1-line",
    "atlas-layer-L1-circle", "atlas-layer-L1-cluster",
  ]);
});
