/**
 * AtlasForge 编辑器入口（第 1 期，独立应用 /editor/）。
 * 图层/要素/快照/聚合/资产全部走真实 API（AtlasClient）；
 * 本地编辑态（绘制/拖顶点/属性/撤销栈）保存时落库并回读校验，
 * 不造假数据。glTF 摆放只存引用+朝向/缩放，真三维渲染第 3 期。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import * as maplibregl from "maplibre-gl";
import {
  AtlasMap, ATLAS_MAP_CSS, ATLAS_UX_CSS, TOOL_CHECKLIST_CSS,
  editorNextStep, hydrateIconButtons, hydrateUxIcons,
  mountToolChecklist, uxIcon, DRAW_STYLE,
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
styleEl.textContent = ATLAS_UX_CSS + ATLAS_MAP_CSS + TOOL_CHECKLIST_CSS;
hydrateUxIcons();
hydrateIconButtons();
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
      ? "访问密钥无效或还没填写，请在左侧「访问密钥」里检查"
      : error.status === 403
        ? "这个密钥没有此操作的权限"
        : error.status === 409
          ? "内容已被别人改过，请重新加载后再改"
          : error.status === 501
            ? "服务器还没提供这个功能" : error.message;
    return `${hint}（错误码 ${error.code}）`;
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
let connState: "idle" | "ok" | "err" = "idle";
function setConn(state: "idle" | "ok" | "err", text: string): void {
  connState = state;
  $("conn-status").textContent = text;
  $("conn-dot").className = `conn-dot${state === "idle" ? "" : ` ${state}`}`;
  updateNextBar();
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
let savedAwaitingPublish = false;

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
  setStatus("已撤销");
}
function redo(): void {
  const snap = redoStack.pop();
  if (!snap) return;
  undoStack.push(snapshotState());
  applySnapshot(snap);
  setStatus("已重做");
}
function refreshUndoButtons(): void {
  const undoBtn = $("btn-undo") as HTMLButtonElement;
  const redoBtn = $("btn-redo") as HTMLButtonElement;
  undoBtn.disabled = undoStack.length === 0;
  undoBtn.title = undoStack.length ? "撤销上一步" : "没有可撤销的操作";
  redoBtn.disabled = redoStack.length === 0;
  redoBtn.title = redoStack.length ? "重做" : "没有可重做的操作";
}

function selectedFeature(): EditorFeature | null {
  return features.find((f) => f.localId === selectedLocalId) ?? null;
}
function featureName(f: EditorFeature): string {
  const name = f.properties.name;
  return typeof name === "string" && name ? name : "未命名内容";
}
function dirtyCount(): number {
  return features.filter((f) => f.dirty !== "clean").length +
    deletedRefs.length;
}

/** 吸底保存/发布按钮的可用状态与禁用原因（悬停可见）。 */
function refreshStickyButtons(): void {
  const saveBtn = $("btn-save-features") as HTMLButtonElement;
  const publishBtn = $("btn-publish") as HTMLButtonElement;
  const dirty = dirtyCount();
  saveBtn.disabled = !currentLayer || dirty === 0;
  saveBtn.title = !currentLayer ? "先选择或新建图层"
    : dirty === 0 ? "没有未保存的修改" : `保存 ${dirty} 处修改到服务器`;
  publishBtn.disabled = !currentLayer || dirty > 0;
  publishBtn.title = !currentLayer ? "先选择或新建图层"
    : dirty > 0 ? "先保存修改，再发布这一版"
    : "把当前内容发布成固定版本";
}

/**
 * 顶部「下一步」引导条：随连接/图层/未保存/已保存状态实时变化，
 * 主按钮点击直达对应区域（保存/发布直接执行）。
 */
