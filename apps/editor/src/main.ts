/**
 * AtlasForge 编辑器入口（第 1 期，独立应用 /editor/）。
 * 图层/要素/快照/聚合/资产全部走真实 API（AtlasClient）；
 * 本地编辑态（绘制/拖顶点/属性/撤销栈）保存时落库并回读校验，
 * 不造假数据。glTF 摆放只存引用+朝向/缩放，真三维渲染第 3 期。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import * as maplibregl from "maplibre-gl";
import { AtlasMap, ATLAS_MAP_CSS } from "@atlasforge/web";
import {
  AtlasApiError, AtlasClient, layerSchemaFields,
  type AssetRecord, type AtlasFeature, type GeoJSONGeometry,
  type Layer, type LayerGeometryType, type LngLat, type SnapshotMeta,
} from "@atlasforge/core";

declare const __ATLAS_WORKER_FILE__: string;

const KEY_STORAGE = "atlasforge.editor.accessKey";
const styleEl = document.createElement("style");
styleEl.textContent = ATLAS_MAP_CSS;
document.head.appendChild(styleEl);

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const banner = $("banner");
const statusEl = $("status");

function showBanner(message: string): void {
  banner.textContent = message;
  banner.classList.add("show");
}
function setStatus(message: string, isError = false): void {
  statusEl.textContent = message;
  statusEl.classList.toggle("error", isError);
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}
function describeError(error: unknown): string {
  if (error instanceof AtlasApiError) {
    const hint = error.status === 401
      ? "（无 key 或 key 无效）"
      : error.status === 403
        ? "（scope 不足：写操作需 layer:write / asset:write 等）"
        : error.status === 409
          ? "（版本冲突：请重新加载后再改）"
          : error.status === 501
            ? "（后端该能力未实现）" : "";
    return `API ${error.status} ${error.code}：${error.message}${hint}`;
  }
  return error instanceof Error ? error.message : String(error);
}

// ---------- 状态 ----------
interface EditorFeature {
  localId: string;
  serverId?: string;
  version?: number;
  geometry: GeoJSONGeometry;
  properties: Record<string, unknown>;
  dirty: "new" | "modified" | "clean";
}
interface DeletedRef { serverId: string; version?: number }

let accessKey = localStorage.getItem(KEY_STORAGE) ??
  new URLSearchParams(window.location.search).get("access_key") ?? "";
let client = new AtlasClient({ baseUrl: "", accessKey: accessKey || undefined });
let atlas: AtlasMap;
let layers: Layer[] = [];
let currentLayer: Layer | null = null;
let features: EditorFeature[] = [];
let deletedRefs: DeletedRef[] = [];
let selectedLocalId: string | null = null;
let snapshots: SnapshotMeta[] = [];
let assets: AssetRecord[] = [];
let selectedAssetId: string | null = null;
let previewSnapshotId: string | null = null;
let aggregateOn = false;

type DrawMode = "select" | "point" | "line" | "polygon" | "place-asset";
let drawMode: DrawMode = "select";
let draftVertices: LngLat[] = [];
let vertexMarkers: maplibregl.Marker[] = [];
let localSeq = 0;

// 撤销/重做：会话内操作栈（快照含 dirty 标记与待删除清单）
interface EditSnapshot {
  features: EditorFeature[];
  deletedRefs: DeletedRef[];
  selectedLocalId: string | null;
}
const undoStack: EditSnapshot[] = [];
const redoStack: EditSnapshot[] = [];

function snapshotState(): EditSnapshot {
  return structuredClone({ features, deletedRefs, selectedLocalId });
}
function pushUndo(): void {
  undoStack.push(snapshotState());
  if (undoStack.length > 50) undoStack.shift();
  redoStack.length = 0;
  refreshUndoButtons();
}
function applySnapshot(snap: EditSnapshot): void {
  features = snap.features;
  deletedRefs = snap.deletedRefs;
  selectedLocalId = snap.selectedLocalId;
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
  refreshUndoButtons();
}
function undo(): void {
  const snap = undoStack.pop();
  if (!snap) return;
  redoStack.push(snapshotState());
  applySnapshot(snap);
  setStatus("已撤销（会话内）");
}
function redo(): void {
  const snap = redoStack.pop();
  if (!snap) return;
  undoStack.push(snapshotState());
  applySnapshot(snap);
  setStatus("已重做（会话内）");
}
function refreshUndoButtons(): void {
  ($("btn-undo") as HTMLButtonElement).disabled = undoStack.length === 0;
  ($("btn-redo") as HTMLButtonElement).disabled = redoStack.length === 0;
}

function selectedFeature(): EditorFeature | null {
  return features.find((f) => f.localId === selectedLocalId) ?? null;
}
function featureName(f: EditorFeature): string {
  const name = f.properties.name;
  return typeof name === "string" && name ? name : `要素 ${f.localId}`;
}
function geometryKind(g: GeoJSONGeometry): "point" | "line" | "polygon" | "other" {
  if (g.type === "Point" || g.type === "MultiPoint") return "point";
  if (g.type === "LineString" || g.type === "MultiLineString") return "line";
  if (g.type === "Polygon" || g.type === "MultiPolygon") return "polygon";
  return "other";
}

// ---------- 地图与编辑渲染 ----------
const EDIT_SOURCE = "editor-features";
const EDIT_LAYERS = ["editor-fill", "editor-line", "editor-circle"];
const DRAFT_SOURCE = "editor-draft";

async function probeBasemap(url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json && typeof json === "object" && "version" in json
      ? json as Record<string, unknown> : null;
  } catch { return null; }
}

function editorGeoJSON(): AtlasFeature[] {
  return features.map((f) => ({
    type: "Feature",
    id: f.localId,
    geometry: f.geometry,
    properties: {
      ...f.properties,
      __localId: f.localId,
      __selected: f.localId === selectedLocalId,
      __hasAsset: Boolean(f.properties.assetId),
    },
  }));
}

function ensureEditLayers(): void {
  const map = atlas.map;
  if (map.getSource(EDIT_SOURCE)) return;
  const color = currentLayer?.style?.color ?? "#2563eb";
  map.addSource(EDIT_SOURCE, {
    type: "geojson",
    data: { type: "FeatureCollection", features: editorGeoJSON() } as never,
    promoteId: "__localId",
  });
  map.addLayer({
    id: "editor-fill", type: "fill", source: EDIT_SOURCE,
    filter: ["in", ["geometry-type"], ["literal", ["Polygon", "MultiPolygon"]]],
    paint: {
      "fill-color": color,
      "fill-opacity": ["case", ["get", "__selected"], 0.5, 0.25],
    },
  } as never);
  map.addLayer({
    id: "editor-line", type: "line", source: EDIT_SOURCE,
    layout: { "line-cap": "round", "line-join": "round" },
    filter: ["in", ["geometry-type"],
      ["literal", ["LineString", "MultiLineString", "Polygon", "MultiPolygon"]]],
    paint: {
      "line-color": ["case", ["get", "__selected"], "#dc2626", color],
      "line-width": ["case", ["get", "__selected"], 5, 3],
    },
  } as never);
  map.addLayer({
    id: "editor-circle", type: "circle", source: EDIT_SOURCE,
    filter: ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]],
    paint: {
      "circle-color": ["case",
        ["get", "__selected"], "#dc2626",
        ["get", "__hasAsset"], "#7c3aed", color],
      "circle-radius": ["case", ["get", "__selected"], 9, 7],
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": 2,
    },
  } as never);
  map.addSource(DRAFT_SOURCE, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] } as never,
  });
  map.addLayer({
    id: "editor-draft-line", type: "line", source: DRAFT_SOURCE,
    paint: { "line-color": "#d97706", "line-width": 2.5, "line-dasharray": [2, 1.5] },
  } as never);
  map.addLayer({
    id: "editor-draft-fill", type: "fill", source: DRAFT_SOURCE,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: { "fill-color": "#d97706", "fill-opacity": 0.18 },
  } as never);
  map.addLayer({
    id: "editor-draft-points", type: "circle", source: DRAFT_SOURCE,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-color": "#d97706", "circle-radius": 5,
      "circle-stroke-color": "#ffffff", "circle-stroke-width": 1.5,
    },
  } as never);
}

function renderFeatures(): void {
  if (!atlas) return;
  const map = atlas.map;
  if (!map.getSource(EDIT_SOURCE)) return;
  (map.getSource(EDIT_SOURCE) as maplibregl.GeoJSONSource).setData({
    type: "FeatureCollection", features: editorGeoJSON(),
  } as never);
  renderVertexMarkers();
}

function renderDraft(): void {
  const map = atlas.map;
  const source = map.getSource(DRAFT_SOURCE) as maplibregl.GeoJSONSource | undefined;
  if (!source) return;
  const feats: AtlasFeature[] = draftVertices.map((v) => ({
    type: "Feature", geometry: { type: "Point", coordinates: [v[0], v[1]] },
    properties: {},
  }));
  if (draftVertices.length >= 2) {
    feats.push({
      type: "Feature",
      geometry: drawMode === "polygon" && draftVertices.length >= 3
        ? { type: "Polygon",
            coordinates: [[...draftVertices, draftVertices[0]].map((v) => [v[0], v[1]])] }
        : { type: "LineString", coordinates: draftVertices.map((v) => [v[0], v[1]]) },
      properties: {},
    });
  }
  source.setData({ type: "FeatureCollection", features: feats } as never);
}

/** 选中要素的顶点拖动手柄（点要素即本体拖动）。 */
function renderVertexMarkers(): void {
  for (const marker of vertexMarkers) marker.remove();
  vertexMarkers = [];
  const feature = selectedFeature();
  if (!feature || drawMode !== "select") return;
  const coords = editableVertices(feature.geometry);
  coords.forEach((coord, index) => {
    const el = document.createElement("div");
    el.className = "vertex-marker";
    el.dataset.testid = `vertex-marker-${index}`;
    const marker = new maplibregl.Marker({ element: el, draggable: true })
      .setLngLat(coord as [number, number])
      .addTo(atlas.map);
    marker.on("dragstart", () => pushUndo());
    marker.on("drag", () => {
      const ll = marker.getLngLat();
      setVertex(feature, index, [ll.lng, ll.lat]);
      renderFeaturesDataOnly();
    });
    marker.on("dragend", () => {
      const ll = marker.getLngLat();
      setVertex(feature, index, [ll.lng, ll.lat]);
      if (feature.dirty === "clean") feature.dirty = "modified";
      renderFeatures();
      renderFeatureList();
      setStatus(`顶点已移动：${featureName(feature)}（未保存）`);
    });
    vertexMarkers.push(marker);
  });
}

