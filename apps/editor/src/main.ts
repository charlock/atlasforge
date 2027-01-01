/**
 * AtlasForge 编辑器入口（第 1 期，独立应用 /editor/）。
 * 图层/要素/快照/聚合/资产全部走真实 API（AtlasClient）；
 * 本地编辑态（绘制/拖顶点/属性/撤销栈）保存时落库并回读校验，
 * 不造假数据。glTF 摆放只存引用+朝向/缩放，真三维渲染第 3 期。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import * as maplibregl from "maplibre-gl";
import {
  AtlasMap, ATLAS_MAP_CSS, TOOL_CHECKLIST_CSS, mountToolChecklist,
} from "@atlasforge/web";
import {
  AtlasApiError, AtlasClient, layerSchemaFields,
  type AssetRecord, type AtlasFeature, type GeoJSONGeometry,
  type Layer, type LayerGeometryType, type LngLat,
  type Resource, type ResourceCategory, type ResourceCategoryTemplate,
  type SnapshotMeta,
} from "@atlasforge/core";

declare const __ATLAS_WORKER_FILE__: string;

const KEY_STORAGE = "atlasforge.editor.accessKey";
const styleEl = document.createElement("style");
styleEl.textContent = ATLAS_MAP_CSS + TOOL_CHECKLIST_CSS;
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

// ---------- 侧栏：手风琴分组 / 移动抽屉 / 连接状态 ----------
function expandGroup(name: string): void {
  const section = document.querySelector<HTMLElement>(
    `section.group[data-group="${name}"]`);
  if (!section || section.classList.contains("open")) return;
  section.classList.add("open");
  section.querySelector(".group-head")?.setAttribute("aria-expanded", "true");
}
function initSidebar(): void {
  document.querySelectorAll<HTMLElement>("section.group").forEach((section) => {
    const head = section.querySelector<HTMLButtonElement>(".group-head")!;
    head.addEventListener("click", () => {
      const open = section.classList.toggle("open");
      head.setAttribute("aria-expanded", String(open));
    });
  });
  const sidebar = $("sidebar");
  const backdrop = $("sidebar-backdrop");
  const toggle = $("btn-sidebar-toggle") as HTMLButtonElement;
  const setDrawer = (open: boolean) => {
    sidebar.classList.toggle("open", open);
    backdrop.classList.toggle("show", open);
    toggle.setAttribute("aria-expanded", String(open));
  };
  toggle.addEventListener("click", () =>
    setDrawer(!sidebar.classList.contains("open")));
  $("btn-sidebar-close").addEventListener("click", () => setDrawer(false));
  backdrop.addEventListener("click", () => setDrawer(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") setDrawer(false);
  });
}
/** 移动端进入地图操作（绘制/点选）时收起抽屉，不遮地图主操作。 */
function closeDrawerOnMobile(): void {
  if (window.matchMedia("(max-width: 900px)").matches) {
    $("sidebar").classList.remove("open");
    $("sidebar-backdrop").classList.remove("show");
    $("btn-sidebar-toggle").setAttribute("aria-expanded", "false");
  }
}
function setConn(state: "idle" | "ok" | "err", text: string): void {
  $("conn-status").textContent = text;
  $("conn-dot").className = `conn-dot${state === "idle" ? "" : ` ${state}`}`;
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

type DrawMode =
  | "select" | "point" | "line" | "polygon" | "place-asset" | "pick-resource";

// 富资源（第 2 期）状态
let resTemplates: ResourceCategoryTemplate[] = [];
let resCategories: ResourceCategory[] = [];
let selectedTemplateId: string | null = null;
let resResources: Resource[] = [];
let resPickedPosition: LngLat | null = null;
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
  const dirtyCount = features.filter((f) => f.dirty !== "clean").length +
    deletedRefs.length;
  const badge = $("dirty-badge");
  badge.hidden = dirtyCount === 0;
  badge.textContent = dirtyCount ? `未保存 ${dirtyCount}` : "";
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
      <span>v${snap.version}${currentLayer?.currentSnapshotVersion === snap.version ? "（当前发布）" : ""} <span class="meta">${snap.featureCount ?? "?"} 要素${snap.note ? ` · ${escapeHtml(snap.note)}` : ""}${snap.createdAt ? ` · ${escapeHtml(snap.createdAt)}` : ""}</span></span>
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
  if (localId) expandGroup("properties");
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
}

// ---------- 图层与要素数据往返 ----------
async function refreshLayers(selectFirst = false): Promise<void> {
  try {
    layers = await client.listLayers();
    setConn("ok", "已连接（access_key 有效）");
    renderLayerList();
    setStatus(`图层列表已刷新：${layers.length} 个`);
    if (selectFirst && layers.length && !currentLayer) {
      await selectLayer(layers[0]);
    } else if (currentLayer) {
      const fresh = layers.find((l) => l.id === currentLayer!.id);
      if (fresh) currentLayer = fresh;
      renderLayerList();
      // 快照清单的「（当前发布）」标记取自 currentLayer.
      // currentSnapshotVersion，图层刷新换了新对象必须连带重渲染
      // 清单，否则标记停在旧版（publish 后先刷清单再刷图层即此坑，
      // 要等回收等下一次清单刷新才对）。
      renderSnapshotList();
    }
  } catch (error) {
    setConn("err", "连接失败 / 密钥无效（见状态栏）");
    setStatus(`刷新图层失败：${describeError(error)}`, true);
  }
}