function updateNextBar(): void {
  const bar = document.getElementById("nextbar");
  if (!bar) return;
  const step = editorNextStep({
    hasKey: Boolean(accessKey),
    conn: connState,
    hasLayer: Boolean(currentLayer),
    dirtyCount: dirtyCount(),
    savedAwaitingPublish,
    drawing: drawMode === "line" || drawMode === "polygon" ||
      drawMode === "point",
  });
  bar.innerHTML =
    `<span class="ux-next-step">${uxIcon("arrow-right", 20)}下一步</span>` +
    `<span class="ux-next-text" data-testid="nextbar-text">${escapeHtml(step.text)}</span>` +
    `<span class="ux-next-actions"><button type="button" ` +
    `class="ux-next-primary" data-testid="nextbar-action" ` +
    `data-next-action="${step.id}">${uxIcon(step.icon)}${escapeHtml(step.actionLabel)}</button></span>`;
  bar.querySelector<HTMLButtonElement>("[data-next-action]")
    ?.addEventListener("click", () => {
      const openDrawer = () => {
        if (window.matchMedia("(max-width: 900px)").matches) {
          $("sidebar").classList.add("open");
          $("sidebar-backdrop").classList.add("show");
          $("btn-sidebar-toggle").setAttribute("aria-expanded", "true");
        }
      };
      const gotoGroup = (name: string) => {
        openDrawer();
        expandGroup(name);
        document.querySelector(`section.group[data-group="${name}"]`)
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
      };
      if (step.id === "connect" || step.id === "connecting") {
        openDrawer();
        ($("conn-details") as HTMLDetailsElement).open = true;
        document.querySelector(".conn")
          ?.scrollIntoView({ behavior: "smooth", block: "start" });
        ($("access-key") as HTMLInputElement).focus();
      } else if (step.id === "layer") {
        gotoGroup("layers");
        ($("layer-name") as HTMLInputElement).focus();
      } else if (step.id === "draw") {
        gotoGroup("draw");
        const kind = currentLayer?.geometryType ?? "mixed";
        setDrawMode(kind === "line" ? "line"
          : kind === "polygon" ? "polygon" : "point");
      } else if (step.id === "drawing") {
        gotoGroup("draw");
      } else if (step.id === "save") {
        void saveFeatures();
      } else if (step.id === "publish") {
        void publish();
      }
    });
  refreshStickyButtons();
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
      "fill-opacity": DRAW_STYLE.fillOpacity,
    },
  } as never);
  map.addLayer({
    id: "editor-line", type: "line", source: EDIT_SOURCE,
    layout: { "line-cap": "round", "line-join": "round" },
    filter: ["in", ["geometry-type"],
      ["literal", ["LineString", "MultiLineString", "Polygon", "MultiPolygon"]]],
    paint: {
      "line-color": ["case", ["get", "__selected"], "#dc2626", color],
      "line-width": DRAW_STYLE.completedLineWidth,
    },
  } as never);
  map.addLayer({
    id: "editor-circle", type: "circle", source: EDIT_SOURCE,
    filter: ["in", ["geometry-type"], ["literal", ["Point", "MultiPoint"]]],
    paint: {
      "circle-color": ["case",
        ["get", "__selected"], "#dc2626",
        ["get", "__hasAsset"], "#7c3aed", color],
      "circle-radius": ["case", ["get", "__selected"],
        DRAW_STYLE.vertexActiveRadius, DRAW_STYLE.vertexRadius],
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": DRAW_STYLE.vertexStrokeWidth,
    },
  } as never);
  map.addSource(DRAFT_SOURCE, {
    type: "geojson",
    data: { type: "FeatureCollection", features: [] } as never,
  });
  map.addLayer({
    id: "editor-draft-line", type: "line", source: DRAFT_SOURCE,
    paint: { "line-color": "#d97706", "line-width": DRAW_STYLE.lineWidth, "line-dasharray": [2, 1.5] },
  } as never);
  map.addLayer({
    id: "editor-draft-fill", type: "fill", source: DRAFT_SOURCE,
    filter: ["==", ["geometry-type"], "Polygon"],
    paint: { "fill-color": "#d97706", "fill-opacity": DRAW_STYLE.fillOpacity },
  } as never);
  map.addLayer({
    id: "editor-draft-points", type: "circle", source: DRAFT_SOURCE,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-color": "#d97706",
      "circle-radius": DRAW_STYLE.vertexActiveRadius,
      "circle-stroke-color": "#ffffff",
      "circle-stroke-width": DRAW_STYLE.vertexStrokeWidth,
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
      setStatus(`「${featureName(feature)}」形状已调整（还没保存）`);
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
const GEOMETRY_LABELS: Record<string, string> = {
  point: "地点", line: "路线", polygon: "区域", mixed: "混合",
};
function renderLayerList(): void {
  const ul = $("layer-list");
  if (layers.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无图层（连接后刷新，或在下方新建）</span></li>`;
    return;
  }
  ul.innerHTML = layers.map((layer) => `
    <li data-layer-id="${escapeHtml(layer.id)}" data-testid="layer-item"
        class="${currentLayer?.id === layer.id ? "selected" : ""}">
      <span>${escapeHtml(layer.name)}
        <span class="meta">${GEOMETRY_LABELS[String(layer.geometryType)] ?? escapeHtml(String(layer.geometryType))} · ${layer.featureCount ?? "?"} 个内容</span>
      </span>
      <button type="button" class="danger" data-delete-layer="${escapeHtml(layer.id)}" data-testid="delete-layer-btn" title="删除这个图层">${uxIcon("trash")}删除</button>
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
  const dirty = dirtyCount();
  if (dirty > 0) savedAwaitingPublish = false;
  const badge = $("dirty-badge");
  badge.hidden = dirty === 0;
  badge.textContent = dirty ? `未保存 ${dirty} 处` : "";
  const deleteBtn = $("btn-delete-feature") as HTMLButtonElement;
  deleteBtn.disabled = !selectedFeature();
  deleteBtn.title = selectedFeature() ? "删除选中的内容" : "先选中一个内容";
  const reloadBtn = $("btn-reload-features") as HTMLButtonElement;
  reloadBtn.disabled = !currentLayer;
  reloadBtn.title = currentLayer ? "从服务器重新加载" : "先选择图层";
  const applyBtn = $("btn-save-properties") as HTMLButtonElement;
  applyBtn.disabled = !selectedFeature();
  applyBtn.title = selectedFeature() ? "应用名称与说明修改" : "先选中一个内容";
  updateNextBar();
  const ul = $("feature-list");
  if (!currentLayer) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">先在上方选择或新建图层</span></li>`;
    return;
  }
  if (features.length === 0 && deletedRefs.length === 0) {
    ul.innerHTML = `<li style="cursor:default"><span class="meta">这个图层还是空的，用上方画点/画线/画面添加</span></li>`;
    return;
  }
  const kindLabels = { point: "地点", line: "路线", polygon: "区域", other: "内容" };
  ul.innerHTML = features.map((f) => `
    <li data-feature-id="${escapeHtml(f.localId)}" data-testid="feature-item"
        class="${f.localId === selectedLocalId ? "selected" : ""}">
      <span>${escapeHtml(featureName(f))}
        <span class="meta">${kindLabels[geometryKind(f.geometry)]}</span>
      </span>
      ${f.dirty !== "clean" ? `<span class="badge dirty">${f.dirty === "new" ? "未保存" : "已修改未保存"}</span>` : ""}
    </li>`).join("") +
    (deletedRefs.length
      ? `<li style="cursor:default"><span class="meta">有 ${deletedRefs.length} 个待删除（保存后生效）</span></li>`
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
    container.innerHTML = `<p class="note">还没选中内容。点地图上的内容或左侧列表项后，在这里改名称和说明。</p>`;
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
    ul.innerHTML = `<li style="cursor:default"><span class="meta">还没有发布过版本，保存内容后点底部「发布这一版」</span></li>`;
    return;
  }
  ul.innerHTML = snapshots.map((snap) => `
    <li data-snapshot-id="${escapeHtml(snap.id)}" data-testid="snapshot-item" style="cursor:default">
      <span>版本 v${snap.version}${currentLayer?.currentSnapshotVersion === snap.version ? "（当前发布）" : ""} <span class="meta">${snap.featureCount ?? "?"} 个内容${snap.note ? ` · ${escapeHtml(snap.note)}` : ""}${snap.createdAt ? ` · ${escapeHtml(snap.createdAt.slice(0, 16).replace("T", " "))}` : ""}</span></span>
      <span>
        <button type="button" data-preview-snapshot="${escapeHtml(snap.id)}" data-testid="preview-snapshot-btn">${uxIcon("eye")}${previewSnapshotId === snap.id ? "关闭预览" : "预览"}</button>
        <button type="button" data-rollback-version="${snap.version}" data-testid="rollback-btn" title="把图层恢复到这一版">${uxIcon("undo")}回到这一版</button>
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
    ul.innerHTML = `<li style="cursor:default"><span class="meta">暂无图标/模型（连接后刷新，或在上方上传）</span></li>`;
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
        <span class="meta">${(asset.assetType ?? asset.type) === "gltf" ? "三维模型" : "图标"}</span>
      </span>
    </li>`).join("")).join("");
  ul.querySelectorAll<HTMLElement>("[data-asset-id]").forEach((li) => {
    li.addEventListener("click", () => {
      selectedAssetId = li.dataset.assetId!;
      renderAssetList();
    });
  });
  const placeBtn = $("btn-place-asset") as HTMLButtonElement;
  placeBtn.disabled = !selectedAssetId;
  placeBtn.title = selectedAssetId
    ? "点地图把选中的图标/模型放下" : "先在列表里选中一个图标或模型";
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
    setConn("ok", "已连接");
    renderLayerList();
    setStatus(`已连接，共有 ${layers.length} 个图层`);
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
    setConn("err", "连接失败，检查访问密钥");
    setStatus(`刷新图层失败：${describeError(error)}`, true);
  }
}

