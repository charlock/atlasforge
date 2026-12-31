/**
 * AtlasForge demo 入口（第 0 期）。
 * 底图：同源 /basemap/style.json（协调者流水线供给）；缺失时明示降级
 * 为空底图，对象层/点选/框选/事件仍可完整演示，不假报底图正常。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import { AtlasMap, ATLAS_MAP_CSS } from "@atlasforge/web";
import { AtlasClient, type Scene, type SelectedFeature } from "@atlasforge/core";

// 构建期注入的带内容哈希指纹的 Worker 文件名（防浏览器/CF 缓存旧版）
declare const __ATLAS_WORKER_FILE__: string;

const styleEl = document.createElement("style");
styleEl.textContent = ATLAS_MAP_CSS;
document.head.appendChild(styleEl);

const banner = document.getElementById("banner")!;
const resultsEl = document.getElementById("results")!;
const logEl = document.getElementById("log")!;

function showBanner(message: string): void {
  banner.textContent = message;
  banner.classList.add("show");
}
function log(message: string): void {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  logEl.textContent += `[${time}] ${message}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}
function showResults(title: string, features: SelectedFeature[]): void {
  if (features.length === 0) {
    resultsEl.innerHTML = `<span class="empty">${title}：未命中任何对象</span>`;
    return;
  }
  const items = features.map((f) =>
    `<li><strong>${escapeHtml(f.label ?? f.id)}</strong>（${escapeHtml(f.type)} · ${escapeHtml(f.id)}）</li>`,
  ).join("");
  resultsEl.innerHTML = `<div>${title}：命中 ${features.length} 个</div><ul style="margin:4px 0;padding-left:18px">${items}</ul>`;
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/** 陆家嘴示例场景：地标近似坐标（WGS84），标注/路径/区域/model 各一类。 */
const demoScene: Scene = {
  sceneVersion: "1.0",
  crs: "WGS84",
  basemap: { id: "lujiazui-sample", version: "2026.12", style: "default@1" },
  camera: { center: [121.5005, 31.2365], zoom: 14.5, pitch: 0, bearing: 0 },
  bookmarks: [
    { name: "陆家嘴全景", center: [121.5005, 31.2365], zoom: 14.5 },
    { name: "东方明珠", center: [121.4998, 31.2397], zoom: 16 },
  ],
  objects: [
    { id: "oriental-pearl", type: "marker", position: [121.4998, 31.2397],
      label: "东方明珠", style: { color: "#dc2626" },
      properties: { category: "landmark" } },
    { id: "shanghai-tower", type: "marker", position: [121.5016, 31.2335],
      label: "上海中心大厦", style: { color: "#2563eb" },
      properties: { category: "landmark" } },
    { id: "jin-mao", type: "marker", position: [121.5007, 31.2353],
      label: "金茂大厦", style: { color: "#059669" },
      properties: { category: "landmark" } },
    { id: "swfc", type: "marker", position: [121.5012, 31.2344],
      label: "环球金融中心", style: { color: "#7c3aed" },
      properties: { category: "landmark" } },
    { id: "lujiazui-ring", type: "path", label: "陆家嘴环路（示意）",
      style: { color: "#d97706", width: 4 },
      coordinates: [
        [121.4965, 31.2415], [121.5005, 31.2425], [121.5045, 31.2405],
        [121.5055, 31.2360], [121.5035, 31.2320], [121.4990, 31.2310],
        [121.4955, 31.2340], [121.4965, 31.2415],
      ] },
    { id: "core-zone", type: "area", label: "陆家嘴核心区（示意）",
      style: { color: "#2563eb", fillColor: "#2563eb", fillOpacity: 0.18, width: 2 },
      coordinates: [[
        [121.4970, 31.2410], [121.5035, 31.2400], [121.5040, 31.2335],
        [121.5000, 31.2315], [121.4965, 31.2345], [121.4970, 31.2410],
      ]] },
    { id: "demo-model", type: "model", asset: "gltf/demo-tower@1",
      position: [121.5025, 31.2375], label: "示例模型（第 1/3 期渲染）", heading: 45 },
  ],
};

const params = new URLSearchParams(window.location.search);
const accessKey = params.get("access_key") ?? undefined;
const basemapStyleUrl = params.get("style") ?? "/basemap/style.json";

