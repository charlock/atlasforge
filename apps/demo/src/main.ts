/**
 * AtlasForge demo 入口（第 0 期）。
 * 底图：同源 /basemap/style.json（协调者流水线供给）；缺失时明示降级
 * 为空底图，对象层/点选/框选/事件仍可完整演示，不假报底图正常。
 */
import "maplibre-gl/dist/maplibre-gl.css";
import {
  AtlasMap, ATLAS_MAP_CSS, ATLAS_UX_CSS, TOOL_CHECKLIST_CSS,
  demoNextStep, hydrateUxIcons, loadRasterLayer,
  loadTerrainLayer, mountToolChecklist,
  removeRasterLayer, uxIcon, type RasterMapLike,
} from "@atlasforge/web";
import {
  AtlasApiError, AtlasClient, samplePropertiesForFields,
  type AtlasFeature, type LngLat, type Scene, type SelectedFeature,
  type TrackPosition,
} from "@atlasforge/core";

// 构建期注入的带内容哈希指纹的 Worker 文件名（防浏览器/CF 缓存旧版）
declare const __ATLAS_WORKER_FILE__: string;

const styleEl = document.createElement("style");
styleEl.textContent = ATLAS_UX_CSS + ATLAS_MAP_CSS + TOOL_CHECKLIST_CSS;
hydrateUxIcons();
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
  log("正在加载底图…");
  const basemapStyle = await probeBasemap(basemapStyleUrl);
  const basemapOk = basemapStyle !== null;
  if (!basemapOk) {
    showBanner("底图暂时加载不出来，已用空白底图继续：标注、点选和框选仍可试用。");
    log("底图不可用，改用空白底图继续");
  } else {
    log("底图可用，正在加载");
    // 样例包未含 glyph 字体时 style 无 glyphs 字段：标注文字降级明示，
    // 不指向不存在的字体文件（几何图层与对象层不受影响）。
    if (!("glyphs" in basemapStyle)) {
      showBanner("地图上的道路名、地名文字暂时不显示，其余功能正常。");
      log("标注文字字体缺失：地名不显示，地图本身正常");
    } else {
      // 第 3 期 glyph 生产字体已供给：不显示降级横幅，标注文字正常渲染
      log("标注文字正常显示");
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
      // 三维底图缺省启用 SDK 默认同源栅格底图（/basemap-raster/，
      // 构建期从陆家嘴离线矢量包渲染，道路/水系/建筑/中文标签）；
      // hillshade 为底图之上的叠加层增强黄山起伏明暗（与顶点法线
      // 光照双保险）：限定 DEM bbox + z10–13，范围外不请求、保持
      // 透明；alpha 0.45 让阴影与地表柔和混合、弱化边缘接缝。
      imageryUrlTemplate:
        "/textures/huangshan-dem-hillshade/{z}/{x}/{y}.png?v=20270102",
      imageryRectangle:
        [118.125, 30.06909396443886, 118.212890625, 30.145139954429094],
      imageryMinimumLevel: 10,
      imageryMaximumLevel: 13,
      imageryAlpha: 0.45,
      imageryCredit: "Hillshade: AWS Terrain Tiles / SRTM",
      // 固定西北光（与 hillshade 方位 315°/高度 45° 一致）：避免
      // SunLight 按真实时钟夜间把真地形打黑、起伏不可见。
      fixedLight: { center: [118.169, 30.107], azimuthDeg: 315, altitudeDeg: 45 },
    },
    onViewModeChange: (mode) => log(mode === "3d" ? "已切换到三维视图" : "已切换回平面视图"),
    onError: (error) => {
      log(`地图提示：${error.message}`);
      if (error.degraded) showBanner(`部分功能降级运行：${error.message}`);
    },
  });

  // 操作记录：记下地图事件供排查，不拦截不改写
  atlas.use(({ type, payload }) => {
    log(`操作 ${type} ${summarize(type, payload)}`);
  });

  atlas.on("map:load", ({ degraded }) =>
    log(degraded ? "地图加载完成（有降级，见横幅说明）" : "地图加载完成"));
  atlas.on("scene:load", ({ skippedObjectIds }) =>
    log(skippedObjectIds.length
      ? `有 ${skippedObjectIds.length} 个不认识的对象被跳过` : "示例场景加载完成"));
  atlas.on("feature:click", ({ lngLat, features }) => {
    log(`点选：命中 ${features.length} 个对象`);
    showResults("点选", features);
  });
  atlas.on("boxselect", ({ bbox, features, mode }) => {
    log(`框选（${mode === "append" ? "追加" : mode === "invert" ? "反选" : "替换"}）：命中 ${features.length} 个对象`);
    showResults("框选", features);
  });
  atlas.on("selection:change", ({ selectedIds }) =>
    log(`当前选中 ${selectedIds.length} 个对象`));
  atlas.on("layer:load", (p) =>
    log(`图层已加载：${p.featureCount} 个要素` +
      `${p.snapshotVersion !== undefined ? `（历史版本 v${p.snapshotVersion}）` : ""}` +
      `${p.truncated ? "（数量太多，只显示一部分）" : ""}`));
  atlas.on("snapshot:change", (p) =>
    log(`已切换到历史版本 v${p.version}`));
  atlas.on("aggregate:load", (p) =>
    log(`密集程度统计完成：共 ${p.totalFeatures} 个要素，${p.clusterCount} 处密集区`));

  const added = atlas.addScene(demoScene);
  log(`示例标注已加入地图（${added.addedIds.length} 个）`);
  for (const skipped of added.skipped) {
    log(`有个示例对象没能加入（${skipped.id}）：${skipped.reason}`);
  }

  const state = await atlas.ready();
  log(state.basemap === "ok" ? "地图已就绪" : "地图已就绪（空白底图）");

  // 交互工具插件（独立插拔）：逐个开关、全部停用、故障隔离演示
  const toolsLogEl = document.getElementById("tools-log")!;
  const toolsLog = (message: string) => {
    toolsLogEl.textContent += `\n${message}`;
    toolsLogEl.scrollTop = toolsLogEl.scrollHeight;
    log(message);
  };
  const ring = (demoScene.objects.find((o) => o.type === "path") as
    { coordinates?: [number, number][] } | undefined)?.coordinates ?? [];
  let routeNetworkId = "";
  const applyP2KeyEarly = (): void => {
    const key = (document.getElementById("p2-key") as HTMLInputElement | null)
      ?.value.trim() ||
      (document.getElementById("layer-key") as HTMLInputElement | null)
        ?.value.trim() || accessKey || "";
    if (key) atlas.setAccessKey(key);
  };
  const roadPt = (name: string, coords: [number, number][]) => ({
    type: "Feature" as const,
    geometry: { type: "LineString" as const, coordinates: coords },
    properties: { name },
  });
  const RN: Record<string, [number, number]> = {
    N1: [121.4965, 31.2415], N2: [121.5005, 31.2425],
    N3: [121.5045, 31.2405], N4: [121.5055, 31.2360],
    N5: [121.5035, 31.2320], N6: [121.4990, 31.2310],
    N7: [121.4955, 31.2340], C: [121.5010, 31.2365],
  };
  const demoRoadNetworkEarly = {
    type: "FeatureCollection" as const,
    features: [
      roadPt("陆家嘴环路（北段）", [RN.N1, RN.N2]),
      roadPt("陆家嘴环路（东北段）", [RN.N2, RN.N3]),
      roadPt("陆家嘴环路（东段）", [RN.N3, RN.N4]),
      roadPt("陆家嘴环路（东南段）", [RN.N4, RN.N5]),
      roadPt("陆家嘴环路（南段）", [RN.N5, RN.N6]),
      roadPt("陆家嘴环路（西南段）", [RN.N6, RN.N7]),
      roadPt("陆家嘴环路（西段）", [RN.N7, RN.N1]),
      roadPt("世纪大道（演示段）", [[121.4940, 31.2390], RN.C, RN.N5]),
      roadPt("银城中路（演示段）", [[121.5020, 31.2418], RN.C, [121.5028, 31.2318]]),
      roadPt("花园石桥路（演示段）", [RN.N7, [121.4985, 31.2355], RN.C, RN.N4]),
    ],
  };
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
    daynight: {
      lightStyle: "/basemap/style.json",
      darkStyle: "/basemap/style-dark.json",
    },
    "route-card": {
      // 接后端路网 route：首次规划时导入演示路网（非导航数据），
      // 之后复用；无密钥时后端 401，卡片明示失败原因。
      planRoute: async (
        from: [number, number], to: [number, number],
      ) => {
        applyP2KeyEarly();
        if (!routeNetworkId) {
          const network = await atlas.getClient().createRoadNetwork({
            name: `陆家嘴演示路网-${new Date().toISOString().slice(0, 19)}`,
            source: "demo：陆家嘴真实道路走向少量 LineString，非导航数据",
            geojson: demoRoadNetworkEarly,
          });
          routeNetworkId = network.id;
        }
        const route = await atlas.planRoute({
          networkId: routeNetworkId, from, to,
        });
        return {
          distanceMeters: route.distanceMeters ?? 0,
          durationSeconds: route.durationSeconds ?? 0,
          geometry: route.result.geometry as
            { type: string; coordinates: [number, number][] },
        };
      },
    },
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
    toolsLog(`工具「${id}」事件：${event}`);
  });
  // 刷新恢复上次勾选（逐个激活，失败行内明示）
  void checklist.restore();


  // ---------- 弹出层交互：地图浮动 dock + 玻璃卡片 ----------
  // 点 dock 工具 -> 弹出对应卡片在卡内操作 -> 关闭回地图；
  // 侧栏退为可收起的次要入口（清单勾选与 dock 双向同步）。
  const mainEl = document.querySelector("main")!;
  mainEl.style.position = "relative";
  const dock = document.createElement("nav");
  dock.className = "ux-dock";
  dock.dataset.testid = "map-dock";
  dock.setAttribute("aria-label", "地图工具");
  const DOCK_TOOLS: [string, string, string][] = [
    ["poi-search", "map-pin-search", "找地点"],
    ["circle-search", "circle-dashed", "画圈"],
    ["route-card", "route", "路线"],
    ["deckgl-viz", "chart-bar", "热力柱"],
    ["h3-hex", "hexagon", "六边形"],
    ["daynight", "sun-moon", "昼夜"],
  ];
  dock.innerHTML =
    DOCK_TOOLS.map(([id, icon, label]) =>
      `<button type="button" data-dock-tool="${id}" aria-pressed="false">${uxIcon(icon)}${label}</button>`).join("") +
    `<span class="ux-dock-sep"></span>` +
    `<button type="button" data-dock="layers" aria-pressed="false">${uxIcon("layers")}图层</button>` +
    `<button type="button" data-dock="scene" aria-pressed="false">${uxIcon("building")}曼哈顿</button>` +
    `<button type="button" data-dock="sidebar" aria-pressed="true">${uxIcon("menu")}侧栏</button>`;
  mainEl.appendChild(dock);
  const syncDock = (): void => {
    dock.querySelectorAll<HTMLButtonElement>("[data-dock-tool]")
      .forEach((btn) => {
        const on = atlas.tools.isEnabled(btn.dataset.dockTool!);
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", String(on));
      });
  };
  dock.querySelectorAll<HTMLButtonElement>("[data-dock-tool]")
    .forEach((btn) => btn.addEventListener("click", () => {
      const id = btn.dataset.dockTool!;
      if (atlas.tools.isEnabled(id)) atlas.tools.disable(id);
      else void atlas.tools.enable(id, toolOptions[id] ?? {});
    }));
  atlas.on("tool:state", () => syncDock());
  // 玻璃卡片关闭键：关闭即停用对应工具回地图
  const decorateCards = (): void => {
    document.querySelectorAll<HTMLElement>(".ux-glass[data-atlas-tool]")
      .forEach((card) => {
        if (card.querySelector(":scope > .ux-card-close")) return;
        const close = document.createElement("button");
        close.type = "button";
        close.className = "ux-card-close";
        close.dataset.testid = "card-close";
        close.title = "关闭卡片";
        close.setAttribute("aria-label", "关闭卡片");
        close.innerHTML = uxIcon("close", 20);
        close.addEventListener("click", () =>
          atlas.tools.disable(card.dataset.atlasTool!));
        card.appendChild(close);
      });
  };
  new MutationObserver(() => decorateCards())
    .observe(document.getElementById("map")!,
      { childList: true, subtree: true });
  // 图层开关弹出卡
  const layerCard = document.createElement("div");
  layerCard.className = "ux-glass ux-popup-card";
  layerCard.dataset.testid = "layer-popup";
  layerCard.hidden = true;
  layerCard.innerHTML =
    `<h3>${uxIcon("layers", 20)}图层开关</h3>` +
    [["atlas-area-fill", "核心区填充"], ["atlas-area-line", "核心区边界"],
     ["atlas-path-line", "陆家嘴环路"]].map(([id, label]) =>
      `<label class="ux-switch-row"><input type="checkbox" data-layer-toggle="${id}" checked>${label}</label>`).join("") +
    `<p class="ux-glass-note">下一步：勾选/取消即时显隐，关闭卡片回地图。</p>` +
    `<button type="button" data-testid="layer-popup-close">${uxIcon("close")}关闭</button>`;
  mainEl.appendChild(layerCard);
  layerCard.querySelectorAll<HTMLInputElement>("[data-layer-toggle]")
    .forEach((input) => input.addEventListener("change", () => {
      const id = input.dataset.layerToggle!;
      if (atlas.map.getLayer(id)) {
        atlas.map.setLayoutProperty(id, "visibility",
          input.checked ? "visible" : "none");
      }
    }));
  const layerBtn = dock.querySelector<HTMLButtonElement>(
    "[data-dock='layers']")!;
  const toggleLayerCard = (show?: boolean): void => {
    layerCard.hidden = show === undefined ? !layerCard.hidden : !show;
    layerBtn.classList.toggle("active", !layerCard.hidden);
    layerBtn.setAttribute("aria-pressed", String(!layerCard.hidden));
  };
  layerBtn.addEventListener("click", () => toggleLayerCard());
  layerCard.querySelector("[data-testid='layer-popup-close']")!
    .addEventListener("click", () => toggleLayerCard(false));
  // 场景与侧栏
  dock.querySelector("[data-dock='scene']")!
    .addEventListener("click", () => {
      document.getElementById("btn-scene-manhattan")?.click();
    });
  const asideEl = document.querySelector("aside")!;
  const sidebarBtn = dock.querySelector<HTMLButtonElement>(
    "[data-dock='sidebar']")!;
  sidebarBtn.addEventListener("click", () => {
    const hidden = asideEl.style.display === "none";
    asideEl.style.display = hidden ? "" : "none";
    sidebarBtn.classList.toggle("active", hidden);
    sidebarBtn.setAttribute("aria-pressed", String(hidden));
    atlas.map.resize();
  });
  // 点选详情弹出卡（随上下文出现，可关闭，下一步引导）
  const detailCard = document.createElement("div");
  detailCard.className = "ux-glass ux-popup-card";
  detailCard.dataset.testid = "detail-popup";
  detailCard.hidden = true;
  mainEl.appendChild(detailCard);
  atlas.on("feature:click", ({ features }) => {
    if (!features.length) { detailCard.hidden = true; return; }
    const f = features[0];
    detailCard.innerHTML =
      `<h3>${uxIcon("point", 20)}${escapeHtml(f.label ?? f.id)}</h3>` +
      `<p class="ux-glass-note">类型：${escapeHtml(f.type)}。下一步：点底部「路线」规划到这里，或去编辑器自己画。</p>` +
      `<button type="button" data-testid="detail-route">${uxIcon("route")}规划路线</button> ` +
      `<button type="button" data-testid="detail-close">${uxIcon("close")}关闭</button>`;
    detailCard.hidden = false;
    detailCard.querySelector("[data-testid='detail-close']")!
      .addEventListener("click", () => { detailCard.hidden = true; });
    detailCard.querySelector("[data-testid='detail-route']")!
      .addEventListener("click", () => {
        detailCard.hidden = true;
        if (!atlas.tools.isEnabled("route-card")) {
          void atlas.tools.enable("route-card", toolOptions["route-card"] ?? {});
        }
      });
  });

  // 下一步引导条：随工具勾选与二维/三维状态实时变化
  const nextbar = document.getElementById("nextbar")!;
  const updateNextBar = (): void => {
    const step = demoNextStep({
      enabledTools: checklist.checkedIds().length,
      viewMode: atlas.getViewMode(),
    });
    nextbar.innerHTML =
      `<span class="ux-next-step">${uxIcon("arrow-right", 20)}下一步</span>` +
      `<span class="ux-next-text" data-testid="nextbar-text">${step.text}</span>` +
      `<span class="ux-next-actions">` +
      `<button type="button" class="ux-next-primary" data-testid="nextbar-action" ` +
      `data-next-action="${step.id}">${uxIcon(step.icon)}${step.actionLabel}</button>` +
      (step.id === "terrain"
        ? `<button type="button" data-testid="nextbar-2d" data-next-action="2d">${uxIcon("map")}切回平面</button>`
        : step.id === "3d" ? ""
        : `<button type="button" data-testid="nextbar-3d" data-next-action="3d">${uxIcon("cube")}切到三维</button>`) +
      `<button type="button" data-testid="nextbar-editor" data-next-action="editor">${uxIcon("pen")}去编辑器自己画</button>` +
      `</span>`;
    nextbar.querySelectorAll<HTMLButtonElement>("[data-next-action]")
      .forEach((btn) => btn.addEventListener("click", () => {
        const action = btn.dataset.nextAction;
        if (action === "tools") {
          document.getElementById("tools-section")
            ?.scrollIntoView({ behavior: "smooth", block: "start" });
          document.querySelector<HTMLInputElement>(
            "[data-tool-checkbox]")?.focus();
        } else if (action === "3d" || action === "2d") {
          document.getElementById("btn-view-3d")?.click();
        } else if (action === "terrain") {
          document.getElementById("btn-fly-terrain-3d")?.click();
        } else if (action === "editor") {
          window.location.href = "/editor/";
        }
      }));
  };
  atlas.on("tool:state", () => updateNextBar());
  updateNextBar();
  document.getElementById("btn-tool-fail")!.addEventListener("click", () => {
    void (async () => {
      if (!atlas.tools.get("fail-demo")) {
        atlas.tools.register({
          manifest: {
            id: "fail-demo", name: "故障模拟", version: "0.0.0",
            dependencies: [], origin: "builtin",
          },
          load: async () => { throw new Error("模拟加载失败"); },
        });
      }
      const status = await atlas.tools.enable("fail-demo");
      toolsLog(`故障模拟：这个工具没能打开（${status.error ?? ""}），其余工具与地图不受影响`);
    })();
  });


  // ---------- 曼哈顿演示场景（Overture Maps 同源数据） ----------
  const sceneNote = document.getElementById("scene-note")!;
  const btnLujiazui = document.getElementById(
    "btn-scene-lujiazui") as HTMLButtonElement;
  const btnManhattan = document.getElementById(
    "btn-scene-manhattan") as HTMLButtonElement;
  let manhattanOn = false;
  let manhattanRoadNetworkId = "";
  const MANHATTAN_TOOLS = ["poi-search", "circle-search", "route-card",
    "deckgl-viz", "h3-hex", "daynight"];
  const removeManhattanLayers = (): void => {
    for (const id of ["mh-buildings", "mh-pois", "mh-roads"]) {
      if (atlas.map.getLayer(id)) atlas.map.removeLayer(id);
      if (atlas.map.getSource(id)) atlas.map.removeSource(id);
    }
  };
  const setSceneButtons = (): void => {
    btnLujiazui.classList.toggle("active", !manhattanOn);
    btnLujiazui.setAttribute("aria-pressed", String(!manhattanOn));
    btnManhattan.classList.toggle("active", manhattanOn);
    btnManhattan.setAttribute("aria-pressed", String(manhattanOn));
  };
  btnManhattan.addEventListener("click", () => {
    void (async () => {
      if (manhattanOn) return;
      btnManhattan.disabled = true;
      sceneNote.textContent = "正在加载曼哈顿数据（本站同源）…";
      try {
        const [poisRes, buildingsRes, roadsRes, manifestRes] =
          await Promise.all([
            fetch("./manhattan/pois.json"),
            fetch("./manhattan/buildings.geojson"),
            fetch("./manhattan/roads.geojson"),
            fetch("./manhattan/manifest.json"),
          ]);
        if (!poisRes.ok || !buildingsRes.ok) {
          throw new Error("曼哈顿数据文件缺失");
        }
        const pois = await poisRes.json() as {
          id: string; name: string; category: string;
          position: [number, number]; note?: string;
        }[];
        const buildings = await buildingsRes.json();
        const roads = roadsRes.ok ? await roadsRes.json() : null;
        const manifest = manifestRes.ok ? await manifestRes.json() : {};
        removeManhattanLayers();
        // 曼哈顿无本站矢量底图覆盖：切空白底（建筑/道路/地点为
        // 真实数据叠加），避免请求覆盖外瓦片失败；昼夜滑杆在
        // 浅/深空白底之间切换。
        atlas.map.setStyle("./manhattan/style-light.json");
        await new Promise<void>((resolve) => {
          const done = () => resolve();
          atlas.map.once("styledata", done);
          setTimeout(done, 3000);
        });
        const addManhattanLayers = (): void => {
          if (!manhattanOn || atlas.map.getLayer("mh-buildings")) return;
          if (roads) {
            atlas.map.addSource("mh-roads", { type: "geojson", data: roads });
            atlas.map.addLayer({
              id: "mh-roads", type: "line", source: "mh-roads",
              paint: { "line-color": "#94a3b8", "line-width": 1.2 },
            });
          }
          atlas.map.addSource("mh-buildings",
            { type: "geojson", data: buildings });
          atlas.map.addLayer({
            id: "mh-buildings", type: "fill-extrusion",
            source: "mh-buildings",
            paint: {
              "fill-extrusion-color": [
                "interpolate", ["linear"], ["get", "height"],
                0, "#cbd5e1", 80, "#93c5fd", 200, "#2563eb",
              ] as never,
              "fill-extrusion-height": ["get", "height"] as never,
              "fill-extrusion-opacity": 0.92,
            },
          });
          atlas.map.addSource("mh-pois", {
            type: "geojson",
            data: {
              type: "FeatureCollection",
              features: pois.map((poi) => ({
                type: "Feature",
                properties: { name: poi.name, category: poi.category },
                geometry: { type: "Point", coordinates: poi.position },
              })),
            } as never,
          });
          atlas.map.addLayer({
            id: "mh-pois", type: "circle", source: "mh-pois",
            paint: {
              "circle-radius": 4, "circle-color": "#dc2626",
              "circle-stroke-color": "#ffffff", "circle-stroke-width": 1,
            },
          });
        };
        manhattanOn = true;
        atlas.map.on("styledata", addManhattanLayers);
        addManhattanLayers();
        setSceneButtons();
        atlas.map.flyTo({
          center: [-73.9825, 40.7549], zoom: 15.2, pitch: 55,
          bearing: -18, duration: 1600,
        });
        sceneNote.textContent =
          `当前：曼哈顿中城（Overture Maps ${manifest.release ?? ""}，` +
          `${manifest.buildings ?? "?"} 栋建筑、${pois.length} 个地点，` +
          `本站同源供给）。已自动打开找地点、路线、热力柱、` +
          `昼夜工具；画圈与六边形点底部 dock 打开，清单里可逐个关闭。`;
        log(sceneNote.textContent);
        const points = pois.map((poi) => ({ position: poi.position }));
        const dataNote = "Overture Maps 真实地点";
        const planner = async (
          from: [number, number], to: [number, number],
        ) => {
          applyP2KeyEarly();
          if (!manhattanRoadNetworkId) {
            if (!roads) throw new Error("曼哈顿路网数据缺失");
            const network = await atlas.getClient().createRoadNetwork({
              name: `曼哈顿演示路网-${new Date().toISOString().slice(0, 19)}`,
              source: "OpenStreetMap 道路（中城曼哈顿，ODbL）",
              geojson: roads,
            });
            manhattanRoadNetworkId = network.id;
          }
          const route = await atlas.planRoute({
            networkId: manhattanRoadNetworkId, from, to,
          });
          return {
            distanceMeters: route.distanceMeters ?? 0,
            durationSeconds: route.durationSeconds ?? 0,
            geometry: route.result.geometry as
              { type: string; coordinates: [number, number][] },
          };
        };
        const optionsByTool: Record<string, Record<string, unknown>> = {
          "poi-search": { pois, dataNote: "Overture Maps 真实地点（中城曼哈顿）" },
          "circle-search": { pois },
          "route-card": { pois, planRoute: planner },
          "deckgl-viz": { points, dataNote, initialLayers: { columns: true, arcs: false, scatter: false } },
          "h3-hex": { points, dataNote, resolution: 10 },
          daynight: {
            lightStyle: "./manhattan/style-light.json",
            darkStyle: "./manhattan/style-dark.json",
          },
        };
        // 默认打开找地点/路线/热力柱/昼夜（视频式构图），画圈与
        // 六边形在底部 dock 一点即开，避免卡片叠满屏。
        for (const id of ["poi-search", "route-card", "deckgl-viz",
          "daynight"]) {
          atlas.tools.disable(id);
          await atlas.tools.enable(id, optionsByTool[id]);
        }
      } catch (error) {
        sceneNote.textContent =
          `曼哈顿场景加载失败：${error instanceof Error ? error.message : String(error)}`;
        log(sceneNote.textContent);
      } finally {
        btnManhattan.disabled = false;
      }
    })();
  });
  btnLujiazui.addEventListener("click", () => {
    if (!manhattanOn) return;
    manhattanOn = false;
    setSceneButtons();
    for (const id of MANHATTAN_TOOLS) atlas.tools.disable(id);
    manhattanOn = false;
    removeManhattanLayers();
    delete document.documentElement.dataset.uxTheme;
    atlas.map.setStyle("/basemap/style.json");
    atlas.map.once("styledata", () => {
      try { atlas.addScene(demoScene); } catch { /* 已存在则忽略 */ }
    });
    atlas.map.flyTo({
      center: demoScene.camera!.center, zoom: demoScene.camera!.zoom,
      pitch: 0, bearing: 0, duration: 1400,
    });
    sceneNote.textContent = "当前：陆家嘴示例场景。";
    log(sceneNote.textContent);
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
        btnView3d.innerHTML = uxIcon("cube") + (target === "3d" ? "切换回平面" : "切换到三维");
        btnView3d.classList.toggle("active", target === "3d");
        btnView3d.setAttribute("aria-pressed", String(target === "3d"));
        p3Log(target === "3d"
          ? "已切换到三维，标注和路线都在"
          : "已切换回平面地图");
        if (target === "3d") {
          p3Log(atlas.getTerrainState().note);
          const bm = atlas.getCesiumBasemapState();
          if (bm) p3Log(bm.note);
        }
      } catch (error) {
        p3Log(`三维切换失败（保持 2D）：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        btnView3d.disabled = false;
        updateNextBar();
      }
    })();
  });
  document.getElementById("btn-tiles3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.innerHTML = uxIcon("cube") + "切换回平面";
        btnView3d.classList.add("active"); btnView3d.setAttribute("aria-pressed", "true");
        const url = new URL(
          "./3d/3dtiles/lujiazui-sample/tileset.json",
          window.location.href).href;
        const info = await atlas.load3DTiles(url);
        p3Log("立体楼宇样例已加载（陆家嘴地标示意模型）");
        updateNextBar();
      } catch (error) {
        p3Log(`立体楼宇加载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
  document.getElementById("btn-fly-3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.innerHTML = uxIcon("cube") + "切换回平面";
        btnView3d.classList.add("active"); btnView3d.setAttribute("aria-pressed", "true");
        atlas.getCesiumView()?.flyToCenter([121.5005, 31.2365], 2600, -42);
        p3Log("三维视角已飞到陆家嘴");
        updateNextBar();
      } catch (error) {
        p3Log(`三维飞行失败：${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  });
  document.getElementById("btn-fly-terrain-3d")!.addEventListener("click", () => {
    void (async () => {
      try {
        if (atlas.getViewMode() !== "3d") await atlas.setViewMode("3d");
        btnView3d.innerHTML = uxIcon("cube") + "切换回平面";
        btnView3d.classList.add("active"); btnView3d.setAttribute("aria-pressed", "true");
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
          ? "已飞到黄山，山体起伏为真实高程（约 285–1817 米）"
          : "地形没能加载，已飞到黄山位置但地面是平的（原因见上方）");
        updateNextBar();
      } catch (error) {
        p3Log(`飞到黄山失败：${error instanceof Error ? error.message : String(error)}`);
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
      btnBox.classList.remove("active"); btnBox.setAttribute("aria-pressed", "false");
      btnBox.innerHTML = uxIcon("box-select") + "框选模式";
      log("框选模式关闭");
    } else {
      atlas.enableBoxSelect({
        mode: chkInvert.checked ? "invert" : chkAppend.checked ? "append" : "replace",
      });
      btnBox.classList.add("active"); btnBox.setAttribute("aria-pressed", "true");
      btnBox.innerHTML = uxIcon("box-select") + "框选中（拖拽画框）";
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
    if (!layerId) { log("请先填写图层编号"); return; }
    applyKey();
    try {
      const result = await atlas.loadLayer(layerId, { cluster: chkCluster.checked });
      loadedLayerId = layerId;
      layerVisible = true;
      log(`图层已加载：${result.featureCount} 个要素${result.truncated ? "（数量太多，只显示一部分）" : ""}`);
    } catch (error) {
      log(`图层加载失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  document.getElementById("btn-toggle-layer")!.addEventListener("click", () => {
    if (!loadedLayerId) { log("还没有加载图层，先点「加载图层」"); return; }
    layerVisible = !layerVisible;
    atlas.setLayerVisibility(loadedLayerId, layerVisible);
    log(layerVisible ? "图层已显示" : "图层已隐藏");
  });
  document.getElementById("btn-aggregate")!.addEventListener("click", async () => {
    const layerId = layerIdInput.value.trim() || loadedLayerId;
    if (!layerId) { log("请先填写图层编号"); return; }
    applyKey();
    try {
      const result = await atlas.loadAggregate({
        layerId, method: "grid", cellSizeMeters: 200,
      });
      log(`密集程度统计：共 ${result.totalFeatures} 个要素，${result.clusters.length} 处密集区` +
        `${result.note ? `（${result.note}）` : ""}`);
    } catch (error) {
      log(`统计失败：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  document.getElementById("btn-switch-snapshot")!.addEventListener("click", async () => {
    const snapshotId = snapshotIdInput.value.trim();
    if (!snapshotId) { log("请先填写历史版本编号"); return; }
    applyKey();
    try {
      const result = loadedLayerId
        ? await atlas.switchSnapshot(loadedLayerId, snapshotId)
        : await atlas.loadSnapshot(snapshotId);
      loadedLayerId = result.layerId;
      layerIdInput.value = result.layerId;
      log(`已查看历史版本 v${result.snapshotVersion}：${result.featureCount} 个要素`);
    } catch (error) {
      log(`查看历史版本失败：${error instanceof Error ? error.message : String(error)}`);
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
    log(message);
  };
  const p2Error = (label: string, error: unknown): void => {
    const detail = error instanceof AtlasApiError
      ? `${error.message}` +
        (error.status === 401 ? "（访问密钥无效或未填写）"
          : error.status === 403 ? "（这个密钥没有此操作的权限）" : "")
      : error instanceof Error ? error.message : String(error);
    p2log(`${label}失败：${detail}`);
  };
  const p2KeyInput = document.getElementById("p2-key") as HTMLInputElement;
  p2KeyInput.value = layerKeyInput.value;
  const applyP2Key = (): boolean => {
    const key = p2KeyInput.value.trim();
    layerKeyInput.value = key;
    atlas.setAccessKey(key || undefined);
    if (!key) {
      p2log("还没填访问密钥：先在上方填入密钥再试");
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
      p2log(`包含判断：东方明珠${contains.result ? "在" : "不在"}核心区（示意）内`);
      const buffer = await atlas.topologyBuffer(
        { a: pearl, distanceMeters: 300 });
      p2log("已在东方明珠周围画出 300 米范围圈");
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
      p2log(`离环路中心最近的地标：${nearestText || "无结果"}`);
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
      p2log(`演示路网已准备好（${network.edgeCount ?? "?"} 段路，非导航数据）`);
      const route = await atlas.planRoute({
        networkId: network.id,
        from: [121.4968, 31.2412],
        to: [121.5033, 31.2322],
      });
      p2log(`路线已规划：约 ${route.distanceMeters !== undefined ? `${Math.round(route.distanceMeters)} 米` : "?"}，预计 ${route.durationSeconds !== undefined ? `${Math.round(route.durationSeconds)} 秒` : "?"}（演示估算）`);
      const iso = await atlas.isochrone({
        networkId: network.id, from: C, maxMinutes: 5,
      });
      p2log(`5 分钟内可到达的路段：${iso.reachableEdgeCount ?? "?"} 段（近似范围）`);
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
      p2log(`围栏事件：${event.kind ?? event.type ?? "?"}${event.uncertain ? "（信号中断期间，无法确定）" : ""}`);
    });
    p2log("已开始接收围栏进出提醒");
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
      p2log(`轨迹已上报：${reported.accepted} 个位置点，产生 ${reported.events.length} 条围栏事件` +
        (reported.gaps.length ? `，有 ${reported.gaps.length} 段信号中断（断开处不补造位置）` : ""));
      const shown = await atlas.showTrack(trackId, {
        gapSeconds: 120, follow: p2Follow.checked,
      });
p2log(`轨迹已画到地图上（${shown.pointCount} 个位置点）。点「回放轨迹」按时间重放`);
      p2Seek.value = "0";
      atlas.seekTrackFraction(0);
      const events = await client.getTrackEvents(trackId);
p2log(`这条轨迹共产生 ${events.length} 条围栏事件`);
    }));

  document.getElementById("p2-play-btn")!.addEventListener("click", () => {
    try {
      atlas.playTrack({
        speed: Number(p2Speed.value) || 60, follow: p2Follow.checked,
      });
      p2log(`正在以 ${p2Speed.value} 倍速回放轨迹`);
    } catch (error) {
      p2Error("回放播放", error);
    }
  });
  document.getElementById("p2-pause-btn")!.addEventListener("click", () => {
    atlas.pauseTrack();
    const state = atlas.getTrackPlaybackState();
    p2log(`回放已暂停（进度 ${Math.round(state.fraction * 100)}%）`);
  });
  p2Seek.addEventListener("input", () => {
    try {
      atlas.seekTrackFraction(Number(p2Seek.value) / 1000);
    } catch (error) {
      p2Error("调整回放进度", error);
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
    if (p.inGap) p2log("回放到信号中断段：标记停在最后一个真实位置");
  });
  atlas.on("geofence:enter", (p) =>
    p2log("轨迹进入了电子围栏"));
  atlas.on("geofence:exit", (p) =>
    p2log("轨迹离开了电子围栏"));
  atlas.on("geofence:dwell", (p) =>
    p2log(`轨迹在围栏内停留了 ${p.dwellSeconds ?? "?"} 秒`));
  atlas.on("geofence:uncertain", (p) =>
    p2log("信号中断期间无法确定是否进出围栏"));

  // 富资源：模板注册酒店/景点 + 建资源 + 分类筛选
  document.getElementById("p2-resource-btn")!.addEventListener("click", () =>
    void runP2("p2-resource-btn", "富资源演示", async () => {
      if (!applyP2Key()) return;
      const client = atlas.getClient();
      const templates = await client.listResourceCategoryTemplates();
      p2log(`可用类别模板 ${templates.length} 个`);
      const existing = new Set(
        (await client.listResourceCategories()).map((c) => c.id));
      const wanted = ["hotel", "scenic"];
      for (const categoryId of wanted) {
        if (existing.has(categoryId)) {
          p2log("该类别已存在，直接使用");
          continue;
        }
        const template = templates.find((t) => t.id === categoryId);
        if (!template) {
          p2log("有个类别模板不存在，已跳过");
          continue;
        }
        try {
          const category = await atlas.registerResourceCategory({
            id: template.id, name: template.name,
            fields: template.fields ?? [], icon: template.icon,
            detailCard: template.detailCard, filters: template.filters,
          });
          p2log(`类别「${category.name}」已准备好`);
        } catch (error) {
          if (error instanceof AtlasApiError && error.status === 409) {
            p2log("该类别已存在，直接使用");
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
          p2log(`类别未准备好，跳过添加 ${seed.name}`);
          continue;
        }
        const resource = await client.createResource({
          categoryId: seed.categoryId,
          name: seed.name,
          position: seed.position,
          properties: samplePropertiesForFields(category.fields, seed.name),
        });
        p2log(`已添加：${resource.name}`);
      }
      const loaded = await atlas.loadResources({});
p2log(`已在地图上显示 ${loaded.count} 个地点，可按类别筛选、点图标看详情`);
    }));
  document.getElementById("p2-resource-filter")!
    .addEventListener("change", (event) => {
      const categoryId = (event.target as HTMLSelectElement).value;
      const result = atlas.filterResources(
        categoryId ? { categoryId } : {});
      p2log(`筛选后显示 ${result.count} 个地点`);
    });
  atlas.on("resource:click", ({ resource, categoryId }) => {
    const detail = atlas.getResourceDetail(resource.id);
    const rows = detail?.rows
      .map((r) => `${r.label}=${r.value ?? "（空）"}`).join("；");
    p2log(`${resource.name}${rows ? `：${rows}` : ""}`);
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
    texLog("已飞到黄山区域");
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
        texLog("平面地形起伏已打开（黄山真实高程）");
      } else {
        removeRasterLayer(rasterMap, "huangshan-dem");
        atlas.map.easeTo({ pitch: 0 });
        texLog("平面地形起伏已关闭");
      }
    } catch (error) {
      chkTerrain.checked = false;
      texLog(`地形开关失败：${error instanceof Error ? error.message : String(error)}`);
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
        texLog("山体阴影已打开");
      } else {
        removeRasterLayer(rasterMap, "huangshan-dem-hillshade");
        texLog("山体阴影已关闭");
      }
    } catch (error) {
      chkHillshade.checked = false;
      texLog(`山体阴影开关失败：${error instanceof Error ? error.message : String(error)}`);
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
        texLog("影像未加载：目前还没有可用的影像底图包，不造假图层。导入影像包后这里会自动加载。");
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
      texLog("影像底图已加载");
    } catch (error) {
      chkImagery.checked = false;
      texLog(`影像清单查询失败（需要有读取权限的访问密钥）：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  document.getElementById("btn-api")!.addEventListener("click", async () => {
    const client = new AtlasClient({ baseUrl: "", accessKey, retries: 1 });
    try {
      const basemaps = await client.getBasemaps();
log(`底图清单：共 ${Array.isArray(basemaps) ? basemaps.length : "?"} 个可用底图包`);
    } catch (error) {
      log(`底图清单查询失败：${error instanceof Error ? error.message : String(error)}`);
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
  showBanner(`演示页打开失败，请刷新重试（${error instanceof Error ? error.message : String(error)}）`);
  log(`打开失败：${error instanceof Error ? error.message : String(error)}`);
});