function renderFeaturesDataOnly(): void {
  const map = atlas.map;
  (map.getSource(EDIT_SOURCE) as maplibregl.GeoJSONSource | undefined)?.setData({
    type: "FeatureCollection", features: editorGeoJSON(),
  } as never);
}

function editableVertices(geometry: GeoJSONGeometry): LngLat[] {
  const c = geometry.coordinates as never;
  if (geometry.type === "Point") return [c as LngLat];
  if (geometry.type === "LineString") return [...(c as LngLat[])];
  if (geometry.type === "Polygon") {
    const ring = (c as LngLat[][])[0] ?? [];
    const pts = [...ring];
    if (pts.length > 1) {
      const first = pts[0], last = pts[pts.length - 1];
      if (first[0] === last[0] && first[1] === last[1]) pts.pop();
    }
    return pts;
  }
  return [];
}

function setVertex(feature: EditorFeature, index: number, coord: LngLat): void {
  const g = feature.geometry;
  if (g.type === "Point") {
    g.coordinates = [coord[0], coord[1]];
  } else if (g.type === "LineString") {
    (g.coordinates as number[][])[index] = [coord[0], coord[1]];
  } else if (g.type === "Polygon") {
    const ring = (g.coordinates as number[][][])[0];
    ring[index] = [coord[0], coord[1]];
    // 保持闭合：首尾同步
    if (index === 0 && ring.length > 1) ring[ring.length - 1] = [coord[0], coord[1]];
  }
}

