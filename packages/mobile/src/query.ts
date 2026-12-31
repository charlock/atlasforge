/**
 * 离线包内要素查询（纯逻辑）：本地 GeoJSON/快照数据集建网格索引，
 * 支持 bbox、点半径、文本、按 id 查询。口径：
 * - 交互预览级判定（复用 core 几何工具），业务拓扑结论以后端 PostGIS 为准，
 *   离线查询结果不得冒充拓扑判定（设计第 6/10 章）；
 * - 结果结构与 core SelectedFeature 一致（web/移动同名同义）；
 * - 截断明示（truncated + total），不假装全量。
 */
import {
  bboxIntersects, collectPoints, coordinatesBBox, haversineMeters,
  pointInBBox, pointInRing,
  type AtlasFeature, type AtlasFeatureCollection, type BBox, type LngLat,
  type SelectedFeature,
} from "@atlasforge/core";

export interface OfflineDataset {
  layerId: string;
  snapshotId?: string;
  snapshotVersion?: number | string;
  features: readonly AtlasFeature[];
}

export interface QueryResult {
  features: SelectedFeature[];
  total: number;
  truncated: boolean;
}

interface IndexedFeature {
  dataset: OfflineDataset;
  feature: AtlasFeature;
  featureId: string;
  bbox: BBox | null;
  /** 代表点：点几何本身，或几何全部坐标的 bbox 中心（仅作距离排序/半径初筛）。 */
  anchor: LngLat | null;
  searchText: string;
}

const MAX_CELLS_PER_FEATURE = 64;

function featureIdOf(dataset: OfflineDataset, feature: AtlasFeature, index: number): string {
  if (feature.id !== undefined && feature.id !== null) return String(feature.id);
  const props = feature.properties ?? {};
  if (typeof props.id === "string" || typeof props.id === "number") return String(props.id);
  return `${dataset.layerId}#${index}`;
}

