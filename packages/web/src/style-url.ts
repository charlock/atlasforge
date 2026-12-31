/**
 * 样式 URL 绝对化（MapLibre v6 校验：sprite/glyphs 必须为绝对 URL，
 * 相对路径直接抛 "Invalid sprite URL ..., must be absolute" 并使整份
 * 样式加载失败）。底图包内的 style.json 为可移植性只写相对/根相对
 * 路径（换域名、内网 IP、子路径部署不写死主机名），SDK 在样式提交
 * 给引擎前（transformStyle）按样式文件自身地址统一拼成绝对 URL。
 */
import type { StyleSpecification } from "maplibre-gl";

const PLACEHOLDER = /\{[^}]+\}/g;

/** 已是绝对 URL（含 pmtiles:// 等自定义协议、data:、blob:）则原样返回。 */
function isAbsolute(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//");
}

/**
 * 把单个样式 URL 相对 base 解析为绝对 URL，保留 {z}/{x}/{y}/
 * {fontstack}/{range} 等模板占位符（URL 构造器会把花括号编码，
 * 故先用哨兵替换、解析后还原）。
 */
export function absolutizeUrl(url: string, base: string): string {
  if (!url || isAbsolute(url)) return url;
  const tokens: string[] = [];
  const protectedUrl = url.replace(PLACEHOLDER, (m) => {
    tokens.push(m);
    return `__atlasforge_ph_${tokens.length - 1}__`;
  });
  let resolved: string;
  try {
    resolved = new URL(protectedUrl, base).href;
  } catch {
    return url;
  }
  return resolved.replace(/__atlasforge_ph_(\d+)__/g,
    (_m, i: string) => tokens[Number(i)] ?? _m);
}

/**
 * 返回一份 sprite/glyphs/sources 内全部 URL 已绝对化的样式副本
 * （不修改入参）。base 为样式文件地址（或页面地址）。
 */
export function absolutizeStyleUrls(
  style: StyleSpecification,
  base: string,
): StyleSpecification {
  const next = structuredClone(style) as StyleSpecification & {
    sprite?: string | Array<{ id: string; url: string }>;
    glyphs?: string;
    sources?: Record<string, Record<string, unknown>>;
  };
  if (typeof next.sprite === "string") {
    next.sprite = absolutizeUrl(next.sprite, base);
  } else if (Array.isArray(next.sprite)) {
    next.sprite = next.sprite.map((s) => ({ ...s, url: absolutizeUrl(s.url, base) }));
  }
  if (typeof next.glyphs === "string") {
    next.glyphs = absolutizeUrl(next.glyphs, base);
  }
  for (const source of Object.values(next.sources ?? {})) {
    if (Array.isArray(source.tiles)) {
      source.tiles = source.tiles.map((t) =>
        typeof t === "string" ? absolutizeUrl(t, base) : t);
    }
    if (typeof source.url === "string") {
      source.url = absolutizeUrl(source.url, base);
    }
    // GeoJSON 源的 data 可为 URL 字符串；对象形式不动
    if (typeof source.data === "string") {
      source.data = absolutizeUrl(source.data, base);
    }
  }
  return next;
}