// ---------- 列表与表单渲染 ----------
function renderLayerList(): void {
  const ul = $("layer-list");
  if (layers.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无图层（填 key 后刷新，或新建/用模板）</span></li>`;
    return;
  }
  ul.innerHTML = layers.map((layer) => `
    <li data-layer-id="${escapeHtml(layer.id)}" data-testid="layer-item"
        class="${currentLayer?.id === layer.id ? "selected" : ""}">
      <span>${escapeHtml(layer.name)}
        <span class="meta">${escapeHtml(String(layer.geometryType))} · ${layer.featureCount ?? "?"} 要素 · v${layer.version}</span>
      </span>
      <button type="button" class="danger" data-delete-layer="${escapeHtml(layer.id)}" data-testid="delete-layer-btn">删</button>
    </li>`).join("");
  ul.querySelectorAll<HTMLElement>("[data-layer-id]").forEach((li) => {
    li.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).closest("[data-delete-layer]")) return;
      const layer = layers.find((l) => l.id === li.dataset.layerId);
      if (layer) void selectLayer(layer);
    });
  });
  ul.querySelectorAll<HTMLElement>("[data-delete-layer]").forEach((btn) => {
    btn.addEventListener("click", () => void deleteLayer(btn.dataset.deleteLayer!));
  });
}

function renderFeatureList(): void {
  const ul = $("feature-list");
  if (!currentLayer) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">先选择图层</span></li>`;
    return;
  }
  if (features.length === 0 && deletedRefs.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无要素，用绘制工具添加</span></li>`;
    return;
  }
  ul.innerHTML = features.map((f) => `
    <li data-feature-id="${escapeHtml(f.localId)}" data-testid="feature-item"
        class="${f.localId === selectedLocalId ? "selected" : ""}">
      <span>${escapeHtml(featureName(f))}
        <span class="meta">${geometryKind(f.geometry)}${f.serverId ? ` · #${escapeHtml(f.serverId)} v${f.version ?? "?"}` : ""}</span>
      </span>
      ${f.dirty !== "clean" ? `<span class="badge dirty">${f.dirty === "new" ? "未保存" : "已修改"}</span>` : ""}
    </li>`).join("") +
    (deletedRefs.length
      ? `<li style="cursor:default"><span class="meta">待删除 ${deletedRefs.length} 个（保存后生效）</span></li>`
      : "");
  ul.querySelectorAll<HTMLElement>("[data-feature-id]").forEach((li) => {
    li.addEventListener("click", () => selectFeature(li.dataset.featureId!));
  });
}

function schemaFields(): { name: string; type?: string; label?: string; required?: boolean }[] {
  const fields = layerSchemaFields(currentLayer?.schema);
  const base = fields.length ? fields : [
    { name: "name", type: "string", label: "名称", required: true },
    { name: "description", type: "string", label: "描述" },
  ];
  const feature = selectedFeature();
  const known = new Set(base.map((f) => f.name));
  const extras = feature
    ? Object.keys(feature.properties)
        .filter((k) => !known.has(k) && k !== "_version" && !k.startsWith("__"))
        .map((name) => ({ name, type: typeof feature.properties[name] === "number" ? "number" : "string" }))
    : [];
  return [...base, ...extras];
}

function renderPropertyForm(): void {
  const container = $("property-form");
  const feature = selectedFeature();
  if (!feature) {
    container.innerHTML = `<p class="note">未选中要素。点选地图要素或列表项后在此编辑属性。</p>`;
    return;
  }
  container.innerHTML = schemaFields().map((field) => {
    const value = feature.properties[field.name];
    const testId = field.name === "name" ? "feature-name-input" : `prop-${field.name}`;
    const inputType = field.type === "number" || field.type === "integer" ? "number" : "text";
    return `<label class="fld">${escapeHtml(field.label ?? field.name)}${field.required ? " *" : ""}
      <input type="${inputType}" data-prop="${escapeHtml(field.name)}" data-testid="${testId}"
             value="${escapeHtml(value === undefined || value === null ? "" : String(value))}">
    </label>`;
  }).join("");
}

function renderSnapshotList(): void {
  const ul = $("snapshot-list");
  if (!currentLayer) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">先选择图层</span></li>`;
    return;
  }
  if (snapshots.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无快照，保存要素后发布</span></li>`;
    return;
  }
  ul.innerHTML = snapshots.map((snap) => `
    <li data-snapshot-id="${escapeHtml(snap.id)}" data-testid="snapshot-item" style="cursor:default">
      <span>v${snap.version} <span class="meta">${snap.featureCount ?? "?"} 要素${snap.note ? ` · ${escapeHtml(snap.note)}` : ""}${snap.createdAt ? ` · ${escapeHtml(snap.createdAt)}` : ""}</span></span>
      <span>
        <button type="button" data-preview-snapshot="${escapeHtml(snap.id)}" data-testid="preview-snapshot-btn">${previewSnapshotId === snap.id ? "关闭预览" : "预览"}</button>
        <button type="button" data-rollback-version="${snap.version}" data-testid="rollback-btn">回滚</button>
      </span>
    </li>`).join("");
  ul.querySelectorAll<HTMLElement>("[data-preview-snapshot]").forEach((btn) => {
    btn.addEventListener("click", () => void togglePreview(btn.dataset.previewSnapshot!));
  });
  ul.querySelectorAll<HTMLElement>("[data-rollback-version]").forEach((btn) => {
    btn.addEventListener("click", () => void rollback(Number(btn.dataset.rollbackVersion)));
  });
}

function renderAssetList(): void {
  const ul = $("asset-list");
  if (assets.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无资产（填 key 后刷新，或上传登记）</span></li>`;
    return;
  }
  const groups = new Map<string, AssetRecord[]>();
  for (const asset of assets) {
    const group = asset.metadata?.group ?? "未分组";
    groups.set(group, [...(groups.get(group) ?? []), asset]);
  }
  ul.innerHTML = [...groups.entries()].map(([group, items]) => `
    <li style="cursor:default;background:#f9fafb"><strong>${escapeHtml(group)}</strong></li>` +
    items.map((asset) => `
    <li data-asset-id="${escapeHtml(asset.id)}" data-testid="asset-item"
        class="${asset.id === selectedAssetId ? "selected" : ""}">
      <span>${escapeHtml(asset.name ?? asset.objectKey ?? asset.id)}
        <span class="meta">${escapeHtml(String(asset.assetType ?? asset.type ?? ""))}</span>
      </span>
    </li>`).join("")).join("");
  ul.querySelectorAll<HTMLElement>("[data-asset-id]").forEach((li) => {
    li.addEventListener("click", () => {
      selectedAssetId = li.dataset.assetId!;
      renderAssetList();
    });
  });
}

