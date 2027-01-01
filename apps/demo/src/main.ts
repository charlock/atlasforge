/**
 * AtlasForge demo 入口（第 0 期）。
 * 底图：同源 /basemap/style.json（协调者流水线供给）；缺失时明示降级
 * 为空底图，对象层/点选/框选/事件仍可完整演示，不假报底图正常。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AtlasMap, ATLAS_MAP_CSS, TOOL_CHECKLIST_CSS, loadRasterLayer,
  loadTerrainLayer, mountToolChecklist,
  removeRasterLayer, type RasterMapLike,
} from "@atlasforge/web";
import {
  AtlasApiError, AtlasClient, samplePropertiesForFields,
  type AtlasFeature, type LngLat, type Scene, type SelectedFeature,
  type TrackPosition,
} from "@atlasforge/core";

// 构建期注入的带内容哈希指纹的 Worker 文件名（防浏览器/CF 缓存旧版）
declare const __ATLAS_WORKER_FILE__: string;

const styleEl = document.createElement("style");
styleEl.textContent = ATLAS_MAP_CSS + TOOL_CHECKLIST_CSS;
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
  basemap: { id: "lujiazui-2027.01.01", version: "2027.01.01", style: "default@1" },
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
      position: [121.5025, 31.2375], label: "示例塔楼模型（3D 渲染）", heading: 45, scale: 1 },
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
    } else {
      // 第 3 期 glyph 生产字体已供给：不显示降级横幅，标注文字正常渲染
      log(`glyphs 已供给（${String(basemapStyle.glyphs)}）：标注文字正常渲染`);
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
    // 第 3 期 Cesium：静态资源与样例资产全部同源（demo 构建拷贝）
    cesium: {
      baseUrl: new URL("./cesium/", window.location.href).href,
      modelBaseUrl: new URL("./3d/models/", window.location.href).href,
      // 黄山真地形：同源 quantized-mesh（pipeline/make_terrain.py 由
      // terrarium DEM 反解生成）；真实高程仅在 DEM bbox 内，范围外
      // 羽化过渡至椭球，加载失败降级椭球并明示。
      terrainUrl: "/terrain/huangshan/",
      terrainBounds: [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
      terrainCredit: "Terrain: AWS Terrain Tiles / SRTM",
      // hillshade 同源叠加增强起伏明暗（与顶点法线光照双保险）：
      // 限定 DEM bbox + z10–13，范围外不请求、保持透明；alpha 0.65
      // 让纯色地表与阴影灰度混合。无影像底图口径不变（非卫星影像）。
      imageryUrlTemplate:
        "/textures/huangshan-dem-hillshade/{z}/{x}/{y}.png?v=20270102",
      imageryRectangle:
        [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
      imageryMinimumLevel: 10,
      imageryMaximumLevel: 13,
      imageryAlpha: 0.65,
      imageryCredit: "Hillshade: AWS Terrain Tiles / SRTM",
      // 固定西北光（与 hillshade 方位 315°/高度 45° 一致）：避免
      // SunLight 按真实时钟夜间把真地形打黑、起伏不可见。
      fixedLight: { center: [118.169, 30.107], azimuthDeg: 315, altitudeDeg: 45 },
    },
    onViewModeChange: (mode) => log(`视图切换：${mode}`),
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

  // 交互工具插件（独立插拔）：逐个开关、全部停用、故障隔离演示
  const toolsLogEl = document.getElementById("tools-log")!;
  const toolsLog = (message: string) => {
    toolsLogEl.textContent += `\n${message}`;
    toolsLogEl.scrollTop = toolsLogEl.scrollHeight;
    log(message);
  };
  const ring = (demoScene.objects.find((o) => o.type === "path") as
    { coordinates?: [number, number][] } | undefined)?.coordinates ?? [];
  const toolOptions: Record<string, Record<string, unknown>> = {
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
    compare: { leftLabel: "当前底图", rightLabel: "对比底图（同源）" },
    "layers-control": {
      layers: [
        { id: "atlas-area-fill", label: "核心区填充" },
        { id: "atlas-area-line", label: "核心区边界" },
        { id: "atlas-path-line", label: "陆家嘴环路" },
      ],
    },
    legend: {
      targets: {
        "atlas-area-fill": "核心区",
        "atlas-path-line": "环路",
      },
    },
    temporal: {
      interval: 1200,
      frames: [
        { title: "第 1 帧：核心区", layers: [
          { id: "atlas-area-fill", type: "fill", source: "atlas-scene-objects",
            paint: { "fill-opacity": 0.35 } },
        ] },
        { title: "第 2 帧：环路", layers: [
          { id: "atlas-path-line", type: "line", source: "atlas-scene-objects",
            paint: { "line-opacity": 1 } },
        ] },
        { title: "第 3 帧：全部", layers: [
          { id: "atlas-area-fill", type: "fill", source: "atlas-scene-objects",
            paint: { "fill-opacity": 0.35 } },
          { id: "atlas-path-line", type: "line", source: "atlas-scene-objects",
            paint: { "line-opacity": 1 } },
        ] },
      ],
    },
  };
  const checklist = mountToolChecklist(
    atlas, document.getElementById("tool-checklist")!, {
      storageKey: "atlasforge.demo.tools.checked",
      optionsFor: (id) => toolOptions[id] ?? {},
      onLog: toolsLog,
    });
  atlas.on("tool:event", ({ id, event, payload }) => {
    toolsLog(`tool:event ${id}:${event} ${JSON.stringify(payload)?.slice(0, 160) ?? ""}`);
  });
  // 刷新恢复上次勾选（逐个激活，失败行内明示）
  void checklist.restore();
  document.getElementById("btn-tool-fail")!.addEventListener("click", () => {
    void (async () => {
      if (!atlas.tools.get("fail-demo")) {
        atlas.tools.register({
          manifest: {
            id: "fail-demo", name: "故障模拟", version: "0.0.0",
            dependencies: [], origin: "builtin",
          },
          load: async () => { throw new Error("模拟 chunk 加载失败"); },
        });
      }
      const status = await atlas.tools.enable("fail-demo");
      toolsLog(`故障模拟 -> ${status.state}（${status.error ?? ""}），其余工具与地图不受影响`);
    })();
  });

  // 第 3 期三维演示：2D/3D 切换 + 3D Tiles 样例 + glTF Scene 模型
  const p3LogEl = document.getElementById("p3-log")!;
  const p3Log = (message: string) => {
    p3LogEl.textContent += `\n${message}`;
    p3LogEl.scrollTop = p3LogEl.scrollHeight;
    log(message);
  };
  const btnView3d = document.getElementById("btn-view-3d") as HTMLButtonElement;
  btnView3d.addEventListener("click", () => {
    void (async () => {
      const target = atlas.getViewMode() === "3d" ? "2d" : "3d";
      btnView3d.disabled = true;
      try {
        const started = performance.now();
        await atlas.setViewMode(target);
        btnView3d.textContent = target === "3d" ? "切换回 2D" : "切换到 3D";
        btnView3d.classList.toggle("active", target === "3d");
        p3Log(`已切换到 ${target}（${Math.round(performance.now() - started)}ms，` +
          "相机中心/朝向/俯仰近似同步，Scene 对象双引擎共用）");
        if (target === "3d") p3Log(atlas.getTerrainState().note);
      } catch (error) {
        p3Log(`三维切换失败（保持 2D）：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        btnView3d.disabled = false;
      }
    })();
  });
  document.getElementById("btn-tiles3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.textContent = "切换回 2D";
        btnView3d.classList.add("active");
        const url = new URL(
          "./3d/3dtiles/lujiazui-sample/tileset.json",
          window.location.href).href;
        const info = await atlas.load3DTiles(url);
        p3Log(`3D Tiles 样例已加载：${url} 包围球半径 ` +
          `${info.boundingSphereRadiusMeters?.toFixed(0) ?? "?"}m（陆家嘴地标体块，示意几何）`);
      } catch (error) {
        p3Log(`3D Tiles 加载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
  document.getElementById("btn-fly-3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.textContent = "切换回 2D";
        btnView3d.classList.add("active");
        atlas.getCesiumView()?.flyToCenter([121.5005, 31.2365], 2600, -42);
        p3Log("三维相机飞到陆家嘴（range 2600m，俯仰 -42°；陆家嘴在黄山 DEM 范围外，为椭球高程）");
      } catch (error) {
        p3Log(`三维飞行失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
  document.getElementById("btn-fly-terrain-3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.textContent = "切换回 2D";
        btnView3d.classList.add("active");
        const state = await atlas.setCesiumTerrain({
          terrainUrl: "/terrain/huangshan/",
          terrainBounds: [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
          terrainCredit: "Terrain: AWS Terrain Tiles / SRTM",
        });
        p3Log(state.note);
        // 低俯仰 -25° 见地平线与山体剪影（-38°/14000m 时地面填满
        // 画面、无剪影）；range 10000m 覆盖 DEM bbox 约 8.7km 宽。
        atlas.getCesiumView()?.flyToCenter([118.169, 30.107], 10000, -25);
        p3Log(state.terrain === "quantized-mesh"
          ? "三维相机飞到黄山（range 10000m，俯仰 -25°），应见真实起伏明暗与山体剪影（顶点法线光照 + hillshade 叠加；DEM 高程约 285–1817m，SRTM 约 30m 分辨率）"
          : "地形已降级椭球，飞到黄山位置但无真实起伏（见上方降级原因）");
      } catch (error) {
        p3Log(`真地形飞行失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });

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

  // ---------- 第 2 期演示 ----------
  const p2LogEl = document.getElementById("p2-log")!;
  let p2LogStarted = false;
  const p2log = (message: string): void => {
    if (!p2LogStarted) { p2LogEl.textContent = ""; p2LogStarted = true; }
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    p2LogEl.textContent += `[${time}] ${message}\n`;
    p2LogEl.scrollTop = p2LogEl.scrollHeight;
    log(`[第2期] ${message}`);
  };
  const p2Error = (label: string, error: unknown): void => {
    const detail = error instanceof AtlasApiError
      ? `API ${error.status} ${error.code}：${error.message}` +
        (error.status === 401 ? "（无 key 或 key 无效）"
          : error.status === 403 ? "（scope 不足）" : "")
      : error instanceof Error ? error.message : String(error);
    p2log(`${label}失败（明示）：${detail}`);
  };
  const p2KeyInput = document.getElementById("p2-key") as HTMLInputElement;
  p2KeyInput.value = layerKeyInput.value;
  const applyP2Key = (): boolean => {
    const key = p2KeyInput.value.trim();
    layerKeyInput.value = key;
    atlas.setAccessKey(key || undefined);
    if (!key) {
      p2log("未填 access_key：第 2 期接口默认拒绝，请先填写（需 topology:run 等 scope）");
      return false;
    }
    return true;
  };
  p2KeyInput.addEventListener("change", () => { applyP2Key(); });

  const coreZoneGeometry = {
    type: "Polygon" as const,
    coordinates: [[
      [121.4970, 31.2410], [121.5035, 31.2400], [121.5040, 31.2335],
      [121.5000, 31.2315], [121.4965, 31.2345], [121.4970, 31.2410],
    ]],
  };
  const pearl: LngLat = [121.4998, 31.2397];

  const runP2 = async (
    btnId: string, label: string, fn: () => Promise<void>,
  ): Promise<void> => {
    const btn = document.getElementById(btnId) as HTMLButtonElement;
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      await fn();
    } catch (error) {
      p2Error(label, error);
    } finally {
      btn.disabled = false;
    }
  };

  // 拓扑：contains / buffer / nearest
  document.getElementById("p2-topology-btn")!.addEventListener("click", () =>
    void runP2("p2-topology-btn", "拓扑演示", async () => {
      if (!applyP2Key()) return;
      const contains = await atlas.queryTopologyContains(pearl, coreZoneGeometry);
      p2log(`contains：东方明珠在核心区（示意）内 = ${contains.result}` +
        `（engine=${contains.engine ?? "?"}${contains.note ? `，note=${contains.note}` : ""}）`);
      const buffer = await atlas.topologyBuffer(
        { a: pearl, distanceMeters: 300 });
      p2log(`buffer：东方明珠 300m 缓冲已绘制（engine=${buffer.engine ?? "?"}` +
        `${buffer.note ? `，note=${buffer.note}` : ""}）`);
      const landmarks: AtlasFeature[] = demoScene.objects
        .filter((o) => o.type === "marker")
        .map((o) => ({
          type: "Feature" as const,
          id: o.id,
          geometry: {
            type: "Point",
            coordinates: (o as { position: LngLat }).position,
          },
          properties: { name: o.label ?? o.id },
        }));
      const nearest = await atlas.topologyNearest({
        point: [121.5010, 31.2365], features: landmarks, limit: 3,
      });
      const nearestText = nearest.result.features.map((f) =>
        `${String(f.properties?.name ?? f.id)} ` +
        `${Math.round(Number(f.properties?._distanceMeters ?? NaN))}m`,
      ).join("、");
      p2log(`nearest（自陆家嘴环路中心）：${nearestText || "无结果"}` +
        `（engine=${nearest.engine ?? "?"}${nearest.note ? `，note=${nearest.note}` : ""}）`);
    }));

  // 路网导入（陆家嘴真实道路走向的少量 LineString，演示路网非导航数据）
  // 节点坐标共享保证连通：环路 N1..N7 + 中心 C（世纪大道/银城中路/花园石桥路交汇近似）
  const N1: LngLat = [121.4965, 31.2415];
  const N2: LngLat = [121.5005, 31.2425];
  const N3: LngLat = [121.5045, 31.2405];
  const N4: LngLat = [121.5055, 31.2360];
  const N5: LngLat = [121.5035, 31.2320];
  const N6: LngLat = [121.4990, 31.2310];
  const N7: LngLat = [121.4955, 31.2340];
  const C: LngLat = [121.5010, 31.2365];
  const roadLine = (name: string, coords: LngLat[]): AtlasFeature => ({
    type: "Feature",
    geometry: { type: "LineString", coordinates: coords },
    properties: { name },
  });
  const demoRoadNetwork = {
    type: "FeatureCollection" as const,
    features: [
      roadLine("陆家嘴环路（北段）", [N1, N2]),
      roadLine("陆家嘴环路（东北段）", [N2, N3]),
      roadLine("陆家嘴环路（东段）", [N3, N4]),
      roadLine("陆家嘴环路（东南段）", [N4, N5]),
      roadLine("陆家嘴环路（南段）", [N5, N6]),
      roadLine("陆家嘴环路（西南段）", [N6, N7]),
      roadLine("陆家嘴环路（西段）", [N7, N1]),
      roadLine("世纪大道（演示段）", [[121.4940, 31.2390], C, N5]),
      roadLine("银城中路（演示段）",
        [[121.5020, 31.2418], C, [121.5028, 31.2318]]),
      roadLine("花园石桥路（演示段）", [N7, [121.4985, 31.2355], C, N4]),
    ],
  };
  document.getElementById("p2-route-btn")!.addEventListener("click", () =>
    void runP2("p2-route-btn", "路网/路径演示", async () => {
      if (!applyP2Key()) return;
      const client = atlas.getClient();
      const network = await client.createRoadNetwork({
        name: `陆家嘴演示路网-${new Date().toISOString().slice(0, 19)}`,
        source: "demo：陆家嘴真实道路走向少量 LineString，非导航数据",
        geojson: demoRoadNetwork,
      });
      p2log(`路网已导入 id=${network.id}：边 ${network.edgeCount ?? "?"}、` +
        `节点 ${network.nodeCount ?? "?"}、连通分量 ${network.componentCount ?? "?"}、` +
        `孤立边 ${network.isolatedEdgeCount ?? "?"}（演示路网，非导航数据）`);
      const route = await atlas.planRoute({
        networkId: network.id,
        from: [121.4968, 31.2412],
        to: [121.5033, 31.2322],
      });
      p2log(`route：距离 ${route.distanceMeters !== undefined ? `${Math.round(route.distanceMeters)}m` : "?"}` +
        `、时长 ${route.durationSeconds !== undefined ? `${Math.round(route.durationSeconds)}s` : "?"}` +
        `（engine=${route.engine ?? "?"}${route.note ? `，note=${route.note}` : ""}）`);
      const iso = await atlas.isochrone({
        networkId: network.id, from: C, maxMinutes: 5,
      });
      p2log(`isochrone：中心 5 分钟可达边 ${iso.reachableEdgeCount ?? "?"} 条` +
        `（engine=${iso.engine ?? "?"}${iso.note ? `，note=${iso.note}` : ""}）`);
    }));

  // 围栏 + 轨迹（轨迹穿越围栏产生进出事件，含一个 gap）
  let p2GeofenceId = "";
  let p2Subscribed = false;
  const ensureGeofence = async (): Promise<string> => {
    if (p2GeofenceId) return p2GeofenceId;
    const client = atlas.getClient();
    const fence = await client.createGeofence({
      id: `demo-core-zone-${Date.now()}`,
      name: "陆家嘴核心区围栏（演示）",
      geometry: coreZoneGeometry,
      hysteresisMeters: 10,
      minDwellSeconds: 60,
      enabled: true,
    });
    p2GeofenceId = fence.id;
    p2log(`围栏已创建 id=${fence.id}（滞回 ${fence.hysteresisMeters ?? 10}m、` +
      `最小停留 ${fence.minDwellSeconds ?? 60}s、enabled=${fence.enabled !== false}）`);
    await atlas.loadGeofences();
    return p2GeofenceId;
  };
  const subscribeP2Events = (): void => {
    if (p2Subscribed) return;
    p2Subscribed = true;
    atlas.subscribeGeofenceEvents(undefined, (event) => {
      p2log(`SSE 事件 kind=${event.kind ?? event.type ?? "?"}` +
        ` geofence=${event.geofenceId ?? "-"} track=${event.trackId ?? "-"}` +
        ` at=${event.at ?? "-"}${event.uncertain ? "（uncertain：gap 内无法判定）" : ""}`);
    });
    p2log("已订阅 SSE 事件流 /events/stream（围栏进出/停留/不确定实时推送）");
  };
  document.getElementById("p2-geofence-btn")!.addEventListener("click", () =>
    void runP2("p2-geofence-btn", "围栏演示", async () => {
      if (!applyP2Key()) return;
      const geofenceId = await ensureGeofence();
      subscribeP2Events();
      const events = await atlas.getClient().listEvents({ geofenceId });
      p2log(`围栏历史事件 ${events.length} 条` +
        (events.length === 0
          ? "（尚无轨迹穿越，点「上报轨迹」后产生进出事件）"
          : `：${events.map((e) => `${e.kind ?? e.type}@${e.at ?? "?"}`).join("、")}`));
    }));

  const p2Seek = document.getElementById("p2-seek") as HTMLInputElement;
  const p2Speed = document.getElementById("p2-speed") as HTMLSelectElement;
  const p2Follow = document.getElementById("p2-follow") as HTMLInputElement;
  document.getElementById("p2-track-btn")!.addEventListener("click", () =>
    void runP2("p2-track-btn", "轨迹演示", async () => {
      if (!applyP2Key()) return;
      // 先建围栏再上报穿越轨迹，保证进出事件真实产生
      await ensureGeofence();
      subscribeP2Events();
      const client = atlas.getClient();
      const trackId = `demo-track-${Date.now()}`;
      await client.createTrack({
        id: trackId, name: "陆家嘴穿越演示轨迹", subjectId: "demo",
      });
      // 真实采样时刻：每 60s 一点，第 4→5 点间隔 420s 构成 gap
      const startMs = Date.now() - 13 * 60 * 1000;
      const offsetsSec = [0, 60, 120, 180, 600, 660, 720, 780];
      const coords: LngLat[] = [
        [121.4945, 31.2365], // 围栏外（西）
        [121.4960, 31.2368], // 围栏外
        [121.4985, 31.2370], // 进入围栏
        [121.5005, 31.2368], // 围栏内
        [121.5025, 31.2365], // gap 后仍在围栏内（gap 内进出不确定口径）
        [121.5040, 31.2363], // 围栏边界附近
        [121.5052, 31.2361], // 离开围栏（东）
        [121.5062, 31.2360], // 围栏外
      ];
      const positions: TrackPosition[] = coords.map((lngLat, i) => ({
        lngLat,
        at: new Date(startMs + offsetsSec[i] * 1000).toISOString(),
        accuracyMeters: 8,
        source: "demo",
      }));
      const reported = await client.reportPositions({ trackId, positions });
      p2log(`轨迹 ${trackId} 上报：accepted=${reported.accepted}、` +
        `事件 ${reported.events.length} 条` +
        (reported.events.length
          ? `（${reported.events.map((e) => e.kind ?? e.type).join("、")}）` : "") +
        `、gap ${reported.gaps.length} 段` +
        (reported.gaps.length
          ? `（${reported.gaps.map((g) => `${g.durationSeconds ?? g.gapSeconds ?? "?"}s`).join("、")}）` : ""));
      const shown = await atlas.showTrack(trackId, {
        gapSeconds: 120, follow: p2Follow.checked,
      });
      p2log(`轨迹已渲染：采样点 ${shown.pointCount}、分段 ${shown.segmentCount}` +
        `（gap 处断开不插值）、gap ${shown.gapCount} 段。点「回放播放」按采样时刻回放`);
      p2Seek.value = "0";
      atlas.seekTrackFraction(0);
      const events = await client.getTrackEvents(trackId);
      p2log(`轨迹事件列表 ${events.length} 条：` +
        (events.map((e) =>
          `${e.kind ?? e.type}@${e.at ?? "?"}${e.uncertain ? "(uncertain)" : ""}`,
        ).join("、") || "无"));
    }));

  document.getElementById("p2-play-btn")!.addEventListener("click", () => {
    try {
      atlas.playTrack({
        speed: Number(p2Speed.value) || 60, follow: p2Follow.checked,
      });
      p2log(`回放播放 ${p2Speed.value}×（按采样时刻推进，gap 内标记停留不插值）`);
    } catch (error) {
      p2Error("回放播放", error);
    }
  });
  document.getElementById("p2-pause-btn")!.addEventListener("click", () => {
    atlas.pauseTrack();
    const state = atlas.getTrackPlaybackState();
    p2log(`回放暂停于 ${state.at ?? "-"}（进度 ${Math.round(state.fraction * 100)}%）`);
  });
  p2Seek.addEventListener("input", () => {
    try {
      atlas.seekTrackFraction(Number(p2Seek.value) / 1000);
    } catch (error) {
      p2Error("回放 seek", error);
    }
  });
  p2Speed.addEventListener("change", () => {
    atlas.setTrackSpeed(Number(p2Speed.value) || 60);
  });
  p2Follow.addEventListener("change", () => {
    atlas.setTrackFollow(p2Follow.checked);
  });
  atlas.on("track:playback", (p) => {
    p2Seek.value = String(Math.round(
      atlas.getTrackPlaybackState().fraction * 1000));
    if (p.inGap) p2log(`回放进入 gap（${p.at}）：标记停留在上一真实采样，不插值`);
  });
  atlas.on("geofence:enter", (p) =>
    p2log(`围栏进入：${p.geofenceId} track=${p.trackId} at=${p.at}`));
  atlas.on("geofence:exit", (p) =>
    p2log(`围栏离开：${p.geofenceId} track=${p.trackId} at=${p.at}`));
  atlas.on("geofence:dwell", (p) =>
    p2log(`围栏停留：${p.geofenceId} track=${p.trackId} dwell=${p.dwellSeconds ?? "?"}s`));
  atlas.on("geofence:uncertain", (p) =>
    p2log(`围栏不确定（gap 内无法判定）：track=${p.trackId} at=${p.at}`));

  // 富资源：模板注册酒店/景点 + 建资源 + 分类筛选
  document.getElementById("p2-resource-btn")!.addEventListener("click", () =>
    void runP2("p2-resource-btn", "富资源演示", async () => {
      if (!applyP2Key()) return;
      const client = atlas.getClient();
      const templates = await client.listResourceCategoryTemplates();
      p2log(`类别模板 ${templates.length} 个：${templates.map((t) => `${t.id}(${t.name})`).join("、") || "无"}`);
      const existing = new Set(
        (await client.listResourceCategories()).map((c) => c.id));
      const wanted = ["hotel", "scenic"];
      for (const categoryId of wanted) {
        if (existing.has(categoryId)) {
          p2log(`类别 ${categoryId} 已注册，复用现有类别`);
          continue;
        }
        const template = templates.find((t) => t.id === categoryId);
        if (!template) {
          p2log(`模板 ${categoryId} 不存在（明示跳过注册）`);
          continue;
        }
        try {
          const category = await atlas.registerResourceCategory({
            id: template.id, name: template.name,
            fields: template.fields ?? [], icon: template.icon,
            detailCard: template.detailCard, filters: template.filters,
          });
          p2log(`类别已注册：${category.id}（${category.name}，字段 ${(category.fields ?? []).length} 个）`);
        } catch (error) {
          if (error instanceof AtlasApiError && error.status === 409) {
            p2log(`类别 ${categoryId} 已注册（409），复用现有类别`);
          } else {
            throw error;
          }
        }
      }
      await atlas.loadResourceCategories();
      const categories = new Map(
        atlas.getResourceCategories().map((c) => [c.id, c]));
      const stamp = new Date().toISOString().slice(11, 19);
      const seeds: { categoryId: string; name: string; position: LngLat }[] = [
        { categoryId: "hotel", name: `上海柏悦酒店（演示 ${stamp}）`,
          position: [121.5012, 31.2344] },
        { categoryId: "hotel", name: `上海浦东丽思卡尔顿（演示 ${stamp}）`,
          position: [121.4990, 31.2378] },
        { categoryId: "scenic", name: `东方明珠广播电视塔（演示 ${stamp}）`,
          position: pearl },
        { categoryId: "scenic", name: `上海中心大厦观光厅（演示 ${stamp}）`,
          position: [121.5016, 31.2335] },
      ];
      for (const seed of seeds) {
        const category = categories.get(seed.categoryId);
        if (!category) {
          p2log(`类别 ${seed.categoryId} 未注册，跳过建资源 ${seed.name}`);
          continue;
        }
        const resource = await client.createResource({
          categoryId: seed.categoryId,
          name: seed.name,
          position: seed.position,
          properties: samplePropertiesForFields(category.fields, seed.name),
        });
        p2log(`资源已创建：${resource.name}（${resource.categoryId}，id=${resource.id}）`);
      }
      const loaded = await atlas.loadResources({});
      p2log(`资源图层已加载 ${loaded.count} 个（图标标记 ${loaded.markerCount} 个` +
        `${loaded.skippedIds.length ? `，跳过坏位置 ${loaded.skippedIds.join(",")}` : ""}）；` +
        "用右侧下拉按类别筛选，点图标看详情");
    }));
  document.getElementById("p2-resource-filter")!
    .addEventListener("change", (event) => {
      const categoryId = (event.target as HTMLSelectElement).value;
      const result = atlas.filterResources(
        categoryId ? { categoryId } : {});
      p2log(`资源筛选：${categoryId || "全部类别"} 显示 ${result.count} 个`);
    });
  atlas.on("resource:click", ({ resource, categoryId }) => {
    const detail = atlas.getResourceDetail(resource.id);
    const rows = detail?.rows
      .map((r) => `${r.label}=${r.value ?? "（空）"}`).join("；");
    p2log(`资源详情：${resource.name}（${categoryId}）${rows ? ` ${rows}` : ""}`);
  });

  // 离线纹理/地形（工具2）：黄山 DEM + hillshade 样例同源供给
  const texLogEl = document.getElementById("tex-log")!;
  const texLog = (message: string) => {
    texLogEl.textContent += `\n${message}`;
    texLogEl.scrollTop = texLogEl.scrollHeight;
    log(message);
  };
  const rasterMap = atlas.map as unknown as RasterMapLike;
  const huangshan = {
    center: [118.169, 30.107] as [number, number],
    bbox: [118.125, 30.069, 118.213, 30.145] as [number, number, number, number],
  };
  const flyHuangshan = (pitch: number) => {
    atlas.map.flyTo({ center: huangshan.center, zoom: 12.5, pitch, duration: 1200 });
  };
  document.getElementById("btn-fly-huangshan")!.addEventListener("click", () => {
    flyHuangshan(45);
    texLog("飞到黄山样例区域 [118.169, 30.107] z12.5");
  });
  const chkTerrain = document.getElementById("chk-terrain") as HTMLInputElement;
  chkTerrain.addEventListener("change", () => {
    try {
      if (chkTerrain.checked) {
        const info = loadTerrainLayer(rasterMap, {
          id: "huangshan-dem", kind: "dem",
          tileUrlTemplate: "/textures/huangshan-dem/{z}/{x}/{y}.png?v=20270102",
          encoding: "terrarium", exaggeration: 1.5,
          bbox: huangshan.bbox, minzoom: 10, maxzoom: 13,
          attribution: "Terrain: AWS Terrain Tiles / SRTM",
        });
        flyHuangshan(60);
        texLog(`地形已启用：${info.note}（raster-dem terrarium，源 ${info.sourceId}）`);
      } else {
        removeRasterLayer(rasterMap, "huangshan-dem");
        atlas.map.easeTo({ pitch: 0 });
        texLog("地形已关闭（setTerrain(null)，源已移除）");
      }
    } catch (error) {
      chkTerrain.checked = false;
      texLog(`地形开关失败（明示）：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const chkHillshade = document.getElementById("chk-hillshade") as HTMLInputElement;
  chkHillshade.addEventListener("change", () => {
    try {
      if (chkHillshade.checked) {
        const info = loadRasterLayer(rasterMap, {
          id: "huangshan-dem-hillshade", kind: "hillshade",
          tileUrlTemplate: "/textures/huangshan-dem-hillshade/{z}/{x}/{y}.png?v=20270102",
          bbox: huangshan.bbox, minzoom: 10, maxzoom: 13, opacity: 0.55,
          attribution: "Terrain: AWS Terrain Tiles / SRTM",
        });
        flyHuangshan(chkTerrain.checked ? 60 : 0);
        texLog(`山体阴影已加载：${info.note}（图层 ${info.layerId}）`);
      } else {
        removeRasterLayer(rasterMap, "huangshan-dem-hillshade");
        texLog("山体阴影已关闭");
      }
    } catch (error) {
      chkHillshade.checked = false;
      texLog(`山体阴影开关失败（明示）：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  const chkImagery = document.getElementById("chk-imagery") as HTMLInputElement;
  chkImagery.addEventListener("change", async () => {
    if (!chkImagery.checked) {
      removeRasterLayer(rasterMap, "demo-imagery");
      texLog("影像已关闭");
      return;
    }
    // 真实查纹理清单：有启用的 imagery png-dir 包才加载，没有就明示。
    const key = accessKey ||
      (document.getElementById("layer-key") as HTMLInputElement).value.trim() ||
      (document.getElementById("p2-key") as HTMLInputElement).value.trim();
    try {
      const client = new AtlasClient({ baseUrl: "", accessKey: key || undefined, retries: 0 });
      const res = await client.request<{ data: Array<Record<string, unknown>> }>(
        "/api/v1/textures?kind=imagery&enabled=true");
      const pkg = (res.data ?? []).find((p) => p.tileUrlTemplate);
      if (!pkg) {
        chkImagery.checked = false;
        texLog("影像未加载：纹理清单无启用的 imagery 包（png-dir 同源 /textures/ 或 mbtiles 经 Martin，当前只有黄山 DEM/hillshade 样例），不造假图层。用 texture_tool.py 导入影像包后此处自动加载。");
        return;
      }
      const info = loadRasterLayer(rasterMap, {
        id: "demo-imagery", kind: "imagery",
        tileUrlTemplate: String(pkg.tileUrlTemplate),
        bbox: pkg.bbox as [number, number, number, number] | undefined,
        minzoom: pkg.minzoom as number | undefined,
        maxzoom: pkg.maxzoom as number | undefined,
        attribution: String(pkg.attribution ?? ""),
      });
      texLog(`影像已加载：${String(pkg.id)}（${info.note}）`);
    } catch (error) {
      chkImagery.checked = false;
      texLog(`影像清单查询失败（明示，需 asset:read key）：${error instanceof Error ? error.message : String(error)}`);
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
