/**
 * Cesium 三维底图（纯逻辑，可单测）：默认同源栅格底图配置解析。
 *
 * 背景：Cesium 不能消费 MapLibre 矢量样式，此前三维默认无影像、
 * 地面纯色（主人 2027-01-02 截图实测「3维时无法看到底图」）。
 * 底图瓦片由 pipeline/render_basemap_raster.py 在构建期从自有离线
 * 矢量包（PMTiles）+ 同一份 style.json 渲染为 PNG XYZ 瓦片，同源
 * 供给于 /basemap-raster/（零境外请求、不用 ion、不抓取境外瓦片；
 * OSM 数据 ODbL，署名经 credit 呈现）。覆盖范围仅为离线包 bounds，
 * 范围外为纯色地面并在状态 note 明示，不假装有影像。
 *
 * 配置口径（CesiumPluginOptions.basemap）：
 * - 缺省（undefined）：启用默认同源底图（DEFAULT_CESIUM_BASEMAP）；
 * - false / null：关闭底图（纯色地面，业务自担明示）；
 * - 对象：与默认合并覆盖（urlTemplate/rectangle/level/credit 等），
 *   私有化部署换自有区域包时传自己的模板与范围。
 * imageryUrlTemplate 仍为底图之上的叠加层（如黄山 hillshade），
 * 与底图不冲突：底图先作 baseLayer，叠加层后加。
 */

export interface CesiumBasemapOptions {
  /** 同源 XYZ 瓦片模板（{z}/{x}/{y}）。 */
  urlTemplate: string;
  /** 覆盖范围 [west, south, east, north]（度）；范围外不请求。 */
  rectangle?: [number, number, number, number] | null;
  minimumLevel?: number;
  maximumLevel?: number;
  /** 瓦片像素尺寸（渲染包为 512）；缺省 512。 */
  tileSize?: number;
  credit?: string;
  alpha?: number;
}

export interface CesiumBasemapState {
  enabled: boolean;
  urlTemplate: string | null;
  rectangle: [number, number, number, number] | null;
  minimumLevel: number | null;
  maximumLevel: number | null;
  credit: string | null;
  note: string;
}

/**
 * 默认同源底图：陆家嘴离线包渲染的栅格瓦片（z10–15，512px）。
 * bounds 与 deploy/data/basemap-raster/manifest.json 一致；
 * 换区域包时经 basemap 选项覆盖，不要改这里冒充覆盖。
 */
export const DEFAULT_CESIUM_BASEMAP: Required<
  Omit<CesiumBasemapOptions, "alpha">> & { alpha: number } = {
  urlTemplate: "/basemap-raster/{z}/{x}/{y}.png",
  rectangle: [121.47, 31.22, 121.53, 31.26],
  // 只用最高级别：低级别父瓦片覆盖面远超矩形，矩形外地形采样
  // 边缘像素拉伸成条纹（主人 2027-01-02 截图）；z15 共 36 张，
  // 远近视图都可承受，矩形外干净纯色。
  minimumLevel: 15,
  maximumLevel: 15,
  tileSize: 512,
  credit: "© OpenStreetMap contributors",
  alpha: 1,
};

/** 解析 basemap 选项：缺省默认启用，false/null 关闭，对象合并覆盖。 */
export function resolveCesiumBasemap(
  basemap: Partial<CesiumBasemapOptions> | false | null | undefined,
): CesiumBasemapOptions | null {
  if (basemap === false || basemap === null) return null;
  return { ...DEFAULT_CESIUM_BASEMAP, ...(basemap ?? {}) };
}

export function cesiumBasemapState(
  resolved: CesiumBasemapOptions | null,
): CesiumBasemapState {
  if (!resolved) {
    return {
      enabled: false, urlTemplate: null, rectangle: null,
      minimumLevel: null, maximumLevel: null, credit: null,
      note: "三维底图已关闭（basemap: false），地面为纯色",
    };
  }
  const rect = resolved.rectangle ?? null;
  return {
    enabled: true,
    urlTemplate: resolved.urlTemplate,
    rectangle: rect,
    minimumLevel: resolved.minimumLevel ?? null,
    maximumLevel: resolved.maximumLevel ?? null,
    credit: resolved.credit ?? null,
    note: rect
      ? `三维底图为本站离线包渲染的地图（道路/水系/建筑/中文标签），` +
        `覆盖范围 ${rect.map((v) => v.toFixed(3)).join(", ")}，` +
        `范围外为纯色地面（无影像数据，明示）`
      : "三维底图为本站供给的栅格瓦片",
  };
}