function selectFeature(localId: string | null): void {
  selectedLocalId = localId;
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
}

// ---------- 图层与要素数据往返 ----------
async function refreshLayers(selectFirst = false): Promise<void> {
  try {
    layers = await client.listLayers();
    renderLayerList();
    setStatus(`图层列表已刷新：${layers.length} 个`);
    if (selectFirst && layers.length && !currentLayer) {
      await selectLayer(layers[0]);
    } else if (currentLayer) {
      const fresh = layers.find((l) => l.id === currentLayer!.id);
      if (fresh) currentLayer = fresh;
      renderLayerList();
    }
  } catch (error) {
    setStatus(`刷新图层失败：${describeError(error)}`, true);
  }
}

async function selectLayer(layer: Layer): Promise<void> {
  currentLayer = layer;
  $("current-layer-name").textContent = `${layer.name}（${layer.geometryType}）`;
  renderLayerList();
  updateDrawToolAvailability();
  await reloadFeatures();
  await refreshSnapshots();
}

async function reloadFeatures(): Promise<void> {
  if (!currentLayer) return;
  try {
    const loaded: EditorFeature[] = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const page = await client.listFeatures(currentLayer.id, { limit: pageSize, offset });
      for (const f of page.features) {
        if (!f.geometry) continue;
        const { _version, ...props } = f.properties ?? {};
        loaded.push({
          localId: `srv-${String(f.id)}`,
          serverId: f.id !== undefined ? String(f.id) : undefined,
          version: typeof _version === "number" ? _version : undefined,
          geometry: f.geometry,
          properties: props,
          dirty: "clean",
        });
      }
      if (page.features.length < pageSize) break;
      if (page.meta?.total !== undefined && loaded.length >= page.meta.total) break;
    }
    features = loaded;
    deletedRefs = [];
    selectedLocalId = null;
    undoStack.length = 0;
    redoStack.length = 0;
    refreshUndoButtons();
    renderFeatures();
    renderFeatureList();
    renderPropertyForm();
    setStatus(`已加载图层「${currentLayer.name}」要素 ${features.length} 个（服务端回读）`);
  } catch (error) {
    setStatus(`加载要素失败：${describeError(error)}`, true);
  }
}

async function createLayerFromForm(): Promise<void> {
  const name = ($("layer-name") as HTMLInputElement).value.trim();
  if (!name) { setStatus("请填写新图层名称", true); return; }
  const geometryType = ($("layer-geometry") as HTMLSelectElement).value as LayerGeometryType;
  const description = ($("layer-desc") as HTMLInputElement).value.trim();
  const color = ($("layer-color") as HTMLInputElement).value;
  try {
    const layer = await client.createLayer({
      name, geometryType,
      description: description || undefined,
      schema: { fields: [
        { name: "name", type: "string", label: "名称", required: true },
        { name: "description", type: "string", label: "描述" },
      ] },
      style: { color, fillColor: color, fillOpacity: 0.25, width: 3, radius: 7 },
    });
    setStatus(`图层已创建：${layer.name}（${layer.id}）`);
    await refreshLayers();
    await selectLayer(layer);
  } catch (error) {
    setStatus(`新建图层失败：${describeError(error)}`, true);
  }
}

