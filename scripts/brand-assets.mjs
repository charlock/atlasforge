/**
 * 品牌资产（logo/favicon/og）构建拷贝：canonical 在 deploy/data/brand/
 * （logo.svg 为主人上传 SVG 清洗版，PNG/ico/og 由其渲染）。
 * 全部内容哈希指纹命名进 dist，index.html 占位符替换为指纹文件名，
 * nginx immutable 缓存；另放一份无指纹 favicon.ico 供浏览器默认请求。
 */
import { createHash } from "node:crypto";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const brandDir = join(dirname(fileURLToPath(import.meta.url)),
  "../deploy/data/brand");

const ASSETS = {
  __LOGO_SVG__: "logo.svg",
  __FAVICON_32__: "favicon-32.png",
  __APPLE_TOUCH__: "apple-touch-icon.png",
  __ICON_192__: "icon-192.png",
  __ICON_512__: "icon-512.png",
  __OG_IMAGE__: "og-image.png",
};

export async function copyBrandAssets(dist) {
  const map = {};
  for (const [placeholder, file] of Object.entries(ASSETS)) {
    const bytes = await readFile(join(brandDir, file));
    const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 10);
    const dot = file.lastIndexOf(".");
    const fingerprinted = `${file.slice(0, dot)}-${hash}${file.slice(dot)}`;
    await writeFile(join(dist, fingerprinted), bytes);
    map[placeholder] = fingerprinted;
  }
  await copyFile(join(brandDir, "favicon.ico"), join(dist, "favicon.ico"));
  return map;
}

export function applyBrandPlaceholders(html, map) {
  let out = html;
  for (const [placeholder, file] of Object.entries(map)) {
    out = out.split(placeholder).join(file);
  }
  if (/__[A-Z_0-9]+__/.test(out)) throw new Error("品牌资产占位符未替换完");
  return out;
}