async function selectLayer(layer: Layer): Promise<void> {
  currentLayer = layer;
  $("current-layer-name").textContent = layer.name;
  savedAwaitingPublish = false;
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
    setStatus(`图层「${currentLayer.name}」已打开，共 ${features.length} 个内容`);
  } catch (error) {
    setStatus(`打开图层失败：${describeError(error)}`, true);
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
    setStatus(`图层「${layer.name}」已创建，开始绘制吧`);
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
        description: `${template.label}模板图层`,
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
    await reloadFeatures();
    savedAwaitingPublish = true;
    await refreshLayers();
    // 状态栏最后写保存结果，不被刷新图层的提示覆盖
    setStatus(`保存成功：新建 ${toCreate.length}、修改 ${toUpdate.length}、删除 ${deletedRefs.length}。下一步可以发布这一版。`);
    updateNextBar();
  } catch (error) {
    setStatus(`保存失败（修改还保留在本页，可重试）：${describeError(error)}`, true);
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
    setStatus(`历史版本加载失败：${describeError(error)}`, true);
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
    savedAwaitingPublish = false;
    await refreshSnapshots();
    await refreshLayers();
    setDrawMode("select");
    setStatus(`已发布版本 v${snap.version}（${snap.featureCount ?? "?"} 个内容）`);
    updateNextBar();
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
    setStatus(`已回到版本 v${version}`);
    await reloadFeatures();
    await refreshLayers();
    // 清单与保留区「当前发布版」文案一并以服务端值刷新，与 publish 对齐。
    await refreshSnapshots();
  } catch (error) {
    setStatus(`回到旧版本失败：${describeError(error)}`, true);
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
      `<strong>${a.mode === "execute" ? "执行清理" : "预览清理"}</strong> ` +
      `${escapeHtml((a.createdAt ?? "").slice(0, 16).replace("T", " "))} · 将清理 ${(a.candidates ?? []).length} 个` +
      `${a.mode === "execute" ? ` · 已清理 ${a.deletedCount} 个` : " · 未删除"}` +
      `${(a.candidates ?? []).length
        ? `<br><span class="note">版本 ${(a.candidates ?? []).map((c) => `v${c.version}`).join("、")}</span>` : ""}` +
      `</li>`).join("")
    : `<li class="note" style="cursor:default">暂无清理记录</li>`;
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
    out.textContent = "先选择图层，再查看旧版本保留设置。";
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
        ? `当前设置：保留最近 ${policy.keepLatest ?? "不限"} 个、${policy.maxAgeDays ?? "不限"} 天内` +
          `（都填时须同时超出才清理）；上一版${policy.protectRollbackTarget ? "保护" : "不保护"}` +
          `；永不清理 ${(policy.protectedVersions ?? []).join("、") || "无"}` +
          `；当前发布版 v${res.data.currentSnapshotVersion ?? "无"} 永远保留。`
        : "还没设置保留规则：不会清理任何旧版本。填好数量/天数保存后，可先预览再清理。";
    renderRetentionAudits(res.data.recentAudits ?? []);
  } catch (error) {
    // 刷新失败也保留预览/执行结果文案，失败原因走状态栏明示。
    if (preserveResult && retentionResultText) {
      out.textContent = retentionResultText;
      setStatus(`保留设置刷新失败：${describeError(error)}`, true);
    } else {
      out.textContent = `保留设置加载失败：${describeError(error)}`;
    }
  }
}

async function saveRetentionPolicy(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  try {
    await client.request(
      `/api/v1/layers/${encodeURIComponent(currentLayer.id)}/snapshot-retention`,
      { method: "PUT", body: { policy: retentionPolicyFromForm() } });
    setStatus("旧版本保留设置已保存");
    await refreshRetention();
  } catch (error) {
    setStatus(`保存保留设置失败：${describeError(error)}`, true);
  }
}