async function deleteLayer(layerId: string): Promise<void> {
  try {
    await client.deleteLayer(layerId);
    if (currentLayer?.id === layerId) {
      currentLayer = null;
      features = [];
      snapshots = [];
      $("current-layer-name").textContent = "未选择";
      renderFeatures(); renderFeatureList(); renderPropertyForm(); renderSnapshotList();
    }
    setStatus("图层已删除");
    await refreshLayers();
  } catch (error) {
    setStatus(`删除图层失败：${describeError(error)}`, true);
  }
}

const TEMPLATES: Record<string, { label: string; layers: {
  suffix: string; geometryType: LayerGeometryType; color: string;
  fields: { name: string; type: string; label: string; required?: boolean }[];
}[] }> = {
  park: { label: "园区", layers: [
    { suffix: "POI", geometryType: "point", color: "#dc2626", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "category", type: "string", label: "类别" },
      { name: "description", type: "string", label: "描述" } ] },
    { suffix: "导览路径", geometryType: "line", color: "#d97706", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "description", type: "string", label: "描述" } ] },
    { suffix: "围栏", geometryType: "polygon", color: "#2563eb", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "description", type: "string", label: "描述" } ] },
  ] },
  scenic: { label: "景区", layers: [
    { suffix: "POI", geometryType: "point", color: "#059669", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "category", type: "string", label: "类别" },
      { name: "description", type: "string", label: "描述" } ] },
    { suffix: "导览路径", geometryType: "line", color: "#7c3aed", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "description", type: "string", label: "描述" } ] },
    { suffix: "围栏", geometryType: "polygon", color: "#0891b2", fields: [
      { name: "name", type: "string", label: "名称", required: true },
      { name: "description", type: "string", label: "描述" } ] },
  ] },
};

async function createFromTemplate(kind: "park" | "scenic"): Promise<void> {
  const template = TEMPLATES[kind];
  const created: Layer[] = [];
  try {
    for (const def of template.layers) {
      const input = {
        name: `${template.label}${def.suffix}`,
        geometryType: def.geometryType,
        description: `${template.label}模板图层骨架`,
        schema: { fields: def.fields },
        style: { color: def.color, fillColor: def.color, fillOpacity: 0.25, width: 3, radius: 7 },
      };
      try {
        created.push(await client.createLayer(input));
      } catch (error) {
        // 同名冲突时加时间后缀重试，不静默失败
        if (error instanceof AtlasApiError && error.status === 409) {
          const stamp = new Date().toTimeString().slice(0, 8).replaceAll(":", "");
          created.push(await client.createLayer({ ...input, name: `${input.name}-${stamp}` }));
        } else throw error;
      }
    }
    setStatus(`${template.label}模板已建 ${created.length} 个图层：${created.map((l) => l.name).join("、")}`);
    await refreshLayers();
    if (created[0]) await selectLayer(created[0]);
  } catch (error) {
    setStatus(`模板建图层失败（已建 ${created.length} 个）：${describeError(error)}`, true);
    await refreshLayers();
  }
}

async function saveFeatures(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const layerId = currentLayer.id;
  const toCreate = features.filter((f) => f.dirty === "new");
  const toUpdate = features.filter((f) => f.dirty === "modified" && f.serverId);
  try {
    if (toCreate.length) {
      await client.createFeatures(layerId, toCreate.map((f) => ({
        type: "Feature", geometry: f.geometry, properties: { ...f.properties },
      })));
    }
    for (const f of toUpdate) {
      await client.updateFeature(layerId, f.serverId!, {
        geometry: f.geometry, properties: { ...f.properties },
        expectedVersion: f.version ?? 0,
      });
    }
    for (const ref of deletedRefs) {
      await client.deleteFeature(layerId, ref.serverId, ref.version);
    }
    setStatus(`保存成功：新建 ${toCreate.length}、修改 ${toUpdate.length}、删除 ${deletedRefs.length}，回读校验中…`);
    await reloadFeatures();
    await refreshLayers();
  } catch (error) {
    setStatus(`保存失败（本地编辑保留，可修正后重试或重新加载）：${describeError(error)}`, true);
  }
}

// ---------- 快照 / 聚合 / 资产 / 导入导出 ----------
async function refreshSnapshots(): Promise<void> {
  if (!currentLayer) { snapshots = []; renderSnapshotList(); return; }
  try {
    snapshots = await client.listSnapshots(currentLayer.id);
  } catch (error) {
    snapshots = [];
    setStatus(`快照清单加载失败：${describeError(error)}`, true);
  }
  renderSnapshotList();
}

async function publish(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const note = ($("publish-note") as HTMLInputElement).value.trim();
  try {
    const snap = await client.publishLayer(currentLayer.id, note || undefined);
    setStatus(`快照已发布：v${snap.version}（${snap.featureCount ?? "?"} 要素，id=${snap.id}）`);
    await refreshSnapshots();
    await refreshLayers();
  } catch (error) {
    setStatus(`发布失败：${describeError(error)}`, true);
  }
}

async function rollback(version: number): Promise<void> {
  if (!currentLayer) return;
  try {
    await client.rollbackLayer(currentLayer.id, version);
    setStatus(`已回滚到快照 v${version}，回读要素中…`);
    await reloadFeatures();
    await refreshLayers();
  } catch (error) {
    setStatus(`回滚失败：${describeError(error)}`, true);
  }
}

