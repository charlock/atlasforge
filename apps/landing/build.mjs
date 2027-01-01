/**
 * 落地页构建：单文件 HTML（自研 CSS/JS 内联，不引第三方组件代码），
 * 品牌资产与真实截图内容哈希指纹进 dist，index.html 由 nginx no-cache
 * 供给。首屏不加载 MapLibre/Cesium，预算见 test/landing.test.mjs。
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const { copyBrandAssets, applyBrandPlaceholders } =
  await import("../../scripts/brand-assets.mjs");
const dist = join(here, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

const SHOTS = {
  __HERO_DEMO__: "hero-demo.webp",
  __SCENE_3D__: "scene-3d.webp",
  __SCENE_EDITOR__: "scene-editor.webp",
  __SCENE_OFFLINE__: "scene-offline.webp",
};
const shotMap = {};
for (const [placeholder, file] of Object.entries(SHOTS)) {
  const bytes = await readFile(join(here, "assets", file));
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 10);
  const fingerprinted = `${file.slice(0, -5)}-${hash}.webp`;
  await writeFile(join(dist, fingerprinted), bytes);
  shotMap[placeholder] = fingerprinted;
}

const brand = await copyBrandAssets(dist);
let html = await readFile(join(here, "index.html"), "utf8");
for (const [placeholder, file] of Object.entries(shotMap)) {
  html = html.split(placeholder).join(file);
}
html = applyBrandPlaceholders(html, brand);
await writeFile(join(dist, "index.html"), html);
console.log(`wrote dist/index.html gzip=${gzipSync(html).length}B shots=${Object.values(shotMap).join(" ")}`);
