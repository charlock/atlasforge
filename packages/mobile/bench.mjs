/**
 * 桌面等价基准（Node）：千级标注数据源构建、离线索引构建与查询耗时、
 * 样例 PMTiles 结构校验耗时。只证明纯逻辑在桌面量级，不证明真机帧率
 * （D3 真机三项未验证，见 docs/MOBILE-D3.md）。运行：npm run bench
 */
import { readFileSync } from "node:fs";
import {
  OfflineFeatureIndex,
  buildAnnotationSource,
  generateProbeAnnotations,
  validatePmtilesStructure,
} from "./dist/index.js";

const bounds = [121.4648438, 31.203405, 121.5307617, 31.25977];
const viewBox = [121.49, 31.225, 121.52, 31.255];

function timeMs(fn, rounds = 5) {
  const samples = [];
  for (let i = 0; i < rounds; i++) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return {
    medianMs: Math.round(samples[Math.floor(samples.length / 2)] * 100) / 100,
    minMs: Math.round(samples[0] * 100) / 100,
  };
}

const results = { note: "桌面 Node 基准，非真机帧率", node: process.version, cases: [] };
for (const count of [1000, 5000, 10000]) {
  const points = generateProbeAnnotations(count, bounds, 42);
  const features = points.map((p) => ({
    type: "Feature", id: p.id,
    geometry: { type: "Point", coordinates: p.lngLat },
    properties: { name: p.label },
  }));
  const build = timeMs(() => buildAnnotationSource(points));
  const source = buildAnnotationSource(points);
  const geojsonBytes = Buffer.byteLength(JSON.stringify(source.data));
  const indexBuild = timeMs(() => new OfflineFeatureIndex([
    { layerId: "probe", features },
  ]), 3);
  const index = new OfflineFeatureIndex([{ layerId: "probe", features }]);
  const bbox = timeMs(() => index.queryBBox(viewBox, { limit: 500 }), 20);
  const point = timeMs(
    () => index.queryPoint([121.505, 31.2397], { radiusMeters: 500 }), 20);
  const hit = index.queryBBox(viewBox, { limit: 500 });
  results.cases.push({
    annotations: count,
    geojsonBytes,
    buildAnnotationSource: build,
    indexBuild,
    indexStats: index.stats,
    bboxQuery: { ...bbox, total: hit.total, returned: hit.features.length },
    pointQuery500m: point,
  });
}

const pmtiles = readFileSync(
  new URL("../../deploy/data/pmtiles/lujiazui-sample.pmtiles", import.meta.url));
results.pmtilesSample = {
  bytes: pmtiles.length,
  validateStructure: timeMs(() => validatePmtilesStructure(pmtiles), 20),
  ok: validatePmtilesStructure(pmtiles).ok,
};
console.log(JSON.stringify(results, null, 2));