async function togglePreview(snapshotId: string): Promise<void> {
  if (previewSnapshotId === snapshotId && currentLayer) {
    atlas.removeLayer(currentLayer.id);
    previewSnapshotId = null;
    renderSnapshotList();
    setStatus("快照预览已关闭");
    return;
  }
  try {
    const result = await atlas.loadSnapshot(snapshotId);
    previewSnapshotId = snapshotId;
    renderSnapshotList();
    setStatus(`预览快照 v${result.snapshotVersion}：${result.featureCount} 要素（只读叠加，不影响编辑态）`);
  } catch (error) {
    setStatus(`快照预览失败：${describeError(error)}`, true);
  }
}

async function toggleAggregate(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const btn = $("btn-aggregate") as HTMLButtonElement;
  if (aggregateOn) {
    atlas.clearAggregate(currentLayer.id);
    aggregateOn = false;
    btn.textContent = "显示聚合";
    btn.classList.remove("active");
    $("aggregate-result").textContent = "";
    setStatus("聚合已关闭");
    return;
  }
  const method = ($("aggregate-method") as HTMLSelectElement).value as "grid" | "dbscan";
  try {
    const result = await atlas.loadAggregate({
      layerId: currentLayer.id, method,
      cellSizeMeters: Number(($("aggregate-cell") as HTMLInputElement).value) || undefined,
      epsMeters: Number(($("aggregate-eps") as HTMLInputElement).value) || undefined,
      minPoints: Number(($("aggregate-min") as HTMLInputElement).value) || undefined,
    });
    aggregateOn = true;
    btn.textContent = "关闭聚合";
    btn.classList.add("active");
    $("aggregate-result").textContent =
      `${result.method}：共 ${result.totalFeatures} 要素，${result.clusters.length} 个聚类` +
      (result.note ? `。口径：${result.note}` : "。仅展示后端聚合结果。");
    setStatus("后端聚合已显示（仅展示口径）");
  } catch (error) {
    setStatus(`聚合失败：${describeError(error)}`, true);
  }
}

async function refreshAssets(): Promise<void> {
  try {
    assets = await client.listAssets();
    renderAssetList();
    setStatus(`资产列表已刷新：${assets.length} 个`);
  } catch (error) {
    setStatus(`刷新资产失败：${describeError(error)}`, true);
  }
}

async function uploadAsset(): Promise<void> {
  const fileInput = $("asset-file") as HTMLInputElement;
  const file = fileInput.files?.[0];
  if (!file) { setStatus("先选择要上传的图标/glTF 文件", true); return; }
  const assetType = ($("asset-type") as HTMLSelectElement).value;
  const group = ($("asset-group") as HTMLInputElement).value.trim();
  const name = ($("asset-name") as HTMLInputElement).value.trim() || file.name;
  const contentType = file.type || "application/octet-stream";
  try {
    setStatus(`预签名上传中：${file.name}…`);
    const presigned = await client.presignUpload({
      assetType, filename: file.name, contentType, sizeBytes: file.size,
    });
    const putRes = await fetch(presigned.url, {
      method: presigned.method || "PUT",
      headers: presigned.headers ?? { "Content-Type": contentType },
      body: file,
    });
    if (!putRes.ok) throw new Error(`直传对象存储失败 HTTP ${putRes.status}`);
    const asset = await client.createAsset({
      assetType, name, objectKey: presigned.key, contentType,
      sizeBytes: file.size,
      metadata: { group: group || undefined, filename: file.name,
        presignAssetId: presigned.assetId ?? undefined },
    });
    selectedAssetId = asset.id;
    setStatus(`资产已上传并登记：${asset.name ?? name}（${asset.id}）`);
    await refreshAssets();
  } catch (error) {
    setStatus(`资产上传/登记失败：${describeError(error)}`, true);
  }
}