async function runRetention(dryRun: boolean): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const out = $("retention-result");
  if (!dryRun && !window.confirm(
    "执行清理将永久删除超出保留设置的旧版本（当前发布版永远保留）。" +
    "建议先点「先预览会清哪些」确认清单。确定执行？")) return;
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
        ? `预览结果（还没删任何版本）：将清理 ${d.candidates.length} 个，保留 ${d.kept.length} 个`
        : `清理完成：已删除 ${d.deletedCount} 个旧版本，保留 ${d.kept.length} 个`,
      ...d.candidates.map((c) =>
        `${dryRun ? "将清理" : "已清理"} v${c.version}（${reasonText(c.reasons)}）`),
      ...d.kept.map((c) => `保留 v${c.version}（${reasonText(c.reasons)}）`),
    ];
    retentionResultText = lines.join("；");
    out.textContent = retentionResultText;
    setStatus(dryRun
      ? `预览完成：将清理 ${d.candidates.length} 个旧版本（还没删）`
      : `清理完成：已删除 ${d.deletedCount} 个旧版本`);
    // 两条路径都同步刷新审计列表且保留结果文案：dry-run 直接刷新
    // 保留区；execute 先刷新快照清单（已回收版本消失）再连带刷新
    // 保留区/审计。旧实现 dry-run 结果被策略说明覆盖、execute 审计
    // 靠 fire-and-forget 不保证更新。
    if (!dryRun) await refreshSnapshots(true);
    else await refreshRetention(true);
  } catch (error) {
    retentionResultText = null;
    out.textContent = `${dryRun ? "预览清理" : "执行清理"}失败：${describeError(error)}`;
    setStatus(`${dryRun ? "预览清理" : "执行清理"}失败：${describeError(error)}`, true);
  }
}

async function togglePreview(snapshotId: string): Promise<void> {
  if (previewSnapshotId === snapshotId && currentLayer) {
    atlas.removeLayer(currentLayer.id);
    previewSnapshotId = null;
    renderSnapshotList();
    setStatus("历史版本预览已关闭");
    return;
  }
  try {
    const result = await atlas.loadSnapshot(snapshotId);
    previewSnapshotId = snapshotId;
    renderSnapshotList();
    setStatus(`正在预览版本 v${result.snapshotVersion}（${result.featureCount} 个内容，只看不改）`);
  } catch (error) {
    setStatus(`预览历史版本失败：${describeError(error)}`, true);
  }
}

async function toggleAggregate(): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  const btn = $("btn-aggregate") as HTMLButtonElement;
  if (aggregateOn) {
    atlas.clearAggregate(currentLayer.id);
    aggregateOn = false;
    btn.innerHTML = uxIcon("grid") + "显示统计";
    btn.classList.remove("active");
    $("aggregate-result").textContent = "";
    setStatus("密集程度统计已关闭");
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
    btn.innerHTML = uxIcon("grid") + "关闭统计";
    btn.classList.add("active");
    $("aggregate-result").textContent =
      `共 ${result.totalFeatures} 个内容，${result.clusters.length} 处密集区` +
      (result.note ? `（${result.note}）` : "");
    setStatus("密集程度统计已显示在地图上");
  } catch (error) {
    setStatus(`统计失败：${describeError(error)}`, true);
  }
}

async function refreshAssets(): Promise<void> {
  try {
    assets = await client.listAssets();
    renderAssetList();
    setStatus(`图标与模型共 ${assets.length} 个`);
  } catch (error) {
    setStatus(`刷新图标/模型失败：${describeError(error)}`, true);
  }
}

async function uploadAsset(): Promise<void> {
  const fileInput = $("asset-file") as HTMLInputElement;
  const file = fileInput.files?.[0];
  if (!file) { setStatus("先选择要上传的图标或模型文件", true); return; }
  const assetType = ($("asset-type") as HTMLSelectElement).value;
  const group = ($("asset-group") as HTMLInputElement).value.trim();
  const name = ($("asset-name") as HTMLInputElement).value.trim() || file.name;
  const contentType = file.type || "application/octet-stream";
  try {
    setStatus(`正在上传：${file.name}…`);
    const presigned = await client.presignUpload({
      assetType, filename: file.name, contentType, sizeBytes: file.size,
    });
    const putRes = await fetch(presigned.url, {
      method: presigned.method || "PUT",
      headers: presigned.headers ?? { "Content-Type": contentType },
      body: file,
    });
    if (!putRes.ok) throw new Error(`上传失败（HTTP ${putRes.status}）`);
    const asset = await client.createAsset({
      assetType, name, objectKey: presigned.key, contentType,
      sizeBytes: file.size,
      metadata: { group: group || undefined, filename: file.name,
        presignAssetId: presigned.assetId ?? undefined },
    });
    selectedAssetId = asset.id;
    setStatus(`已上传：${asset.name ?? name}，选中后可摆放到地图`);
    await refreshAssets();
  } catch (error) {
    setStatus(`上传失败：${describeError(error)}`, true);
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
    setStatus(`已导出 ${fc.features.length} 个内容`);
  } catch (error) {
    setStatus(`导出失败：${describeError(error)}`, true);
  }
}