async function probeBasemap(url: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, { method: "GET" });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json && typeof json === "object" && "version" in json
      ? json as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  log(`探测同源底图样式：${basemapStyleUrl}`);
  const basemapStyle = await probeBasemap(basemapStyleUrl);
  const basemapOk = basemapStyle !== null;
  if (!basemapOk) {
    showBanner(
      `底图样式 ${basemapStyleUrl} 不可用（流水线未供给或服务未启动），` +
      "已降级为空底图：对象层、点选、框选、事件仍可演示。");
    log("底图缺失，明示降级为空底图（对象层继续）");
  } else {
    log("底图样式可用，加载同源底图");
    // 样例包未含 glyph 字体时 style 无 glyphs 字段：标注文字降级明示，
    // 不指向不存在的字体文件（几何图层与对象层不受影响）。
    if (!("glyphs" in basemapStyle)) {
      showBanner("标注文字降级：样例底图包未含 glyph 字体，道路名/地名/POI 文字不显示；几何底图与对象层正常。");
      log("glyphs 缺失（样例包已知降级）：标注文字不显示，几何图层不受影响");
    }
  }

  const atlas = new AtlasMap({
    container: "map",
    style: basemapOk
      ? basemapStyleUrl
      : {
          version: 8,
          sources: {},
          layers: [{ id: "bg", type: "background",
                     paint: { "background-color": "#e8edf2" } }],
        } as never,
    accessKey,
    apiBase: window.location.origin,
    workerUrl: new URL(`./${__ATLAS_WORKER_FILE__}`, import.meta.url).href,
    center: demoScene.camera!.center,
    zoom: demoScene.camera!.zoom,
    attribution: "© OpenStreetMap contributors",
    onError: (error) => {
      log(`map:error kind=${error.kind} degraded=${error.degraded} ${error.message}`);
      if (error.degraded) showBanner(`降级运行：${error.message}`);
    },
  });

  // 中间件审计（设计第 13 章）：记录全部事件，不拦截不改写
  atlas.use(({ type, payload }) => {
    log(`中间件审计 ${type} ${summarize(type, payload)}`);
  });

  atlas.on("map:load", ({ degraded }) =>
    log(`map:load degraded=${degraded}`));
  atlas.on("scene:load", ({ skippedObjectIds }) =>
    log(`scene:load 跳过未知类型对象：${skippedObjectIds.join(",") || "无"}`));
  atlas.on("feature:click", ({ lngLat, features }) => {
    log(`feature:click @ [${lngLat[0].toFixed(5)}, ${lngLat[1].toFixed(5)}] 命中 ${features.length} 个`);
    showResults("点选", features);
  });
  atlas.on("boxselect", ({ bbox, features, mode }) => {
    log(`boxselect mode=${mode} bbox=[${bbox.map((n) => n.toFixed(5)).join(", ")}] 命中 ${features.length} 个`);
    showResults("框选", features);
  });
  atlas.on("selection:change", ({ selectedIds }) =>
    log(`selection:change [${selectedIds.join(", ")}]`));
  atlas.on("layer:load", (p) =>
    log(`layer:load ${p.layerId} source=${p.source} features=${p.featureCount}` +
      `${p.snapshotVersion !== undefined ? ` snapshot=v${p.snapshotVersion}` : ""}` +
      `${p.truncated ? "（已截断）" : ""}`));
  atlas.on("snapshot:change", (p) =>
    log(`snapshot:change ${p.snapshotId} v${p.version}`));
  atlas.on("aggregate:load", (p) =>
    log(`aggregate:load ${p.method} total=${p.totalFeatures} clusters=${p.clusterCount}`));

  const added = atlas.addScene(demoScene);
  log(`Scene 对象已加入：${added.addedIds.join(", ")}`);
  for (const skipped of added.skipped) {
    log(`明示跳过 ${skipped.id}：${skipped.reason}`);
  }

  const state = await atlas.ready();
  log(`地图就绪：basemap=${state.basemap} worker=${state.worker}`);

  // 交互按钮
  const btnBox = document.getElementById("btn-box") as HTMLButtonElement;
  const chkAppend = document.getElementById("chk-append") as HTMLInputElement;
  const chkInvert = document.getElementById("chk-invert") as HTMLInputElement;
  const applyBoxMode = () => {
    if (!atlas.isBoxSelectEnabled()) return;
    atlas.enableBoxSelect({
      mode: chkInvert.checked ? "invert" : chkAppend.checked ? "append" : "replace",
    });
  };
  btnBox.addEventListener("click", () => {
    if (atlas.isBoxSelectEnabled()) {
      atlas.disableBoxSelect();
      btnBox.classList.remove("active");
      btnBox.textContent = "框选模式";
      log("框选模式关闭");
    } else {
      atlas.enableBoxSelect({
        mode: chkInvert.checked ? "invert" : chkAppend.checked ? "append" : "replace",
      });
      btnBox.classList.add("active");
      btnBox.textContent = "框选中（拖拽画框）";
      log("框选模式开启：拖拽画框");
    }
  });
  chkAppend.addEventListener("change", applyBoxMode);
  chkInvert.addEventListener("change", applyBoxMode);
  document.getElementById("btn-clear")!.addEventListener("click", () => {
    atlas.clearSelection();
    showResults("清除选择", []);
  });
  // 第 1 期图层演示：填 key 后加载图层/聚合/快照切换（真实 API）
  const layerKeyInput = document.getElementById("layer-key") as HTMLInputElement;
  const layerIdInput = document.getElementById("layer-id") as HTMLInputElement;
  const snapshotIdInput = document.getElementById("snapshot-id") as HTMLInputElement;
  const chkCluster = document.getElementById("chk-cluster") as HTMLInputElement;
  layerKeyInput.value = accessKey ??
    localStorage.getItem("atlasforge.editor.accessKey") ?? "";
  let loadedLayerId = "";
  let layerVisible = true;
  const applyKey = () => atlas.setAccessKey(layerKeyInput.value.trim() || undefined);
  document.getElementById("btn-load-layer")!.addEventListener("click", async () => {
    const layerId = layerIdInput.value.trim();
    if (!layerId) { log("图层演示：请填写图层 id"); return; }
    applyKey();
    try {
      const result = await atlas.loadLayer(layerId, { cluster: chkCluster.checked });
      loadedLayerId = layerId;
      layerVisible = true;
      log(`图层已加载：${result.featureCount} 要素${result.truncated ? "（分页截断，明示）" : ""}`);
    } catch (error) {
      log(`图层加载失败（明示）：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  document.getElementById("btn-toggle-layer")!.addEventListener("click", () => {
    if (!loadedLayerId) { log("图层演示：尚未加载图层"); return; }
    layerVisible = !layerVisible;
    atlas.setLayerVisibility(loadedLayerId, layerVisible);
    log(`图层 ${loadedLayerId} ${layerVisible ? "显示" : "隐藏"}`);
  });
  document.getElementById("btn-aggregate")!.addEventListener("click", async () => {
    const layerId = layerIdInput.value.trim() || loadedLayerId;
    if (!layerId) { log("图层演示：请填写图层 id"); return; }
    applyKey();
    try {
      const result = await atlas.loadAggregate({
        layerId, method: "grid", cellSizeMeters: 200,
      });
      log(`后端聚合：共 ${result.totalFeatures} 要素，${result.clusters.length} 聚类` +
        `${result.note ? `，口径：${result.note}` : "（仅展示）"}`);
    } catch (error) {
      log(`聚合失败（明示）：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  document.getElementById("btn-switch-snapshot")!.addEventListener("click", async () => {
    const snapshotId = snapshotIdInput.value.trim();
    if (!snapshotId) { log("图层演示：请填写快照 id"); return; }
    applyKey();
    try {
      const result = loadedLayerId
        ? await atlas.switchSnapshot(loadedLayerId, snapshotId)
        : await atlas.loadSnapshot(snapshotId);
      loadedLayerId = result.layerId;
      layerIdInput.value = result.layerId;
      log(`已切换快照 v${result.snapshotVersion}：${result.featureCount} 要素`);
    } catch (error) {
      log(`快照切换失败（明示）：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  document.getElementById("btn-api")!.addEventListener("click", async () => {
    const client = new AtlasClient({ baseUrl: "", accessKey, retries: 1 });
    try {
      const basemaps = await client.getBasemaps();
      log(`API /api/v1/basemaps 返回 ${Array.isArray(basemaps) ? basemaps.length : "?"} 条：${JSON.stringify(basemaps).slice(0, 300)}`);
    } catch (error) {
      log(`API 查询失败（明示，不假装成功）：${error instanceof Error ? error.message : String(error)}`);
    }
  });
}

function summarize(type: string, payload: unknown): string {
  if (type === "feature:click" || type === "boxselect") {
    const p = payload as { features: SelectedFeature[] };
    return `features=[${p.features.map((f) => f.id).join(",")}]`;
  }
  return "";
}

main().catch((error) => {
  showBanner(`演示初始化失败：${error instanceof Error ? error.message : String(error)}`);
  log(`初始化失败：${error instanceof Error ? error.stack ?? error.message : String(error)}`);
});