async function exportLayer(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  try {
    const fc = await client.exportLayerGeoJSON(currentLayer.id);
    const blob = new Blob([JSON.stringify(fc, null, 2)], { type: "application/geo+json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${currentLayer.name}.geojson`;
    a.click();
    URL.revokeObjectURL(url);
    setStatus(`已导出 ${fc.features.length} 个要素`);
  } catch (error) {
    setStatus(`导出失败：${describeError(error)}`, true);
  }
}

async function importLayer(file: File): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  try {
    const geojson = JSON.parse(await file.text());
    await client.importLayerGeoJSON(currentLayer.id, geojson);
    setStatus("导入完成，回读要素中…");
    await reloadFeatures();
    await refreshLayers();
  } catch (error) {
    setStatus(`导入失败：${describeError(error)}`, true);
  }
}

// ---------- 绘制交互 ----------
function updateDrawToolAvailability(): void {
  const kind = currentLayer?.geometryType ?? "mixed";
  const enable = (id: string, on: boolean) => {
    ($(id) as HTMLButtonElement).disabled = !currentLayer || !on;
  };
  enable("btn-draw-point", kind === "point" || kind === "mixed");
  enable("btn-draw-line", kind === "line" || kind === "mixed");
  enable("btn-draw-polygon", kind === "polygon" || kind === "mixed");
}

function setDrawMode(mode: DrawMode): void {
  drawMode = mode;
  draftVertices = [];
  renderDraft();
  const map = atlas.map;
  if (mode === "line" || mode === "polygon") map.doubleClickZoom.disable();
  else map.doubleClickZoom.enable();
  map.getCanvas().style.cursor = mode === "select" ? "" : "crosshair";
  for (const [id, m] of [
    ["btn-mode-select", "select"], ["btn-draw-point", "point"],
    ["btn-draw-line", "line"], ["btn-draw-polygon", "polygon"],
    ["btn-place-asset", "place-asset"],
  ] as const) {
    $(id).classList.toggle("active", m === mode);
  }
  renderVertexMarkers();
  if (mode !== "select") {
    setStatus(mode === "place-asset"
      ? "点击地图摆放所选资产"
      : mode === "point" ? "点击地图落点"
      : "点击逐个落点，双击或「完成绘制」收尾");
  }
}

function addFeature(geometry: GeoJSONGeometry, properties: Record<string, unknown>): void {
  pushUndo();
  const feature: EditorFeature = {
    localId: `local-${++localSeq}`,
    geometry,
    properties: { name: `新要素 ${localSeq}`, ...properties },
    dirty: "new",
  };
  features.push(feature);
  selectedLocalId = feature.localId;
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
  setStatus(`已添加${geometryKind(geometry)}要素（未保存，点「保存到服务器」落库）`);
}

function finishDraft(): void {
  if (drawMode === "line" && draftVertices.length >= 2) {
    addFeature(
      { type: "LineString", coordinates: draftVertices.map((v) => [v[0], v[1]]) }, {});
  } else if (drawMode === "polygon" && draftVertices.length >= 3) {
    const ring = [...draftVertices, draftVertices[0]].map((v) => [v[0], v[1]]);
    addFeature({ type: "Polygon", coordinates: [ring] }, {});
  } else {
    setStatus(drawMode === "polygon" ? "面至少需要 3 个点" : "线至少需要 2 个点", true);
    return;
  }
  draftVertices = [];
  renderDraft();
}

function onMapClick(lngLat: LngLat, point: [number, number]): void {
  if (!currentLayer && drawMode !== "select") {
    setStatus("先选择或新建图层再绘制", true);
    return;
  }
  if (drawMode === "point") {
    addFeature({ type: "Point", coordinates: [lngLat[0], lngLat[1]] }, {});
    return;
  }
  if (drawMode === "line" || drawMode === "polygon") {
    draftVertices.push(lngLat);
    renderDraft();
    return;
  }
  if (drawMode === "place-asset") {
    const asset = assets.find((a) => a.id === selectedAssetId);
    if (!asset) { setStatus("先在资产列表选中一个资产", true); return; }
    if (currentLayer && currentLayer.geometryType !== "point" &&
        currentLayer.geometryType !== "mixed") {
      setStatus(`当前图层为 ${currentLayer.geometryType}，资产摆放需要点/混合图层`, true);
      return;
    }
    addFeature(
      { type: "Point", coordinates: [lngLat[0], lngLat[1]] },
      {
        name: asset.name ?? "资产",
        assetId: asset.id,
        assetType: asset.assetType ?? asset.type,
        assetRef: asset.objectKey ?? asset.key,
        heading: Number(($("asset-heading") as HTMLInputElement).value) || 0,
        scale: Number(($("asset-scale") as HTMLInputElement).value) || 1,
      });
    setDrawMode("select");
    return;
  }
  // 选择模式：命中编辑要素则选中
  const layers = EDIT_LAYERS.filter((id) => atlas.map.getLayer(id));
  if (layers.length) {
    const hits = atlas.map.queryRenderedFeatures(
      [[point[0] - 6, point[1] - 6], [point[0] + 6, point[1] + 6]],
      { layers });
    const localId = hits[0]?.properties?.__localId;
    if (typeof localId === "string") {
      selectFeature(localId);
      return;
    }
  }
  selectFeature(null);
}

function deleteSelected(): void {
  const feature = selectedFeature();
  if (!feature) { setStatus("未选中要素", true); return; }
  pushUndo();
  features = features.filter((f) => f.localId !== feature.localId);
  if (feature.serverId) {
    deletedRefs.push({ serverId: feature.serverId, version: feature.version });
  }
  selectedLocalId = null;
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
  setStatus(feature.serverId
    ? "已标记删除（保存后生效，可撤销）" : "已删除未保存要素（可撤销）");
}

function applyProperties(): void {
  const feature = selectedFeature();
  if (!feature) { setStatus("未选中要素", true); return; }
  pushUndo();
  const inputs = $("property-form").querySelectorAll<HTMLInputElement>("[data-prop]");
  inputs.forEach((input) => {
    const name = input.dataset.prop!;
    const raw = input.value.trim();
    if (raw === "") {
      delete feature.properties[name];
    } else if (input.type === "number") {
      const num = Number(raw);
      feature.properties[name] = Number.isFinite(num) ? num : raw;
    } else {
      feature.properties[name] = raw;
    }
  });
  if (feature.dirty === "clean") feature.dirty = "modified";
  renderFeatures();
  renderFeatureList();
  setStatus(`属性已应用：${featureName(feature)}（未保存）`);
}

// ---------- 初始化 ----------
async function main(): Promise<void> {
  const styleUrl = "/basemap/style.json";
  const basemapStyle = await probeBasemap(styleUrl);
  if (!basemapStyle) {
    showBanner("底图样式不可用，已降级为空底图：图层编辑与落库不受影响。");
  } else if (!("glyphs" in basemapStyle)) {
    showBanner("标注文字降级：样例底图包未含 glyph 字体，道路名/地名文字不显示；几何底图与编辑功能正常。");
  }
  atlas = new AtlasMap({
    container: "map",
    style: basemapStyle ? styleUrl : {
      version: 8, sources: {},
      layers: [{ id: "bg", type: "background", paint: { "background-color": "#e8edf2" } }],
    } as never,
    accessKey: accessKey || undefined,
    apiBase: window.location.origin,
    workerUrl: new URL(`./${__ATLAS_WORKER_FILE__}`, import.meta.url).href,
    center: [121.5005, 31.2365],
    zoom: 14.5,
    onError: (error) => {
      if (error.degraded) showBanner(`降级运行：${error.message}`);
    },
  });
  atlas.on("feature:click", ({ features: hits }) => {
    const hit = hits.find((f) => f.layerId && f.layerId !== "atlas-scene-objects");
    if (hit) {
      setStatus(`点选图层要素 ${hit.label ?? hit.id}（图层 ${hit.layerId}` +
        `${hit.snapshotVersion !== undefined ? `，快照 v${hit.snapshotVersion}` : ""}）`);
    }
  });

  const state = await atlas.ready();
  ensureEditLayers();
  atlas.map.on("styledata", () => {
    if (!atlas.map.getSource(EDIT_SOURCE)) {
      ensureEditLayers();
      renderFeatures();
      renderDraft();
    }
  });
  atlas.map.on("click", (event) => {
    onMapClick([event.lngLat.lng, event.lngLat.lat], [event.point.x, event.point.y]);
  });
  atlas.map.on("dblclick", () => {
    if (drawMode === "line" || drawMode === "polygon") {
      // 双击的第二次点击已多落一个近重合点，去掉再收尾
      if (draftVertices.length >= 2) {
        const a = draftVertices[draftVertices.length - 1];
        const b = draftVertices[draftVertices.length - 2];
        if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) {
          draftVertices.pop();
        }
      }
      finishDraft();
    }
  });
  setStatus(`地图就绪：basemap=${state.basemap} worker=${state.worker}。` +
    (accessKey ? "已载入保存的 key，刷新图层中…" : "填入 access_key 后开始。"));

  // 密钥
  const keyInput = $("access-key") as HTMLInputElement;
  keyInput.value = accessKey;
  $("btn-save-key").addEventListener("click", () => {
    accessKey = keyInput.value.trim();
    if (accessKey) localStorage.setItem(KEY_STORAGE, accessKey);
    else localStorage.removeItem(KEY_STORAGE);
    client = new AtlasClient({ baseUrl: "", accessKey: accessKey || undefined });
    atlas.setAccessKey(accessKey || undefined);
    setStatus(accessKey ? "密钥已保存到本机 localStorage，刷新图层/资产…" : "密钥已清除");
    void refreshLayers(true);
    void refreshAssets();
  });
  $("btn-clear-key").addEventListener("click", () => {
    keyInput.value = "";
    accessKey = "";
    localStorage.removeItem(KEY_STORAGE);
    client = new AtlasClient({ baseUrl: "" });
    atlas.setAccessKey(undefined);
    setStatus("密钥已清除（localStorage 已移除）");
  });

  // 图层/模板
  $("btn-refresh-layers").addEventListener("click", () => void refreshLayers());
  $("btn-create-layer").addEventListener("click", () => void createLayerFromForm());
  $("btn-template-park").addEventListener("click", () => void createFromTemplate("park"));
  $("btn-template-scenic").addEventListener("click", () => void createFromTemplate("scenic"));

  // 绘制/要素
  $("btn-mode-select").addEventListener("click", () => setDrawMode("select"));
  $("btn-draw-point").addEventListener("click", () => setDrawMode("point"));
  $("btn-draw-line").addEventListener("click", () => setDrawMode("line"));
  $("btn-draw-polygon").addEventListener("click", () => setDrawMode("polygon"));
  $("btn-draw-finish").addEventListener("click", finishDraft);
  $("btn-draw-cancel").addEventListener("click", () => {
    draftVertices = [];
    renderDraft();
    setDrawMode("select");
  });
  $("btn-undo").addEventListener("click", undo);
  $("btn-redo").addEventListener("click", redo);
  $("btn-save-features").addEventListener("click", () => void saveFeatures());
  $("btn-reload-features").addEventListener("click", () => void reloadFeatures());
  $("btn-delete-feature").addEventListener("click", deleteSelected);
  $("btn-save-properties").addEventListener("click", applyProperties);
  document.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement;
    if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT") return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo(); else undo();
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redo();
    }
  });

  // 快照/聚合/资产/导入导出
  $("btn-publish").addEventListener("click", () => void publish());
  $("btn-aggregate").addEventListener("click", () => void toggleAggregate());
  $("btn-upload-asset").addEventListener("click", () => void uploadAsset());
  $("btn-refresh-assets").addEventListener("click", () => void refreshAssets());
  $("btn-place-asset").addEventListener("click", () => {
    if (!selectedAssetId) { setStatus("先在资产列表选中一个资产", true); return; }
    setDrawMode("place-asset");
  });
  $("btn-export").addEventListener("click", () => void exportLayer());
  ($("import-file") as HTMLInputElement).addEventListener("change", (event) => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) void importLayer(file);
  });

  updateDrawToolAvailability();
  refreshUndoButtons();
  renderLayerList();
  renderFeatureList();
  renderPropertyForm();
  renderSnapshotList();
  renderAssetList();
  if (accessKey) {
    await refreshLayers(true);
    await refreshAssets();
  }
}

main().catch((error) => {
  showBanner(`编辑器初始化失败：${describeError(error)}`);
  setStatus(`初始化失败：${describeError(error)}`, true);
});
