/**
 * 离线底图 style 生成（纯逻辑）：把服务端 style.json 的底图源改写为
 * pmtiles:// 本地文件源，glyphs/sprite 改写为包内本地路径，移动默认 2D
 * （剔除 terrain、隐藏 fill-extrusion，除非显式保留 2.5D 挤出）。
 *
 * MapLibre Native 口径（官方 PMTiles 文档，核查见 docs/MOBILE-D3.md）：
 * - Android 11.7+ / iOS 6.10+ 原生支持 pmtiles:// 前缀，本地文件用
 *   pmtiles://file:///绝对路径，Android assets 用 pmtiles://asset://<name>；
 * - pmtiles:// 内的 URL 必须完整指定，不做相对解析；
 * - PMTiles 源不支持 offline pack 下载/缓存（故离线包自研管理）。
 * 本模块只生成 style 对象，不证明真机渲染——真机三项未验证（D3 门禁）。
 */
import type { BBox } from "@atlasforge/core";
import { isRecord, type StyleDocument, type StyleLayer } from "./types.js";
import type { OfflinePackManifest } from "./offline-pack.js";

export class OfflineStyleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfflineStyleError";
  }
}

/**
 * 本地 PMTiles 文件 -> pmtiles:// 源 URL。
 * 接受：file:// URI、绝对路径（/…，自动补 file://）、asset://（Android assets）。
 * 拒绝相对路径与 http(s)（离线包必须是本地文件，在线源不冒充离线）。
 */
export function pmtilesLocalSourceUrl(localFile: string): string {
  if (!localFile) throw new OfflineStyleError("PMTiles 本地文件路径不能为空");
  if (/^https?:\/\//i.test(localFile)) {
    throw new OfflineStyleError(
      `离线包底图必须是本地文件，收到在线 URL：${localFile}（在线 pmtiles://https:// 不冒充离线）`);
  }
  if (localFile.startsWith("pmtiles://")) {
    const inner = localFile.slice("pmtiles://".length);
    if (!/^(file|asset):\/\//.test(inner)) {
      throw new OfflineStyleError(`pmtiles:// 内必须是完整 file:// 或 asset:// URL，收到：${localFile}`);
    }
    return localFile;
  }
  if (localFile.startsWith("file://") || localFile.startsWith("asset://")) {
    return `pmtiles://${localFile}`;
  }
  if (localFile.startsWith("/")) {
    return `pmtiles://file://${encodeURI(localFile)}`;
  }
  throw new OfflineStyleError(
    `PMTiles 路径必须是绝对路径或 file:// URI（MapLibre Native 不解析相对路径），收到：${localFile}`);
}

/** 包内相对路径 -> 本地 file:// URI（packRootUri 为包根目录的 file:// URI 或绝对路径）。 */
export function packFileUri(packRootUri: string, relPath: string): string {
  const root = packRootUri.replace(/\/+$/, "");
  const rel = relPath.replace(/^\/+/, "");
  if (root.startsWith("file://") || root.startsWith("asset://")) {
    return `${root}/${rel.split("/").map(encodeURIComponent).join("/")}`;
  }
  if (root.startsWith("/")) {
    return `file://${encodeURI(root)}/${rel.split("/").map(encodeURIComponent).join("/")}`;
  }
  throw new OfflineStyleError(`离线包根目录必须是绝对路径或 file:// URI，收到：${packRootUri}`);
}

export interface BuildOfflineStyleOptions {
  /** 底图源 id，缺省 "basemap"（与 deploy style.json 一致）。 */
  sourceId?: string;
  /** glyphs 模板本地 URI（含 {fontstack}/{range} 占位）；缺省保留原值并警告。 */
  glyphsUri?: string;
  /** sprite 基路径本地 URI（不带扩展名）；缺省保留原值并警告。 */
  spriteUri?: string;
  /** 保留 fill-extrusion 2.5D 挤出层（缺省 false：移动默认 2D，隐藏挤出）。 */
  keepExtrusion?: boolean;
}

export interface BuiltOfflineStyle {
  style: StyleDocument;
  warnings: string[];
}

/**
 * 以离线包清单 + 包根目录 + 原始 style 生成移动端离线 style：
 * 底图源改 pmtiles://file:// 本地源（带 attribution/minzoom/maxzoom/bounds），
 * 其余在线源明示警告（离线时不可用，不静默保留假装可用）。
 */