async function importLayer(file: File): Promise<void> {
  if (!currentLayer) { setStatus("先选择图层", true); return; }
  try {
    const geojson = JSON.parse(await file.text());
    await client.importLayerGeoJSON(currentLayer.id, geojson);
    setStatus("导入完成");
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
    ? `<li><span>暂无类别模板（点刷新，或检查访问密钥）</span></li>`
    : resTemplates.map((t) => `
      <li data-template-id="${escapeHtml(t.id)}"
          class="${t.id === selectedTemplateId ? "selected" : ""}">
        <span>${escapeHtml(t.name)} <span class="meta">需填 ${(t.fields ?? []).length} 项信息</span></span>
        <span class="badge">可启用</span>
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
        <span>${escapeHtml(c.name)} <span class="meta">需填 ${(c.fields ?? []).length} 项信息</span></span>
        <span class="badge">已启用</span>
      </li>`).join("");
  const select = $("res-category-select") as HTMLSelectElement;
  const previous = select.value;
  select.innerHTML = resCategories.map((c) =>
    `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`,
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
      `<p class="note">先启用并选择类别，再填写地点信息。</p>`;
    return;
  }
  const fields = category.fields ?? [];
  container.innerHTML = fields.length === 0
    ? `<p class="note">类别「${escapeHtml(category.name)}」只需名称与位置。</p>`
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
    ? `<li><span>暂无地点（查询或添加）</span></li>`
    : resResources.map((r) => `
      <li data-resource-id="${escapeHtml(r.id)}">
        <span>${escapeHtml(r.name)} <span class="meta">${escapeHtml(resCategories.find((c) => c.id === r.categoryId)?.name ?? r.categoryId)}</span></span>
        <button type="button" data-delete-resource="${escapeHtml(r.id)}">${uxIcon("trash")}删除</button>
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
  setResNote(`${resource.name}${rows ? `：${rows}` : ""}`);
  setStatus(`地点：${resource.name}`);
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
    setResNote(`可启用类别 ${resTemplates.length} 个、已启用 ${resCategories.length} 个。选中一个类别后点「启用选中的类别」。`);
    if (!quiet) {
      setStatus(`地点类别已刷新：可启用 ${resTemplates.length} 个、已启用 ${resCategories.length} 个`);
    }
  } catch (error) {
    setResNote(`刷新类别失败：${describeError(error)}`);
    if (!quiet) setStatus(`刷新类别失败：${describeError(error)}`, true);
  }
}

async function registerResTemplate(): Promise<void> {
  const template = resTemplates.find((t) => t.id === selectedTemplateId);
  if (!template) {
    setStatus("先刷新并选中一个类别", true);
    return;
  }
  try {
    const category = await atlas.registerResourceCategory({
      id: template.id, name: template.name,
      fields: template.fields ?? [], icon: template.icon,
      detailCard: template.detailCard, filters: template.filters,
    });
    setStatus(`类别「${category.name}」已启用`);
    await refreshResTemplatesAndCategories(true);
    ($("res-category-select") as HTMLSelectElement).value = category.id;
    renderResFields();
  } catch (error) {
    if (error instanceof AtlasApiError && error.status === 409) {
      setStatus(`类别「${template.name}」已启用，直接使用`);
      await refreshResTemplatesAndCategories(true);
      ($("res-category-select") as HTMLSelectElement).value = template.id;
      renderResFields();
      return;
    }
    setStatus(`启用类别失败：${describeError(error)}`, true);
    setResNote(`启用类别失败：${describeError(error)}`);
  }
}

async function createResCategory(): Promise<void> {
  const id = ($("res-custom-id") as HTMLInputElement).value.trim();
  const name = ($("res-custom-name") as HTMLInputElement).value.trim();
  if (!id || !name) {
    setStatus("自定义类别需填写编号与名称", true);
    return;
  }
  try {
    const category = await atlas.registerResourceCategory({
      id, name, fields: [],
    });
    setStatus(`自定义类别「${category.name}」已添加`);
    await refreshResTemplatesAndCategories(true);
    ($("res-category-select") as HTMLSelectElement).value = category.id;
    renderResFields();
  } catch (error) {
    setStatus(`添加自定义类别失败：${describeError(error)}`, true);
    setResNote(`添加自定义类别失败：${describeError(error)}`);
  }
}

function setResPickedPosition(lngLat: LngLat): void {
  resPickedPosition = lngLat;
  $("res-position").textContent = "位置：已选好（地图上的点）";
}

async function createResourceFromForm(): Promise<void> {
  const category = currentResCategory();
  if (!category) {
    setStatus("先启用并选择地点类别", true);
    return;
  }
  const name = ($("res-name") as HTMLInputElement).value.trim();
  if (!name) {
    setStatus("填写地点名称", true);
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
    setStatus(`还有必填项没填：${missing.join("、")}`, true);
    return;
  }
  try {
    const resource = await client.createResource({
      categoryId: category.id, name,
      position: resPickedPosition, properties,
    });
    setStatus(`地点「${resource.name}」已添加`);
    await listResourcesFromFilter(true);
  } catch (error) {
    setStatus(`添加地点失败：${describeError(error)}`, true);
    setResNote(`添加地点失败：${describeError(error)}`);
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
    setResNote(`找到 ${resResources.length} 个地点，地图上显示 ${shown.count} 个` +
      `${shown.skippedIds.length ? `（${shown.skippedIds.length} 个位置有误未显示）` : ""}` +
      "。点列表或地图图标看详情。");
    if (!quiet) setStatus(`找到 ${resResources.length} 个地点`);
  } catch (error) {
    setResNote(`查询地点失败：${describeError(error)}`);
    if (!quiet) setStatus(`查询地点失败：${describeError(error)}`, true);
  }
}

async function deleteResource(resourceId: string): Promise<void> {
  try {
    await client.deleteResource(resourceId);
    setStatus("地点已删除");
    await listResourcesFromFilter(true);
  } catch (error) {
    setStatus(`删除地点失败：${describeError(error)}`, true);
  }
}

// ---------- 绘制交互 ----------
function updateDrawToolAvailability(): void {
  const kind = currentLayer?.geometryType ?? "mixed";
  const enable = (id: string, on: boolean, label: string) => {
    const btn = $(id) as HTMLButtonElement;
    btn.disabled = !currentLayer || !on;
    btn.title = !currentLayer ? "先选择或新建图层"
      : !on ? `当前图层是${GEOMETRY_LABELS[kind] ?? kind}图层，不能${label}`
      : label;
  };
  enable("btn-draw-point", kind === "point" || kind === "mixed", "画点");
  enable("btn-draw-line", kind === "line" || kind === "mixed", "画线");
  enable("btn-draw-polygon", kind === "polygon" || kind === "mixed", "画面");
  const finishBtn = $("btn-draw-finish") as HTMLButtonElement;
  const drawing = drawMode === "line" || drawMode === "polygon";
  finishBtn.disabled = !drawing;
  finishBtn.title = drawing ? "完成当前绘制" : "画线/画面时可用";
  const cancelBtn = $("btn-draw-cancel") as HTMLButtonElement;
  cancelBtn.disabled = drawMode === "select";
  cancelBtn.title = drawMode === "select" ? "当前没有正在进行的操作" : "取消当前操作";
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
    $(id).setAttribute("aria-pressed", String(m === mode));
  }
  renderVertexMarkers();
  updateDrawToolAvailability();
  updateNextBar();
  if (mode !== "select") closeDrawerOnMobile();
  if (mode !== "select") {
    setStatus(mode === "place-asset"
      ? "点击地图，把选中的图标/模型放下"
      : mode === "pick-resource" ? "点击地图选地点位置"
      : mode === "point" ? "点击地图添加地点"
      : "逐个点击落点，双击或点「完成绘制」收尾");
  }
}

function addFeature(geometry: GeoJSONGeometry, properties: Record<string, unknown>): void {
  pushUndo();
  const feature: EditorFeature = {
    localId: `local-${++localSeq}`,
    geometry,
    properties: { name: `新内容 ${localSeq}`, ...properties },
    dirty: "new",
  };
  features.push(feature);
  selectedLocalId = feature.localId;
  expandGroup("properties");
  renderFeatures();
  renderFeatureList();
  renderPropertyForm();
  setStatus("已添加（还没保存，点底部「保存」写入服务器）");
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
    setStatus("地点位置已选好");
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
    if (!asset) { setStatus("先在列表里选中一个图标或模型", true); return; }
    if (currentLayer && currentLayer.geometryType !== "point" &&
        currentLayer.geometryType !== "mixed") {
      setStatus("图标/模型只能放到地点或混合图层，请先切换图层", true);
      return;
    }
    addFeature(
      { type: "Point", coordinates: [lngLat[0], lngLat[1]] },
      {
        name: asset.name ?? "图标/模型",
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
  if (!feature) { setStatus("还没选中内容", true); return; }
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
    ? "已标记删除（保存后生效，可撤销）" : "已删除（可撤销）");
}

function applyProperties(): void {
  const feature = selectedFeature();
  if (!feature) { setStatus("还没选中内容", true); return; }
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
  setStatus(`「${featureName(feature)}」已修改（还没保存）`);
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
  interrupted: "已中断（服务重启，未恢复运行）",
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
      ? pkgs.map((p) => `<li><span><strong>${escapeHtml(p.name ?? p.id)}</strong>` +
        `${p.sample ? "（样例）" : ""}<span class="meta">详细层级 ${p.minzoom ?? "?"}–${p.maxzoom ?? "?"}` +
        `${p.sizeBytes ? ` · ${(p.sizeBytes / 1048576).toFixed(2)} MB` : ""}</span>` +
        `${p.attribution ? `<span class="meta">${escapeHtml(p.attribution)}</span>` : ""}</span></li>`).join("")
      : `<li class="note">暂无离线地图包</li>`;
    setStatus(`离线地图包共 ${pkgs.length} 个`);
  } catch (error) {
    list.innerHTML = `<li class="note">离线包加载失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`离线包加载失败：${describeError(error)}`, true);
  }
  try {
    const res = await client.request<{ data: TexturePackage[]; meta?: { source?: string; note?: string } }>(
      "/api/v1/textures");
    const pkgs = res.data ?? [];
    const kindLabels: Record<string, string> = {
      dem: "地形高程", hillshade: "山体阴影", imagery: "影像",
    };
    texList.innerHTML = pkgs.length
      ? pkgs.map((p) => `<li><span><label class="chk"><input type="checkbox" data-texture-toggle="${escapeHtml(p.id)}" ${p.enabled ? "checked" : ""}> ` +
        `<strong>${escapeHtml(p.id)}</strong></label>` +
        `<span class="meta">${kindLabels[p.kind ?? ""] ?? escapeHtml(p.kind ?? "")} · ${p.tileCount ?? "?"} 片地图块${p.synthetic ? "（合成样例）" : ""}` +
        `${p.license?.expires ? ` · 授权到期 ${escapeHtml(p.license.expires)}` : ""}</span></span></li>`).join("")
      : `<li class="note">暂无地形/影像包</li>`;
    texList.querySelectorAll<HTMLInputElement>("[data-texture-toggle]")
      .forEach((box) => box.addEventListener("change", () => {
        void toggleTexturePackage(box.dataset.textureToggle!, box.checked, box);
      }));
  } catch (error) {
    texList.innerHTML = `<li class="note">地形/影像包加载失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`地形/影像包加载失败：${describeError(error)}`, true);
  }
}

async function toggleTexturePackage(
  id: string, enabled: boolean, box: HTMLInputElement,
): Promise<void> {
  try {
    const res = await client.request<{ data: TexturePackage & { stateNote?: string } }>(
      `/api/v1/textures/${encodeURIComponent(id)}`,
      { method: "PATCH", body: { enabled } });
    setStatus(`${id} 已${res.data.enabled ? "启用" : "停用"}，设置已保存`);
  } catch (error) {
    box.checked = !enabled;
    setStatus(`开关失败：${describeError(error)}`, true);
  }
}

async function runOfflineEstimate(): Promise<void> {
  const out = $("offline-estimate-result");
  const bbox = ($("offline-bbox") as HTMLInputElement).value
    .split(",").map((v) => Number(v.trim()));
  const minZoom = Number(($("offline-minzoom") as HTMLInputElement).value);
  const maxZoom = Number(($("offline-maxzoom") as HTMLInputElement).value);
  out.textContent = "正在估算…";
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
      `共 ${est.gridTileCount ?? "?"} 片地图块；打包大小约 ` +
      `${mb(est.estimatedBytes?.low)} – ${mb(est.estimatedBytes?.high)}` +
      `（常见约 ${mb(est.estimatedBytes?.typical)}，估算未经实测标定）；` +
      `${res.withinQuota ? "在允许大小内" : "超出允许大小"}（上限 ${mb(res.maxEstimatedBytes)}）`;
    setStatus("打包大小估算完成");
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
      ? jobs.map((j) => `<li><span><strong>${j.type === "texture" ? "地形/影像包" : "离线地图包"}</strong> ${escapeHtml(j.params?.name ?? "")}` +
        `<span class="meta">${escapeHtml(JOB_STATUS_LABELS[j.status] ?? j.status)}` +
        `${j.createdAt ? ` · ${escapeHtml(j.createdAt.slice(0, 16).replace("T", " "))}` : ""}` +
        `${j.progress?.percent != null ? ` · ${j.progress.percent}%` : ""}</span>` +
        `${j.error ? `<span class="meta">${escapeHtml(j.error.code === "INTERRUPTED_BY_RESTART"
          ? "服务重启时任务未完成，已停止（不会自动恢复，需要时重新创建）"
          : j.error.message ?? "")}</span>` : ""}</span>` +
        `<button type="button" data-job-log="${escapeHtml(j.id)}" data-job-type="${escapeHtml(j.type)}">${uxIcon("list")}日志</button></li>`).join("")
      : `<li class="note">暂无任务记录</li>`;
    list.querySelectorAll<HTMLButtonElement>("[data-job-log]")
      .forEach((btn) => btn.addEventListener("click", () => {
        void showOfflineJobLog(btn.dataset.jobType!, btn.dataset.jobLog!);
      }));
    setStatus(`任务记录共 ${jobs.length} 条`);
  } catch (error) {
    list.innerHTML = `<li class="note">任务记录加载失败：${escapeHtml(describeError(error))}</li>`;
    setStatus(`任务记录加载失败：${describeError(error)}`, true);
  }
}

async function showOfflineJobLog(type: string, id: string): Promise<void> {
  const pre = $("offline-job-log");
  pre.textContent = "正在加载日志…";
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
        `（暂无日志，状态：${JOB_STATUS_LABELS[res.data.status] ?? res.data.status}）`;
    }
  } catch (error) {
    pre.textContent = `日志加载失败：${describeError(error)}`;
  }
}

async function main(): Promise<void> {
  const styleUrl = "/basemap/style.json";
  const basemapStyle = await probeBasemap(styleUrl);
  if (!basemapStyle) {
    showBanner("底图暂时加载不出来，已用空白底图继续：绘制和保存不受影响。");
  } else if (!("glyphs" in basemapStyle)) {
    showBanner("地图上的道路名、地名文字暂时不显示，编辑功能正常。");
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
    // 三维：Cesium 静态资源与 demo 同源共用一份；底图缺省启用 SDK
    // 默认同源栅格底图（陆家嘴范围道路/水系/建筑/中文标签，范围外
    // 纯色明示），黄山真地形 + hillshade 叠加与 demo 同口径。
    cesium: {
      baseUrl: "/demo/cesium/",
      terrainUrl: "/terrain/huangshan/",
      terrainBounds: [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
      terrainCredit: "Terrain: AWS Terrain Tiles / SRTM",
      imageryUrlTemplate:
        "/textures/huangshan-dem-hillshade/{z}/{x}/{y}.png?v=20270102",
      imageryRectangle:
        [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
      imageryMinimumLevel: 10,
      imageryMaximumLevel: 13,
      imageryAlpha: 0.45,
      imageryCredit: "Hillshade: AWS Terrain Tiles / SRTM",
      fixedLight: { center: [118.169, 30.107], azimuthDeg: 315, altitudeDeg: 45 },
    },
    onError: (error) => {
      if (error.degraded) showBanner(`部分功能降级运行：${error.message}`);
    },
  });
  atlas.on("feature:click", ({ features: hits }) => {
    const hit = hits.find((f) => f.layerId && f.layerId !== "atlas-scene-objects");
    if (hit) {
      setStatus(`已点选：${hit.label ?? "图层内容"}${hit.snapshotVersion !== undefined ? `（历史版本 v${hit.snapshotVersion}）` : ""}`);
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
  let editorRouteNetworkId = "";
  const toolOptions: Record<string, Record<string, unknown>> = {
    compare: { leftLabel: "当前底图", rightLabel: "对比底图（同源）" },
    export: { filename: "atlasforge-editor" },
    "layers-control": {
      layers: [
        { id: "editor-fill", label: "区域" },
        { id: "editor-line", label: "路线" },
        { id: "editor-circle", label: "地点" },
      ],
    },
    legend: {
      targets: {
        "editor-fill": "区域", "editor-line": "路线",
        "editor-circle": "地点",
      },
    },
    temporal: {
      interval: 1200,
      frames: [
        { title: "第 1 帧：区域", layers: [
          { id: "editor-fill", type: "fill", source: EDIT_SOURCE,
            paint: { "fill-opacity": 0.45 } },
        ] },
        { title: "第 2 帧：路线/地点", layers: [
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
    daynight: {
      lightStyle: "/basemap/style.json",
      darkStyle: "/basemap/style-dark.json",
    },
    "route-card": {
      planRoute: async (
        from: [number, number], to: [number, number],
      ) => {
        if (!editorRouteNetworkId) {
          const network = await client.createRoadNetwork({
            name: `陆家嘴演示路网-${new Date().toISOString().slice(0, 19)}`,
            source: "editor：陆家嘴真实道路走向少量 LineString，非导航数据",
            geojson: {
              type: "FeatureCollection",
              features: [{
                type: "Feature",
                geometry: { type: "LineString", coordinates: ring },
                properties: { name: "陆家嘴环路（演示路网）" },
              }, {
                type: "Feature",
                geometry: {
                  type: "LineString",
                  coordinates: [[121.4940, 31.2390], [121.5010, 31.2365],
                    [121.5035, 31.2320]],
                },
                properties: { name: "世纪大道（演示段）" },
              }],
            } as never,
          });
          editorRouteNetworkId = network.id;
        }
        const route = await atlas.planRoute({
          networkId: editorRouteNetworkId, from, to,
        });
        return {
          distanceMeters: route.distanceMeters ?? 0,
          durationSeconds: route.durationSeconds ?? 0,
          geometry: route.result.geometry as
            { type: string; coordinates: [number, number][] },
        };
      },
    },
  };
  const checklist = mountToolChecklist(
    atlas, $("tool-checklist"), {
      storageKey: "atlasforge.editor.tools.checked",
      optionsFor: (id) => toolOptions[id] ?? {},
      onLog: toolsLog,
    });
  void checklist.restore();

  // ---------- 弹出层交互：地图浮动 dock ----------
  // 点 dock -> 对应分组以玻璃浮动面板弹出在卡内操作 -> 关闭回
  // 地图；保存为 dock 直达动作。侧栏不再是唯一操作面。
  const editorMain = document.querySelector("main")!;
  const dock = document.createElement("nav");
  dock.className = "ux-dock";
  dock.dataset.testid = "editor-dock";
  dock.setAttribute("aria-label", "编辑工具");
  const DOCK_GROUPS: [string, string, string][] = [
    ["layers", "layers", "图层"],
    ["draw", "pen", "绘制"],
    ["properties", "list", "属性"],
    ["publish", "publish", "发布"],
    ["plugins", "puzzle", "工具"],
  ];
  dock.innerHTML =
    DOCK_GROUPS.map(([group, icon, label]) =>
      `<button type="button" data-dock-group="${group}" aria-pressed="false">${uxIcon(icon)}${label}</button>`).join("") +
    `<span class="ux-dock-sep"></span>` +
    `<button type="button" data-dock="save">${uxIcon("save")}保存</button>` +
    `<button type="button" data-dock="close" aria-pressed="false">${uxIcon("close")}收起</button>`;
  editorMain.appendChild(dock);
  const sidebarEl = $("sidebar");
  const openGroupPopover = (group: string): void => {
    sidebarEl.classList.add("popover-open", "open");
    document.querySelectorAll<HTMLElement>("section.group")
      .forEach((section) => {
        const on = section.dataset.group === group ||
          (group === "plugins" && section.dataset.group === "plugins");
        if (on) section.classList.add("open");
      });
    const target = group === "plugins"
      ? document.getElementById("tool-checklist")
      : document.querySelector(`section.group[data-group="${group}"]`);
    target?.scrollIntoView({ block: "start" });
    dock.querySelectorAll<HTMLButtonElement>("[data-dock-group]")
      .forEach((btn) => {
        const on = btn.dataset.dockGroup === group;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", String(on));
      });
    setStatus(`已弹出「${group}」面板，操作完点收起回地图`);
  };
  dock.querySelectorAll<HTMLButtonElement>("[data-dock-group]")
    .forEach((btn) => btn.addEventListener("click", () =>
      openGroupPopover(btn.dataset.dockGroup!)));
  dock.querySelector("[data-dock='save']")!
    .addEventListener("click", () => {
      ($("btn-save-features") as HTMLButtonElement).click();
    });
  dock.querySelector("[data-dock='close']")!
    .addEventListener("click", () => {
      sidebarEl.classList.remove("popover-open", "open");
      dock.querySelectorAll("[data-dock-group]").forEach((btn) => {
        btn.classList.remove("active");
        btn.setAttribute("aria-pressed", "false");
      });
      setStatus("面板已收起，点底部工具可再次弹出");
    });
  $("btn-sidebar-close").addEventListener("click", () =>
    sidebarEl.classList.remove("popover-open"));


  $("btn-fly-huangshan").addEventListener("click", () => {
    atlas.map.flyTo({ center: [118.169, 30.107], zoom: 12.5, duration: 1200 });
    closeDrawerOnMobile();
    toolsLog("已飞到黄山，勾选「高程查询」后点击地图查海拔");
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
      toolsLog("绘制完成但还没选图层：内容未转入，请先选图层再绘制");
      return;
    }
    const kind = currentLayer.geometryType ?? "mixed";
    const geomKind = geometryKind(feature.geometry);
    if (kind !== "mixed" && kind !== geomKind) {
      toolsLog("绘制的形状和当前图层对不上，内容未转入");
      return;
    }
    const { mode: _mode, ...props } = feature.properties ?? {};
    addFeature(feature.geometry, props);
    const drawApi = atlas.tools.api<{
      removeFeatures: (ids: string[]) => void;
    }>("draw");
    drawApi?.removeFeatures([data.id]);
    toolsLog("绘制内容已转入当前图层（还没保存，点底部「保存」写入服务器）");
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
  setStatus(accessKey
    ? "地图已就绪，正在用保存的密钥连接…"
    : "地图已就绪，先填访问密钥连接服务。");

  initSidebar();
  // 密钥
  const keyInput = $("access-key") as HTMLInputElement;
  keyInput.value = accessKey;
  if (accessKey) {
    setConn("idle", "已保存密钥，连接确认中…");
  } else {
    setConn("idle", "还没连接");
    ($("conn-details") as HTMLDetailsElement).open = true;
  }
  const btnView3d = $("btn-view-3d") as HTMLButtonElement;
  btnView3d.addEventListener("click", () => {
    void (async () => {
      const target = atlas.getViewMode() === "3d" ? "2d" : "3d";
      btnView3d.disabled = true;
      try {
        await atlas.setViewMode(target);
        btnView3d.innerHTML = uxIcon("cube") +
          (target === "3d" ? "切换回平面" : "切换到三维");
        btnView3d.classList.toggle("active", target === "3d");
        btnView3d.setAttribute("aria-pressed", String(target === "3d"));
        if (target === "3d") {
          const bm = atlas.getCesiumBasemapState();
          setStatus(bm?.enabled
            ? "已切换到三维，地面是本站离线底图（陆家嘴范围），绘制请切回平面"
            : "已切换到三维，绘制请切回平面");
        } else {
          setStatus("已切换回平面地图，可以继续绘制");
        }
      } catch (error) {
        setStatus(`三维切换失败（保持平面）：${error instanceof Error ? error.message : String(error)}`, true);
      } finally {
        btnView3d.disabled = false;
      }
    })();
  });
  $("btn-save-key").addEventListener("click", () => {
    accessKey = keyInput.value.trim();
    if (accessKey) localStorage.setItem(KEY_STORAGE, accessKey);
    else localStorage.removeItem(KEY_STORAGE);
    client = new AtlasClient({ baseUrl: "", accessKey: accessKey || undefined });
    atlas.setAccessKey(accessKey || undefined);
    setConn("idle", accessKey ? "已保存密钥，连接确认中…" : "还没连接");
    setStatus(accessKey ? "密钥已保存，正在连接…" : "密钥已清除");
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
    setConn("idle", "还没连接");
    setStatus("密钥已清除");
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
    if (!selectedAssetId) { setStatus("先在列表里选中一个图标或模型", true); return; }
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
    setStatus("已用地图中心作为地点位置");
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
  updateNextBar();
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
  showBanner(`编辑器打开失败，请刷新重试（${describeError(error)}）`);
  setStatus(`打开失败：${describeError(error)}`, true);
});