async function selectLayer(layer: Layer): Promise<void> {
  currentLayer = layer;
  $("current-layer-name").textContent = `${layer.name}（${layer.geometryType}）`;
  renderLayerList();
  updateDrawToolAvailability();
  expandGroup("draw");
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
async function refreshSnapshots(
  preserveRetentionResult = false,
): Promise<void> {
  if (!currentLayer) { snapshots = []; renderSnapshotList(); return; }
  try {
    snapshots = await client.listSnapshots(currentLayer.id);
  } catch (error) {
    snapshots = [];
    setStatus(`快照清单加载失败：${describeError(error)}`, true);
  }
  renderSnapshotList();
  // 等保留策略/审计刷新完成（execute 后审计列表须同步出现新记录），
  // 不再 fire-and-forget；结果文案是否保留由调用方决定。
  await refreshRetention(preserveRetentionResult);
}

async function publish(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const layer = currentLayer;
  const note = ($("publish-note") as HTMLInputElement).value.trim();
  try {
    const snap = await client.publishLayer(layer.id, note || undefined);
    // 发布响应即权威当前版：先同步本地标记再刷清单，首帧渲染就对，
    // 且后续 refreshLayers 万一失败标记也不停旧版（它成功时以服务端
    // 值覆盖同一字段并重渲染清单，双保险）。
    layer.currentSnapshotVersion = snap.version;
    setStatus(`快照已发布：v${snap.version}（${snap.featureCount ?? "?"} 要素，id=${snap.id}）`);
    await refreshSnapshots();
    await refreshLayers();
  } catch (error) {
    setStatus(`发布失败：${describeError(error)}`, true);
  }
}

async function rollback(version: number): Promise<void> {
  if (!currentLayer) return;
  const layer = currentLayer;
  try {
    await client.rollbackLayer(layer.id, version);
    // 同 publish：回滚目标即新当前版，立即同步标记（旧实现只刷
    // 要素/图层、从不重渲染清单，标记一直停在回滚前版本）。
    layer.currentSnapshotVersion = version;
    if (currentLayer === layer) renderSnapshotList();
    setStatus(`已回滚到快照 v${version}，回读要素中…`);
    await reloadFeatures();
    await refreshLayers();
    // 清单与保留区「当前发布版」文案一并以服务端值刷新，与 publish 对齐。
    await refreshSnapshots();
  } catch (error) {
    setStatus(`回滚失败：${describeError(error)}`, true);
  }
}

// ---------- 快照保留与回收（策略/预览/执行/审计，服务端落库） ----------
interface RetentionPolicy {
  keepLatest: number | null; maxAgeDays: number | null;
  protectRollbackTarget: boolean; protectedVersions: number[];
  configured?: boolean; updatedAt?: string;
}
interface RetentionEntry {
  version: number; featureCount?: number | null; createdAt?: string | null;
  ageDays?: number | null; reasons: string[];
}
interface RetentionAudit {
  id: string; mode: string; deletedCount: number; createdAt?: string;
  candidates?: RetentionEntry[]; policy?: RetentionPolicy;
}
const RETENTION_REASON_LABELS: Record<string, string> = {
  "current-published": "当前发布版（永远保护）",
  "rollback-target": "回滚目标",
  "pinned": "已钉住",
  "within-keep-latest": "保留数量内",
  "within-max-age": "保留天数内",
  "unknown-age-kept": "创建时间未知，保守保留",
  "retention-disabled": "未配置策略，不回收",
  "beyond-keep-latest": "超出保留数量",
  "older-than-max-age": "超出保留天数",
};
const reasonText = (reasons: string[]) =>
  reasons.map((r) => RETENTION_REASON_LABELS[r] ?? r).join("、");

function retentionPolicyFromForm(): RetentionPolicy {
  const intOrNull = (id: string) => {
    const raw = ($(id) as HTMLInputElement).value.trim();
    return raw === "" ? null : Number(raw);
  };
  const protectedVersions = ($("retention-protected-versions") as HTMLInputElement)
    .value.split(",").map((v) => v.trim()).filter(Boolean).map(Number);
  return {
    keepLatest: intOrNull("retention-keep-latest"),
    maxAgeDays: intOrNull("retention-max-age-days"),
    protectRollbackTarget:
      ($("retention-protect-rollback") as HTMLInputElement).checked,
    protectedVersions,
  };
}

function renderRetentionAudits(audits: RetentionAudit[]): void {
  const ul = $("retention-audit-list");
  ul.innerHTML = audits.length
    ? audits.map((a) => `<li style="cursor:default">` +
      `<strong>${a.mode === "execute" ? "执行回收" : "回收预览"}</strong> ` +
      `${escapeHtml(a.createdAt ?? "")} · 候选 ${(a.candidates ?? []).length} 个` +
      `${a.mode === "execute" ? ` · 已回收 ${a.deletedCount} 个` : " · 未删除"}` +
      `${(a.candidates ?? []).length
        ? `<br><span class="note">版本 ${(a.candidates ?? []).map((c) => `v${c.version}`).join("、")}</span>` : ""}` +
      `</li>`).join("")
    : `<li class="note" style="cursor:default">暂无回收审计记录</li>`;
}

/**
 * 最近一次回收预览/执行的结果文案。refreshRetention 默认用策略说明
 * 覆盖 retention-result，dry-run/execute 后必须保留结果文案（候选/
 * 已回收清单），只同步刷新审计列表——故结果文案单独存这里，
 * preserveResult 时回填。切图层/保存策略/手动刷新时清除。
 */
let retentionResultText: string | null = null;

async function refreshRetention(preserveResult = false): Promise<void> {
  const out = $("retention-result");
  if (!preserveResult) retentionResultText = null;
  if (!currentLayer) {
    retentionResultText = null;
    out.textContent = "先选择图层，再查看保留策略与回收审计。";
    renderRetentionAudits([]);
    return;
  }
  const layer = currentLayer;
  try {
    const res = await client.request<{ data: {
      policy: RetentionPolicy; policySource: string;
      currentSnapshotVersion: number | null; recentAudits: RetentionAudit[];
    } }>(`/api/v1/layers/${encodeURIComponent(layer.id)}/snapshot-retention`);
    // 保留区拿到的当前发布版是服务端权威值，同步回图层对象并重渲染
    // 清单标记，避免保留区文案与清单「（当前发布）」各说一个版本；
    // 期间切了图层则只更新原图层对象、不动当前清单。
    layer.currentSnapshotVersion = res.data.currentSnapshotVersion;
    if (currentLayer === layer) renderSnapshotList();
    const policy = res.data.policy;
    if (!preserveResult) {
      // preserveResult（预览/执行后）不回填表单：用户可能正用未保存
      // 的表单策略预览，回填会把刚填的值冲掉。
      ($("retention-keep-latest") as HTMLInputElement).value =
        policy.keepLatest === null ? "" : String(policy.keepLatest);
      ($("retention-max-age-days") as HTMLInputElement).value =
        policy.maxAgeDays === null ? "" : String(policy.maxAgeDays);
      ($("retention-protect-rollback") as HTMLInputElement).checked =
        policy.protectRollbackTarget;
      ($("retention-protected-versions") as HTMLInputElement).value =
        (policy.protectedVersions ?? []).join(",");
    }
    out.textContent = preserveResult && retentionResultText
      ? retentionResultText
      : policy.configured
        ? `当前策略：保留最近 ${policy.keepLatest ?? "不限"} 个、${policy.maxAgeDays ?? "不限"} 天内` +
          `（两项都填时须同时超出才回收）；回滚目标${policy.protectRollbackTarget ? "保护" : "不保护"}` +
          `；钉住版本 ${(policy.protectedVersions ?? []).join("、") || "无"}` +
          `；当前发布版 v${res.data.currentSnapshotVersion ?? "无"} 永远保护。`
        : "尚未配置保留策略：不回收任何快照。填写数量/天数后保存策略，再预览回收。";
    renderRetentionAudits(res.data.recentAudits ?? []);
  } catch (error) {
    // 刷新失败也保留预览/执行结果文案，失败原因走状态栏明示。
    if (preserveResult && retentionResultText) {
      out.textContent = retentionResultText;
      setStatus(`保留策略/审计刷新失败：${describeError(error)}`, true);
    } else {
      out.textContent = `保留策略加载失败：${describeError(error)}`;
    }
  }
}

async function saveRetentionPolicy(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  try {
    await client.request(
      `/api/v1/layers/${encodeURIComponent(currentLayer.id)}/snapshot-retention`,
      { method: "PUT", body: { policy: retentionPolicyFromForm() } });
    setStatus("快照保留策略已保存（服务端落库）");
    await refreshRetention();
  } catch (error) {
    setStatus(`保存保留策略失败：${describeError(error)}`, true);
  }
}

async function runRetention(dryRun: boolean): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const out = $("retention-result");
  if (!dryRun && !window.confirm(
    "执行回收将永久删除超出保留策略的旧快照（当前发布版永远保护）。" +
    "建议先点「回收预览」确认清单。确定执行？")) return;
  try {
    const res = await client.request<{ data: {
      mode: string; candidates: RetentionEntry[]; kept: RetentionEntry[];
      deletedCount: number; auditId: string;
    } }>(`/api/v1/layers/${encodeURIComponent(currentLayer.id)}/snapshot-retention/${dryRun ? "dry-run" : "execute"}`,
      { method: "POST",
        body: dryRun
          ? { policy: retentionPolicyFromForm() }
          : { confirm: true, policy: retentionPolicyFromForm() } });
    const d = res.data;
    const lines = [
      dryRun
        ? `回收预览（未删除任何快照）：候选 ${d.candidates.length} 个，保留 ${d.kept.length} 个。审计 ${d.auditId}`
        : `执行回收完成：已回收 ${d.deletedCount} 个快照，保留 ${d.kept.length} 个。审计 ${d.auditId}`,
      ...d.candidates.map((c) =>
        `${dryRun ? "候选" : "已回收"} v${c.version}（${reasonText(c.reasons)}）`),
      ...d.kept.map((c) => `保留 v${c.version}（${reasonText(c.reasons)}）`),
    ];
    retentionResultText = lines.join("；");
    out.textContent = retentionResultText;
    setStatus(dryRun
      ? `回收预览完成：候选 ${d.candidates.length} 个（未删除）`
      : `回收完成：已回收 ${d.deletedCount} 个快照`);
    // 两条路径都同步刷新审计列表且保留结果文案：dry-run 直接刷新
    // 保留区；execute 先刷新快照清单（已回收版本消失）再连带刷新
    // 保留区/审计。旧实现 dry-run 结果被策略说明覆盖、execute 审计
    // 靠 fire-and-forget 不保证更新。
    if (!dryRun) await refreshSnapshots(true);
    else await refreshRetention(true);
  } catch (error) {
    retentionResultText = null;
    out.textContent = `${dryRun ? "回收预览" : "执行回收"}失败：${describeError(error)}`;
    setStatus(`${dryRun ? "回收预览" : "执行回收"}失败：${describeError(error)}`, true);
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

// ---------- 富资源分类管理（第 2 期） ----------
function setResNote(message: string): void {
  $("res-note").textContent = message;
}

function renderResTemplates(): void {
  const list = $("res-template-list");
  list.innerHTML = resTemplates.length === 0
    ? `<li><span>暂无模板（刷新或检查 key/scope）</span></li>`
    : resTemplates.map((t) => `
      <li data-template-id="${escapeHtml(t.id)}"
          class="${t.id === selectedTemplateId ? "selected" : ""}">
        <span>${escapeHtml(t.name)} <span class="meta">${escapeHtml(t.id)} · 字段 ${(t.fields ?? []).length}</span></span>
        <span class="badge">模板</span>
      </li>`).join("");
  list.querySelectorAll<HTMLLIElement>("li[data-template-id]")
    .forEach((li) => li.addEventListener("click", () => {
      selectedTemplateId = li.dataset.templateId!;
      renderResTemplates();
    }));
}

function renderResCategories(): void {
  const list = $("res-category-list");
  list.innerHTML = resCategories.length === 0
    ? `<li><span>暂无已注册类别</span></li>`
    : resCategories.map((c) => `
      <li data-category-id="${escapeHtml(c.id)}">
        <span>${escapeHtml(c.name)} <span class="meta">${escapeHtml(c.id)} · 字段 ${(c.fields ?? []).length}</span></span>
        <span class="badge">已注册</span>
      </li>`).join("");
  const select = $("res-category-select") as HTMLSelectElement;
  const previous = select.value;
  select.innerHTML = resCategories.map((c) =>
    `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}（${escapeHtml(c.id)}）</option>`,
  ).join("");
  if (resCategories.some((c) => c.id === previous)) select.value = previous;
  const filterSelect = $("res-filter-category") as HTMLSelectElement;
  const previousFilter = filterSelect.value;
  filterSelect.innerHTML = `<option value="">全部类别</option>` +
    resCategories.map((c) =>
      `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`,
    ).join("");
  if (resCategories.some((c) => c.id === previousFilter)) {
    filterSelect.value = previousFilter;
  }
  renderResFields();
}

function currentResCategory(): ResourceCategory | null {
  const id = ($("res-category-select") as HTMLSelectElement).value;
  return resCategories.find((c) => c.id === id) ?? null;
}

/** 按类别 fields 生成资源属性表单（必填标 *，类型决定输入框）。 */
function renderResFields(): void {
  const container = $("res-fields");
  const category = currentResCategory();
  if (!category) {
    container.innerHTML =
      `<p class="note">先注册并选择类别，再按字段填写资源属性。</p>`;
    return;
  }
  const fields = category.fields ?? [];
  container.innerHTML = fields.length === 0
    ? `<p class="note">类别「${escapeHtml(category.name)}」无字段定义，仅名称与位置。</p>`
    : fields.map((field) => `
      <label class="fld">${escapeHtml(field.label ?? field.name)}${field.required ? " *" : ""}
        <input type="${field.type === "number" || field.type === "integer" ? "number" : "text"}"
          data-res-prop="${escapeHtml(field.name)}"
          data-res-type="${escapeHtml(field.type ?? "string")}"
          placeholder="${escapeHtml(field.name)}">
      </label>`).join("");
}

function renderResList(): void {
  const list = $("res-list");
  list.innerHTML = resResources.length === 0
    ? `<li><span>暂无资源（查询或新建）</span></li>`
    : resResources.map((r) => `
      <li data-resource-id="${escapeHtml(r.id)}">
        <span>${escapeHtml(r.name)} <span class="meta">${escapeHtml(r.categoryId)}</span></span>
        <button type="button" data-delete-resource="${escapeHtml(r.id)}">删除</button>
      </li>`).join("");
  list.querySelectorAll<HTMLButtonElement>("[data-delete-resource]")
    .forEach((btn) => btn.addEventListener("click", (event) => {
      event.stopPropagation();
      void deleteResource(btn.dataset.deleteResource!);
    }));
  list.querySelectorAll<HTMLLIElement>("li[data-resource-id]")
    .forEach((li) => li.addEventListener("click", () => {
      const resource = resResources.find(
        (r) => r.id === li.dataset.resourceId);
      if (resource) showResourceDetail(resource);
    }));
}

function showResourceDetail(resource: Resource): void {
  const detail = atlas.getResourceDetail(resource.id);
  const rows = detail?.rows
    .map((r) => `${r.label}=${r.value ?? "（空）"}`).join("；");
  setResNote(`资源详情：${resource.name}（${resource.categoryId}）${rows ? ` ${rows}` : ""}`);
  setStatus(`资源：${resource.name}（${resource.categoryId}）`);
}

async function refreshResTemplatesAndCategories(
  quiet = false,
): Promise<void> {
  try {
    resTemplates = await client.listResourceCategoryTemplates();
    if (!selectedTemplateId && resTemplates.length > 0) {
      selectedTemplateId = resTemplates[0].id;
    }
    resCategories = await atlas.loadResourceCategories();
    renderResTemplates();
    renderResCategories();
    setResNote(`模板 ${resTemplates.length} 个、已注册类别 ${resCategories.length} 个。选中模板后注册，或注册自定义类别。`);
    if (!quiet) {
      setStatus(`富资源模板/类别已刷新：模板 ${resTemplates.length}、类别 ${resCategories.length}`);
    }
  } catch (error) {
    setResNote(`刷新模板/类别失败：${describeError(error)}`);
    if (!quiet) setStatus(`刷新模板/类别失败：${describeError(error)}`, true);
  }
}

async function registerResTemplate(): Promise<void> {
  const template = resTemplates.find((t) => t.id === selectedTemplateId);
  if (!template) {
    setStatus("先刷新并选中一个类别模板", true);
    return;
  }
  try {
    const category = await atlas.registerResourceCategory({
      id: template.id, name: template.name,
      fields: template.fields ?? [], icon: template.icon,
      detailCard: template.detailCard, filters: template.filters,
    });
    setStatus(`类别已注册：${category.name}（${category.id}）`);
    await refreshResTemplatesAndCategories(true);
    ($("res-category-select") as HTMLSelectElement).value = category.id;
    renderResFields();
  } catch (error) {
    if (error instanceof AtlasApiError && error.status === 409) {
      setStatus(`类别 ${template.id} 已注册（409），复用现有类别`);
      await refreshResTemplatesAndCategories(true);
      ($("res-category-select") as HTMLSelectElement).value = template.id;
      renderResFields();
      return;
    }
    setStatus(`注册类别失败：${describeError(error)}`, true);
    setResNote(`注册类别失败：${describeError(error)}`);
  }
}

async function createResCategory(): Promise<void> {
  const id = ($("res-custom-id") as HTMLInputElement).value.trim();
  const name = ($("res-custom-name") as HTMLInputElement).value.trim();
  if (!id || !name) {
    setStatus("自定义类别需填写 id 与名称", true);
    return;
  }
  try {
    const category = await atlas.registerResourceCategory({
      id, name, fields: [],
    });
    setStatus(`自定义类别已注册：${category.name}（${category.id}，无字段定义）`);
    await refreshResTemplatesAndCategories(true);
    ($("res-category-select") as HTMLSelectElement).value = category.id;
    renderResFields();
  } catch (error) {
    setStatus(`注册自定义类别失败：${describeError(error)}`, true);
    setResNote(`注册自定义类别失败：${describeError(error)}`);
  }
}

function setResPickedPosition(lngLat: LngLat): void {
  resPickedPosition = lngLat;
  $("res-position").textContent =
    `位置：[${lngLat[0].toFixed(6)}, ${lngLat[1].toFixed(6)}]（WGS84）`;
}

async function createResourceFromForm(): Promise<void> {
  const category = currentResCategory();
  if (!category) {
    setStatus("先注册并选择资源类别", true);
    return;
  }
  const name = ($("res-name") as HTMLInputElement).value.trim();
  if (!name) {
    setStatus("填写资源名称", true);
    return;
  }
  if (!resPickedPosition) {
    setStatus("先地图点选位置或用地图中心点", true);
    return;
  }
  const properties: Record<string, unknown> = {};
  const missing: string[] = [];
  $("res-fields")
    .querySelectorAll<HTMLInputElement>("[data-res-prop]")
    .forEach((input) => {
      const fieldName = input.dataset.resProp!;
      const raw = input.value.trim();
      const field = (category.fields ?? []).find((f) => f.name === fieldName);
      if (raw === "") {
        if (field?.required) missing.push(field.label ?? fieldName);
        return;
      }
      properties[fieldName] = input.type === "number"
        ? (Number.isFinite(Number(raw)) ? Number(raw) : raw)
        : raw;
    });
  if (missing.length > 0) {
    setStatus(`必填字段未填：${missing.join("、")}`, true);
    return;
  }
  try {
    const resource = await client.createResource({
      categoryId: category.id, name,
      position: resPickedPosition, properties,
    });
    setStatus(`资源已创建：${resource.name}（${resource.categoryId}，id=${resource.id}）`);
    await listResourcesFromFilter(true);
  } catch (error) {
    setStatus(`创建资源失败：${describeError(error)}`, true);
    setResNote(`创建资源失败：${describeError(error)}`);
  }
}

async function listResourcesFromFilter(quiet = false): Promise<void> {
  const category = ($("res-filter-category") as HTMLSelectElement).value;
  const q = ($("res-filter-q") as HTMLInputElement).value.trim();
  try {
    if (resCategories.length === 0) {
      resCategories = await atlas.loadResourceCategories();
      renderResCategories();
    }
    resResources = await client.listResources({
      category: category || undefined, q: q || undefined,
    });
    const shown = atlas.showResources(resResources);
    renderResList();
    setResNote(`资源查询：${resResources.length} 个，地图显示 ${shown.count} 个` +
      `${shown.skippedIds.length ? `，跳过坏位置 ${shown.skippedIds.join(",")}` : ""}` +
      "。点列表或地图图标看详情。");
    if (!quiet) setStatus(`资源已查询：${resResources.length} 个`);
  } catch (error) {
    setResNote(`查询资源失败：${describeError(error)}`);
    if (!quiet) setStatus(`查询资源失败：${describeError(error)}`, true);
  }
}

async function deleteResource(resourceId: string): Promise<void> {
  try {
    await client.deleteResource(resourceId);
    setStatus("资源已删除");
    await listResourcesFromFilter(true);
  } catch (error) {
    setStatus(`删除资源失败：${describeError(error)}`, true);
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
    ["btn-place-asset", "place-asset"], ["btn-res-pick", "pick-resource"],
  ] as const) {
    $(id).classList.toggle("active", m === mode);
  }
  renderVertexMarkers();
  if (mode !== "select") closeDrawerOnMobile();
  if (mode !== "select") {
    setStatus(mode === "place-asset"
      ? "点击地图摆放所选资产"
      : mode === "pick-resource" ? "点击地图选资源位置"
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
  expandGroup("properties");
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
  if (drawMode === "pick-resource") {
    setResPickedPosition(lngLat);
    setDrawMode("select");
    setStatus(`资源位置已选：[${lngLat[0].toFixed(6)}, ${lngLat[1].toFixed(6)}]`);
    return;
  }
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
// ---------- 离线工具（工具1 离线地图 / 工具2 纹理） ----------
interface OfflinePackage {
  id: string; name?: string; version?: string | null; file?: string | null;
  sizeBytes?: number | null; sample?: boolean; attribution?: string;
  minzoom?: number | null; maxzoom?: number | null;
}
interface TexturePackage {
  id: string; kind?: string; format?: string; enabled: boolean;
  tileCount?: number | null; encoding?: string | null; synthetic?: boolean;
  tileUrlTemplate?: string | null; attribution?: string | null;
  license?: { source?: string; expires?: string } | null;
}
const JOB_STATUS_LABELS: Record<string, string> = {
  queued: "排队中", running: "运行中", succeeded: "已成功",
  failed: "已失败", cancelled: "已取消",
  interrupted: "已中断（API 重启，未恢复运行）",
};
interface OfflineJob {
  id: string; type: string; status: string; persisted?: boolean;
  progress?: { stage?: string; percent?: number | null };
  params?: { name?: string }; error?: { code?: string; message?: string } | null;
  createdAt?: string;
}

async function refreshOfflinePackages(): Promise<void> {
  const list = $("offline-package-list");
  const texList = $("texture-package-list");
  try {
    const res = await client.request<{ data: OfflinePackage[]; source?: string }>(
      "/api/v1/offline/packages");
    const pkgs = res.data ?? [];
    list.innerHTML = pkgs.length
      ? pkgs.map((p) => `<li><strong>${escapeHtml(p.id)}</strong>` +
        `${p.sample ? "（样例）" : ""} z${p.minzoom ?? "?"}–${p.maxzoom ?? "?"} ` +
        `${p.sizeBytes ? `${(p.sizeBytes / 1048576).toFixed(2)} MB` : ""}` +
        `<br><span class="note">${escapeHtml(p.attribution ?? "")}</span></li>`).join("")
      : `<li class="note">无离线包（source=${escapeHtml(res.source ?? "none")}）</li>`;
    setStatus(`离线包清单已刷新：${pkgs.length} 个（source=${res.source ?? "?"}）`);
  } catch (error) {
    list.innerHTML = `<li class="note">离线包清单失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`离线包清单失败：${describeError(error)}`, true);
  }
  try {
    const res = await client.request<{ data: TexturePackage[]; meta?: { source?: string; note?: string } }>(
      "/api/v1/textures");
    const pkgs = res.data ?? [];
    texList.innerHTML = pkgs.length
      ? pkgs.map((p) => `<li><label><input type="checkbox" data-texture-toggle="${escapeHtml(p.id)}" ${p.enabled ? "checked" : ""}> ` +
        `<strong>${escapeHtml(p.id)}</strong></label> ${escapeHtml(p.kind ?? "")}` +
        `${p.encoding ? `/${escapeHtml(p.encoding)}` : ""} ${escapeHtml(p.format ?? "")} ` +
        `${p.tileCount ?? "?"} 片${p.synthetic ? "（合成样例）" : ""}` +
        `<br><span class="note">${p.tileUrlTemplate ? (p.format === "mbtiles" ? "Martin 瓦片 /martin/…" : "同源瓦片 /textures/…") : "无瓦片端点"} · ` +
        `${escapeHtml(p.license?.source ?? "")} · 到期 ${escapeHtml(p.license?.expires ?? "?")}</span></li>`).join("")
      : `<li class="note">无纹理包（source=${escapeHtml(res.meta?.source ?? "none")}）</li>`;
    texList.querySelectorAll<HTMLInputElement>("[data-texture-toggle]")
      .forEach((box) => box.addEventListener("change", () => {
        void toggleTexturePackage(box.dataset.textureToggle!, box.checked, box);
      }));
  } catch (error) {
    texList.innerHTML = `<li class="note">纹理包清单失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`纹理包清单失败：${describeError(error)}`, true);
  }
}

async function toggleTexturePackage(
  id: string, enabled: boolean, box: HTMLInputElement,
): Promise<void> {
  try {
    const res = await client.request<{ data: TexturePackage & { stateNote?: string } }>(
      `/api/v1/textures/${encodeURIComponent(id)}`,
      { method: "PATCH", body: { enabled } });
    setStatus(`纹理包 ${id} 已${res.data.enabled ? "启用" : "停用"}（${res.data.stateNote ?? "开关状态已保存"}）`);
  } catch (error) {
    box.checked = !enabled;
    setStatus(`纹理包开关失败：${describeError(error)}`, true);
  }
}

async function runOfflineEstimate(): Promise<void> {
  const out = $("offline-estimate-result");
  const bbox = ($("offline-bbox") as HTMLInputElement).value
    .split(",").map((v) => Number(v.trim()));
  const minZoom = Number(($("offline-minzoom") as HTMLInputElement).value);
  const maxZoom = Number(($("offline-maxzoom") as HTMLInputElement).value);
  out.textContent = "估算中（真实调 API → offline_map.py estimate）…";
  try {
    const res = await client.request<{
      data: { gridTileCount?: number;
        estimatedBytes?: { low: number; typical: number; high: number };
        assumptions?: unknown };
      withinQuota?: boolean; maxEstimatedBytes?: number;
    }>("/api/v1/offline/estimate",
      { method: "POST", body: { bbox, minZoom, maxZoom } });
    const est = res.data;
    const mb = (n?: number) => n === undefined ? "?" : `${(n / 1048576).toFixed(2)} MB`;
    out.textContent =
      `网格瓦片 ${est.gridTileCount ?? "?"} 片（精确）；体积区间 ` +
      `${mb(est.estimatedBytes?.low)} – ${mb(est.estimatedBytes?.high)}` +
      `（typical ${mb(est.estimatedBytes?.typical)}，假设未标定）；` +
      `配额内：${res.withinQuota ? "是" : "否"}（上限 ${mb(res.maxEstimatedBytes)}）`;
    setStatus("离线估算完成");
  } catch (error) {
    out.textContent = `估算失败：${describeError(error)}`;
    setStatus(`离线估算失败：${describeError(error)}`, true);
  }
}

async function refreshOfflineJobs(): Promise<void> {
  const list = $("offline-job-list");
  try {
    const [offline, texture] = await Promise.all([
      client.request<{ data: OfflineJob[] }>("/api/v1/offline/jobs"),
      client.request<{ data: OfflineJob[] }>("/api/v1/textures/jobs"),
    ]);
    const jobs = [...(offline.data ?? []), ...(texture.data ?? [])]
      .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    list.innerHTML = jobs.length
      ? jobs.map((j) => `<li><button type="button" data-job-log="${escapeHtml(j.id)}" data-job-type="${escapeHtml(j.type)}">日志</button> ` +
        `<strong>${j.type === "texture" ? "纹理" : "离线地图"}</strong> ${escapeHtml(j.params?.name ?? "")} ` +
        `${escapeHtml(JOB_STATUS_LABELS[j.status] ?? j.status)}${j.progress?.stage ? `/${escapeHtml(j.progress.stage)}` : ""}` +
        `${j.createdAt ? ` <span class="note">${escapeHtml(j.createdAt)}</span>` : ""}` +
        `${j.progress?.percent != null ? ` ${j.progress.percent}%` : ""}` +
        `${j.error ? `<br><span class="note">${escapeHtml(j.error.code ?? "")} ${escapeHtml(j.error.message ?? "")}</span>` : ""}</li>`).join("")
      : `<li class="note">暂无离线/纹理任务（本租户）</li>`;
    list.querySelectorAll<HTMLButtonElement>("[data-job-log]")
      .forEach((btn) => btn.addEventListener("click", () => {
        void showOfflineJobLog(btn.dataset.jobType!, btn.dataset.jobLog!);
      }));
    setStatus(`任务列表已刷新：${jobs.length} 个`);
  } catch (error) {
    list.innerHTML = `<li class="note">任务列表失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`任务列表失败：${describeError(error)}`, true);
  }
}

async function showOfflineJobLog(type: string, id: string): Promise<void> {
  const pre = $("offline-job-log");
  pre.textContent = "日志加载中…";
  try {
    if (type === "texture") {
      const res = await client.request<{ data: OfflineJob & { log?: string[] } }>(
        `/api/v1/textures/jobs/${encodeURIComponent(id)}`);
      pre.textContent = (res.data.log ?? []).join("\n") || "（无日志）";
    } else {
      const res = await client.request<{
        data: { status: string; lines: Array<{ line?: string } | string> };
      }>(`/api/v1/offline/jobs/${encodeURIComponent(id)}/log`);
      pre.textContent = res.data.lines
        .map((l) => typeof l === "string" ? l : l.line ?? "").join("\n") ||
        `（无日志，状态 ${res.data.status}）`;
    }
  } catch (error) {
    pre.textContent = `日志失败：${describeError(error)}`;
  }
}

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
  atlas.on("resource:click", ({ resource }) => showResourceDetail(resource));

  const state = await atlas.ready();
  ensureEditLayers();

  // 插件清单（勾选激活）：12 工具全量，含 B 组四件，勾选持久化
  const toolsLogEl = $("tools-log");
  const toolsLog = (message: string) => {
    toolsLogEl.textContent = message;
    setStatus(message);
  };
  const ring: [number, number][] = [
    [121.4965, 31.2415], [121.5005, 31.2425], [121.5045, 31.2405],
    [121.5055, 31.2360], [121.5035, 31.2320], [121.4990, 31.2310],
    [121.4955, 31.2340], [121.4965, 31.2415],
  ];
  const toolOptions: Record<string, Record<string, unknown>> = {
    compare: { leftLabel: "当前底图", rightLabel: "对比底图（同源）" },
    export: { filename: "atlasforge-editor" },
    "layers-control": {
      layers: [
        { id: "editor-fill", label: "要素面" },
        { id: "editor-line", label: "要素线" },
        { id: "editor-circle", label: "要素点" },
      ],
    },
    legend: {
      targets: {
        "editor-fill": "要素面", "editor-line": "要素线",
        "editor-circle": "要素点",
      },
    },
    temporal: {
      interval: 1200,
      frames: [
        { title: "第 1 帧：要素面", layers: [
          { id: "editor-fill", type: "fill", source: EDIT_SOURCE,
            paint: { "fill-opacity": 0.45 } },
        ] },
        { title: "第 2 帧：要素线/点", layers: [
          { id: "editor-line", type: "line", source: EDIT_SOURCE,
            paint: { "line-opacity": 1 } },
          { id: "editor-circle", type: "circle", source: EDIT_SOURCE,
            paint: { "circle-opacity": 1 } },
        ] },
        { title: "第 3 帧：全部", layers: [
          { id: "editor-fill", type: "fill", source: EDIT_SOURCE,
            paint: { "fill-opacity": 0.45 } },
          { id: "editor-line", type: "line", source: EDIT_SOURCE,
            paint: { "line-opacity": 1 } },
        ] },
      ],
    },
    elevation: {
      tileUrl: "/textures/huangshan-dem/{z}/{x}/{y}.png?v=20270102",
      zoom: 13,
      bbox: [118.125, 30.069, 118.213, 30.145],
    },
    "route-snapper": {
      network: {
        type: "FeatureCollection",
        features: [{
          type: "Feature", properties: { name: "陆家嘴环路（演示路网）" },
          geometry: { type: "LineString", coordinates: ring },
        }],
      },
    },
    "style-switcher": {
      styles: [
        { id: "light", name: "浅色底图", styleUrl: "/basemap/style.json" },
        { id: "dark", name: "深色底图", styleUrl: "/basemap/style-dark.json" },
      ],
    },
  };
  const checklist = mountToolChecklist(
    atlas, $("tool-checklist"), {
      storageKey: "atlasforge.editor.tools.checked",
      optionsFor: (id) => toolOptions[id] ?? {},
      onLog: toolsLog,
    });
  void checklist.restore();
  $("btn-fly-huangshan").addEventListener("click", () => {
    atlas.map.flyTo({ center: [118.169, 30.107], zoom: 12.5, duration: 1200 });
    closeDrawerOnMobile();
    toolsLog("已飞到黄山 DEM 范围，勾选「高程查询」后点击地图查高程");
  });
  $("btn-fly-lujiazui").addEventListener("click", () => {
    atlas.map.flyTo({ center: [121.5005, 31.2365], zoom: 14.5, duration: 1200 });
    closeDrawerOnMobile();
    toolsLog("已回陆家嘴");
  });
  atlas.on("tool:event", ({ id, event, payload }) => {
    if (id !== "draw" || event !== "draw:finish") return;
    const data = payload as {
      id: string;
      features: { id: string; geometry: GeoJSONGeometry;
        properties?: Record<string, unknown> }[];
    };
    const feature = data.features.find((f) => String(f.id) === String(data.id));
    if (!feature) return;
    if (!currentLayer) {
      toolsLog("Terra 绘制完成但未选择图层：未转入编辑态，请先选图层再绘制");
      return;
    }
    const kind = currentLayer.geometryType ?? "mixed";
    const geomKind = geometryKind(feature.geometry);
    if (kind !== "mixed" && kind !== geomKind) {
      toolsLog(`Terra 要素类型 ${geomKind} 与图层类型 ${kind} 不符，未转入`);
      return;
    }
    const { mode: _mode, ...props } = feature.properties ?? {};
    addFeature(feature.geometry, props);
    const drawApi = atlas.tools.api<{
      removeFeatures: (ids: string[]) => void;
    }>("draw");
    drawApi?.removeFeatures([data.id]);
    toolsLog("Terra 绘制已转入当前图层编辑态（未保存，点「保存到服务器」落库）");
  });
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

  initSidebar();
  // 密钥
  const keyInput = $("access-key") as HTMLInputElement;
  keyInput.value = accessKey;
  if (accessKey) {
    setConn("idle", "已保存密钥，连接确认中…");
  } else {
    setConn("idle", "未填写 access_key");
    ($("conn-details") as HTMLDetailsElement).open = true;
  }
  $("btn-save-key").addEventListener("click", () => {
    accessKey = keyInput.value.trim();
    if (accessKey) localStorage.setItem(KEY_STORAGE, accessKey);
    else localStorage.removeItem(KEY_STORAGE);
    client = new AtlasClient({ baseUrl: "", accessKey: accessKey || undefined });
    atlas.setAccessKey(accessKey || undefined);
    setConn("idle", accessKey ? "已保存密钥，连接确认中…" : "未填写 access_key");
    setStatus(accessKey ? "密钥已保存到本机 localStorage，刷新图层/资产…" : "密钥已清除");
    void refreshLayers(true);
    void refreshAssets();
    void refreshResTemplatesAndCategories(true);
    void refreshOfflinePackages();
  });
  $("btn-clear-key").addEventListener("click", () => {
    keyInput.value = "";
    accessKey = "";
    localStorage.removeItem(KEY_STORAGE);
    client = new AtlasClient({ baseUrl: "" });
    atlas.setAccessKey(undefined);
    setConn("idle", "未填写 access_key");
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
  $("btn-retention-save").addEventListener("click",
    () => void saveRetentionPolicy());
  $("btn-retention-dry-run").addEventListener("click",
    () => void runRetention(true));
  $("btn-retention-execute").addEventListener("click",
    () => void runRetention(false));
  $("btn-retention-refresh").addEventListener("click",
    () => void refreshRetention());
  $("btn-aggregate").addEventListener("click", () => void toggleAggregate());
  $("btn-upload-asset").addEventListener("click", () => void uploadAsset());
  $("btn-refresh-assets").addEventListener("click", () => void refreshAssets());
  $("btn-place-asset").addEventListener("click", () => {
    if (!selectedAssetId) { setStatus("先在资产列表选中一个资产", true); return; }
    setDrawMode("place-asset");
  });
  // 富资源分类管理（第 2 期）
  $("btn-res-refresh-templates").addEventListener("click",
    () => void refreshResTemplatesAndCategories());
  $("btn-res-register-template").addEventListener("click",
    () => void registerResTemplate());
  $("btn-res-create-category").addEventListener("click",
    () => void createResCategory());
  ($("res-category-select") as HTMLSelectElement)
    .addEventListener("change", renderResFields);
  $("btn-res-pick").addEventListener("click", () => setDrawMode("pick-resource"));
  $("btn-res-center").addEventListener("click", () => {
    const center = atlas.map.getCenter();
    setResPickedPosition([center.lng, center.lat]);
    setStatus(`资源位置已用地图中心点：[${center.lng.toFixed(6)}, ${center.lat.toFixed(6)}]`);
  });
  $("btn-res-create").addEventListener("click",
    () => void createResourceFromForm());
  $("btn-res-list").addEventListener("click",
    () => void listResourcesFromFilter());
  ($("res-filter-category") as HTMLSelectElement)
    .addEventListener("change", () => void listResourcesFromFilter(true));

  // 离线工具
  $("btn-offline-refresh").addEventListener("click",
    () => void refreshOfflinePackages());
  $("btn-offline-estimate").addEventListener("click",
    () => void runOfflineEstimate());
  $("btn-offline-jobs").addEventListener("click",
    () => void refreshOfflineJobs());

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
  renderResTemplates();
  renderResCategories();
  renderResList();
  if (accessKey) {
    await refreshLayers(true);
    await refreshAssets();
    await refreshResTemplatesAndCategories(true);
    await refreshOfflinePackages();
    await refreshOfflineJobs();
  }
}

main().catch((error) => {
  showBanner(`编辑器初始化失败：${describeError(error)}`);
  setStatus(`初始化失败：${describeError(error)}`, true);
});