export function buildOfflineStyle(
  baseStyle: unknown,
  manifest: OfflinePackManifest,
  packRootUri: string,
  options: BuildOfflineStyleOptions = {},
): BuiltOfflineStyle {
  if (!isRecord(baseStyle) || !isRecord(baseStyle.sources) ||
      !Array.isArray(baseStyle.layers)) {
    throw new OfflineStyleError("基础 style 必须是含 sources 与 layers 的 Style Spec 对象");
  }
  const sourceId = options.sourceId ?? "basemap";
  const warnings: string[] = [];
  const style = JSON.parse(JSON.stringify(baseStyle)) as StyleDocument;
  style.version = 8;

  const basemapUri = packFileUri(packRootUri, manifest.basemap.file);
  style.sources[sourceId] = {
    type: "vector",
    url: pmtilesLocalSourceUrl(basemapUri),
    attribution: manifest.basemap.attribution,
    minzoom: manifest.basemap.minZoom,
    maxzoom: manifest.basemap.maxZoom,
    bounds: manifest.basemap.bounds,
  };
  for (const [id, source] of Object.entries(style.sources)) {
    if (id === sourceId) continue;
    const url = typeof source.url === "string" ? source.url : "";
    const tiles = Array.isArray(source.tiles) ? source.tiles.join(" ") : "";
    if (/https?:\/\//.test(url + tiles)) {
      warnings.push(
        `源 "${id}" 仍是在线 URL，离线时不可用；请将其数据打入离线包或在离线模式隐藏对应图层`);
    }
  }

  if (options.glyphsUri) {
    style.glyphs = options.glyphsUri;
  } else if (manifest.glyphs) {
    // glyphs 模板含 {fontstack}/{range} 占位，不得 URL 编码占位符
    const root = packRootUri.replace(/\/+$/, "");
    style.glyphs = root.startsWith("/")
      ? `file://${encodeURI(root)}/${manifest.glyphs}`
      : `${root}/${manifest.glyphs}`;
  } else if (style.glyphs && /https?:\/\//.test(style.glyphs)) {
    warnings.push("glyphs 仍是在线 URL，离线时文字标签无字形；请把 glyphs 打入离线包");
  }
  if (options.spriteUri) {
    style.sprite = options.spriteUri;
  } else if (manifest.sprite) {
    style.sprite = packFileUri(packRootUri, manifest.sprite);
  } else if (style.sprite && /https?:\/\//.test(style.sprite)) {
    warnings.push("sprite 仍是在线 URL，离线时图标缺失；请把 sprite 打入离线包");
  }

  // 移动默认 2D（D3）：MapLibre Native 正式版无 3D 地形，不承诺地形起伏
  if (style.terrain !== undefined) {
    delete style.terrain;
    warnings.push("已剔除 style.terrain：移动端默认 2D、无 3D 地形（D3 锁定口径）");
  }
  if (!options.keepExtrusion) {
    for (const layer of style.layers as StyleLayer[]) {
      if (layer.type === "fill-extrusion") {
        layer.layout = { ...(layer.layout ?? {}), visibility: "none" };
      }
    }
  }
  return { style, warnings };
}

export interface MinimalStyleOptions {
  attribution: string;
  minZoom: number;
  maxZoom: number;
  bounds?: BBox;
  glyphsUri?: string;
  /** 含文字标签层（需 glyphs）；无 glyphs 时自动省略并警告，不留无字形标签层。 */
  labels?: boolean;
}

/**
 * 无现成 style.json 时的最小离线 style（OpenMapTiles schema 子集，
 * source-layer 与 deploy/data/basemap/style.json 同名）。生产包应优先用
 * 构建流水线产出的 style.json 经 buildOfflineStyle 改写，本函数只作兜底。
 */
export function buildMinimalOfflineStyle(
  pmtilesFileUri: string,
  options: MinimalStyleOptions,
): BuiltOfflineStyle {
  const warnings: string[] = [];
  const layers: StyleLayer[] = [
    { id: "background", type: "background", paint: { "background-color": "#eef1ea" } },
    {
      id: "landcover", type: "fill", source: "basemap", "source-layer": "landcover",
      paint: { "fill-color": "#dde8d5", "fill-opacity": 0.7 },
    },
    {
      id: "park", type: "fill", source: "basemap", "source-layer": "park",
      paint: { "fill-color": "#cfe3c0", "fill-opacity": 0.8 },
    },
    {
      id: "water", type: "fill", source: "basemap", "source-layer": "water",
      paint: { "fill-color": "#a9cdea" },
    },
    {
      id: "building", type: "fill", source: "basemap", "source-layer": "building",
      minzoom: 13,
      paint: { "fill-color": "#d8cfc4", "fill-opacity": 0.92, "fill-outline-color": "#b8ab9c" },
    },
    {
      id: "road", type: "line", source: "basemap", "source-layer": "transportation",
      layout: { "line-cap": "round", "line-join": "round" },
      paint: {
        "line-color": "#ffffff",
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, 0.7, 14, 5],
      },
    },
    {
      id: "boundary", type: "line", source: "basemap", "source-layer": "boundary",
      paint: { "line-color": "#9a8fb5", "line-dasharray": [4, 2], "line-opacity": 0.7 },
    },
  ];
  const wantLabels = options.labels ?? true;
  if (wantLabels && options.glyphsUri) {
    layers.push(
      {
        id: "road-label", type: "symbol", source: "basemap",
        "source-layer": "transportation_name", minzoom: 12,
        layout: {
          "symbol-placement": "line",
          "text-field": ["coalesce", ["get", "name:zh"], ["get", "name"]],
          "text-font": ["Noto Sans Regular"], "text-size": 11,
        },
        paint: { "text-color": "#5c5546", "text-halo-color": "#ffffff", "text-halo-width": 1.2 },
      },
      {
        id: "place-label", type: "symbol", source: "basemap", "source-layer": "place",
        layout: {
          "text-field": ["coalesce", ["get", "name:zh"], ["get", "name"]],
          "text-font": ["Noto Sans Regular"], "text-size": 12,
        },
        paint: { "text-color": "#333333", "text-halo-color": "#ffffff", "text-halo-width": 1.2 },
      },
    );
  } else if (wantLabels) {
    warnings.push("未提供 glyphsUri，已省略文字标签层（无字形时标签层只会报错/空白，明示省略）");
  }
  const style: StyleDocument = {
    version: 8,
    name: "AtlasForge Offline Basemap (minimal)",
    ...(options.glyphsUri ? { glyphs: options.glyphsUri } : {}),
    sources: {
      basemap: {
        type: "vector",
        url: pmtilesLocalSourceUrl(pmtilesFileUri),
        attribution: options.attribution,
        minzoom: options.minZoom,
        maxzoom: options.maxZoom,
        ...(options.bounds ? { bounds: options.bounds } : {}),
      },
    },
    layers,
  };
  return { style, warnings };
}