function anchorOf(feature: AtlasFeature, bbox: BBox | null): LngLat | null {
  const geom = feature.geometry;
  if (geom?.type === "Point" && Array.isArray(geom.coordinates)) {
    const [lng, lat] = geom.coordinates as number[];
    if (typeof lng === "number" && typeof lat === "number") return [lng, lat];
  }
  if (bbox) return [(bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2];
  return null;
}

function toSelected(item: IndexedFeature, distanceMeters?: number): SelectedFeature {
  const props = item.feature.properties ?? {};
  return {
    id: item.featureId,
    type: typeof props.__atlasType === "string" ? props.__atlasType
      : item.feature.geometry?.type ?? "feature",
    label: typeof props.name === "string" ? props.name
      : typeof props.label === "string" ? props.label
      : typeof props.__atlasLabel === "string" && props.__atlasLabel
        ? props.__atlasLabel : undefined,
    layerId: item.dataset.layerId,
    ...(item.dataset.snapshotVersion !== undefined
      ? { snapshotVersion: item.dataset.snapshotVersion } : {}),
    ...(item.dataset.snapshotId ? { snapshotId: item.dataset.snapshotId } : {}),
    geometryType: item.feature.geometry?.type,
    ...(item.anchor ? { lngLat: item.anchor } : {}),
    properties: distanceMeters !== undefined
      ? { ...props, _distanceMeters: Math.round(distanceMeters * 10) / 10 }
      : { ...props },
  };
}

/**
 * 网格索引：cellDegrees 缺省按数据范围与要素数自适应（目标每格约 64 要素）。
 * 跨多格的大几何进 overflow 表每次全扫（数量有界时可接受，明示于 stats）。
 */
export class OfflineFeatureIndex {
  private readonly items: IndexedFeature[] = [];
  private readonly grid = new Map<string, number[]>();
  private readonly overflow: number[] = [];
  private readonly byId = new Map<string, IndexedFeature>();
  readonly cellDegrees: number;
  readonly featureCount: number;
  readonly skippedNoGeometry: number;

  constructor(datasets: readonly OfflineDataset[], options: { cellDegrees?: number } = {}) {
    let skipped = 0;
    for (const dataset of datasets) {
      dataset.features.forEach((feature, index) => {
        if (!feature.geometry) {
          skipped += 1;
          return;
        }
        const bbox = coordinatesBBox(feature.geometry.coordinates);
        const props = feature.properties ?? {};
        const item: IndexedFeature = {
          dataset, feature,
          featureId: featureIdOf(dataset, feature, index),
          bbox,
          anchor: anchorOf(feature, bbox),
          searchText: [props.name, props.label, props.__atlasLabel]
            .filter((v): v is string => typeof v === "string")
            .join(" ").toLowerCase(),
        };
        this.items.push(item);
        this.byId.set(`${dataset.layerId}\u0000${item.featureId}`, item);
      });
    }
    this.skippedNoGeometry = skipped;
    this.featureCount = this.items.length;

    if (options.cellDegrees && options.cellDegrees > 0) {
      this.cellDegrees = options.cellDegrees;
    } else {
      let extent = 0.01;
      for (const item of this.items) {
        if (item.bbox) {
          extent = Math.max(extent, item.bbox[2] - item.bbox[0], item.bbox[3] - item.bbox[1]);
        }
      }
      const targetCells = Math.max(1, Math.ceil(this.items.length / 64));
      this.cellDegrees = Math.max(1e-5, extent / Math.ceil(Math.sqrt(targetCells)));
    }

    this.items.forEach((item, idx) => {
      if (!item.bbox) {
        this.overflow.push(idx);
        return;
      }
      const [w, s, e, n] = item.bbox;
      const x0 = Math.floor(w / this.cellDegrees);
      const x1 = Math.floor(e / this.cellDegrees);
      const y0 = Math.floor(s / this.cellDegrees);
      const y1 = Math.floor(n / this.cellDegrees);
      if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_FEATURE) {
        this.overflow.push(idx);
        return;
      }
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const key = `${x},${y}`;
          const cell = this.grid.get(key);
          if (cell) cell.push(idx);
          else this.grid.set(key, [idx]);
        }
      }
    });
  }

  get stats(): { features: number; cells: number; overflow: number; cellDegrees: number } {
    return {
      features: this.featureCount,
      cells: this.grid.size,
      overflow: this.overflow.length,
      cellDegrees: this.cellDegrees,
    };
  }

  private candidatesForBBox(bbox: BBox): IndexedFeature[] {
    const [w, s, e, n] = bbox;
    // 跨反经线或范围过大时退回全扫（正确性优先，明示于调用方耗时）
    if (w > e) return this.items;
    const x0 = Math.floor(w / this.cellDegrees);
    const x1 = Math.floor(e / this.cellDegrees);
    const y0 = Math.floor(s / this.cellDegrees);
    const y1 = Math.floor(n / this.cellDegrees);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > this.grid.size + 1024) return this.items;
    const seen = new Set<number>(this.overflow);
    const out: IndexedFeature[] = this.overflow.map((i) => this.items[i]);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const cell = this.grid.get(`${x},${y}`);
        if (!cell) continue;
        for (const idx of cell) {
          if (seen.has(idx)) continue;
          seen.add(idx);
          out.push(this.items[idx]);
        }
      }
    }
    return out;
  }

  /** bbox 查询：几何 bbox 与查询框相交即命中（预览级语义，压边命中）。 */
  queryBBox(
    bbox: BBox,
    options: { layerIds?: readonly string[]; limit?: number; offset?: number } = {},
  ): QueryResult {
    const limit = options.limit ?? 500;
    const offset = options.offset ?? 0;
    const layerFilter = options.layerIds ? new Set(options.layerIds) : null;
    const matched: IndexedFeature[] = [];
    for (const item of this.candidatesForBBox(bbox)) {
      if (layerFilter && !layerFilter.has(item.dataset.layerId)) continue;
      if (!item.bbox) continue;
      if (bboxIntersects(item.bbox, bbox)) matched.push(item);
    }
    return {
      features: matched.slice(offset, offset + limit).map((i) => toSelected(i)),
      total: matched.length,
      truncated: offset + limit < matched.length,
    };
  }

  /**
   * 点半径查询：点几何按大圆距离；面几何点在面内距离 0；
   * 线/其他几何按锚点距离初筛（预览级，明示于 properties._distanceMeters）。
   * 结果按距离升序。
   */
  queryPoint(
    lngLat: LngLat,
    options: { radiusMeters?: number; layerIds?: readonly string[]; limit?: number } = {},
  ): QueryResult {
    const radius = options.radiusMeters ?? 500;
    const limit = options.limit ?? 100;
    const layerFilter = options.layerIds ? new Set(options.layerIds) : null;
    const latPad = radius / 111_320;
    const lngPad = radius / (111_320 * Math.max(0.01, Math.cos((lngLat[1] * Math.PI) / 180)));
    const searchBox: BBox = [
      lngLat[0] - lngPad, lngLat[1] - latPad, lngLat[0] + lngPad, lngLat[1] + latPad,
    ];
    const hits: Array<{ item: IndexedFeature; distance: number }> = [];
    for (const item of this.candidatesForBBox(searchBox)) {
      if (layerFilter && !layerFilter.has(item.dataset.layerId)) continue;
      const geom = item.feature.geometry;
      let distance: number | null = null;
      if (geom?.type === "Polygon" && Array.isArray(geom.coordinates)) {
        const rings = geom.coordinates as LngLat[][];
        if (rings.length > 0 && pointInRing(lngLat, rings[0]) &&
            !rings.slice(1).some((hole) => pointInRing(lngLat, hole))) {
          distance = 0;
        }
      }
      if (distance === null && item.anchor) {
        // 点几何精确距离；线/面以最近顶点距离近似（预览级）
        if (geom?.type === "Point") {
          distance = haversineMeters(lngLat, item.anchor);
        } else if (geom) {
          let best = Infinity;
          for (const pt of collectPoints(geom.coordinates)) {
            best = Math.min(best, haversineMeters(lngLat, pt));
          }
          distance = Number.isFinite(best) ? best : null;
        }
      }
      if (distance !== null && distance <= radius) hits.push({ item, distance });
    }
    hits.sort((a, b) => a.distance - b.distance);
    return {
      features: hits.slice(0, limit).map((h) => toSelected(h.item, h.distance)),
      total: hits.length,
      truncated: limit < hits.length,
    };
  }

  /** 文本查询：name/label 子串（不分大小写）；空查询返回空，不冒充全量。 */
  queryText(
    text: string,
    options: { layerIds?: readonly string[]; limit?: number } = {},
  ): QueryResult {
    const q = text.trim().toLowerCase();
    if (!q) return { features: [], total: 0, truncated: false };
    const limit = options.limit ?? 100;
    const layerFilter = options.layerIds ? new Set(options.layerIds) : null;
    const matched = this.items.filter((item) =>
      (!layerFilter || layerFilter.has(item.dataset.layerId)) &&
      item.searchText.includes(q));
    return {
      features: matched.slice(0, limit).map((i) => toSelected(i)),
      total: matched.length,
      truncated: limit < matched.length,
    };
  }

  getById(layerId: string, featureId: string): SelectedFeature | null {
    const item = this.byId.get(`${layerId}\u0000${featureId}`);
    return item ? toSelected(item) : null;
  }

  /** 视口框选便捷入口：与 core boxselect 事件载荷同形（features 已截断明示）。 */
  boxSelect(
    bbox: BBox,
    options: { layerIds?: readonly string[]; limit?: number } = {},
  ): { bbox: BBox; features: SelectedFeature[]; total: number; truncated: boolean } {
    const r = this.queryBBox(bbox, options);
    return { bbox, features: r.features, total: r.total, truncated: r.truncated };
  }
}

/** 快照导出 JSON（SnapshotDetail.content 或裸 FeatureCollection）-> 数据集。 */
export function datasetFromSnapshotExport(
  layerId: string,
  exported: unknown,
  meta: { snapshotId?: string; snapshotVersion?: number | string } = {},
): OfflineDataset {
  const rec = (exported ?? {}) as Record<string, unknown>;
  const content = (rec.content ?? rec) as Record<string, unknown>;
  const features = Array.isArray(content.features)
    ? (content.features as AtlasFeature[]) : [];
  const snapshotMeta = (rec.meta ?? {}) as Record<string, unknown>;
  return {
    layerId,
    snapshotId: meta.snapshotId ??
      (typeof snapshotMeta.id === "string" ? snapshotMeta.id : undefined),
    snapshotVersion: meta.snapshotVersion ??
      (typeof snapshotMeta.version === "number" || typeof snapshotMeta.version === "string"
        ? snapshotMeta.version : undefined),
    features,
  };
}

export function datasetFromFeatureCollection(
  layerId: string,
  collection: AtlasFeatureCollection,
): OfflineDataset {
  return { layerId, features: collection.features };
}

export { pointInBBox };
