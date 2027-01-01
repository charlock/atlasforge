/**
 * editor 构建：esbuild 打包 TS + MapLibre CSS，拷贝 MapLibre Worker。
 * 产物全部带内容哈希指纹（main-<hash>.js/css、maplibre-gl-worker-<hash>.js），
 * index.html 引用指纹文件且由 nginx 以 no-cache 供给——普通刷新即拿到
 * 新版，不会被浏览器/Cloudflare 旧缓存（曾 max-age=14400）困住。
 * 全部同源本地文件，断网可开，无 CDN。
 */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { copyBrandAssets, applyBrandPlaceholders } =
  await import("../../scripts/brand-assets.mjs");
const require = createRequire(import.meta.url);
const dist = join(here, "dist");

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

// MapLibre v6 Worker 独立文件同源供给；.js 后缀保证 JavaScript MIME
// （nginx 默认 mime.types 无 .mjs 会以 octet-stream 供给被浏览器拒绝）。
const workerSrc = require.resolve("maplibre-gl/dist/maplibre-gl-worker.mjs");
const workerBytes = await readFile(workerSrc);
const workerHash = createHash("sha256").update(workerBytes).digest("hex").slice(0, 10);
const workerFile = `maplibre-gl-worker-${workerHash}.js`;
await copyFile(workerSrc, join(dist, workerFile));
console.log(`copied worker -> dist/${workerFile}`);

const result = await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  outdir: dist,
  entryNames: "main-[hash]",
  // 第 3 期：Cesium 经 SDK 动态 import，splitting 切独立 chunk 懒加载，
  // 不进编辑器默认包；minify 同 demo。chunk 指纹命名走 nginx immutable。
  minify: true,
  splitting: true,
  chunkNames: "chunk-[hash]",
  define: { __ATLAS_WORKER_FILE__: JSON.stringify(workerFile) },
  alias: {
    "@atlasforge/core": join(here, "../../packages/core/src/index.ts"),
    "@atlasforge/web": join(here, "../../packages/web/src/index.ts"),
    "maplibre-gl": dirname(require.resolve("maplibre-gl/package.json")),
    "cesium": dirname(require.resolve("cesium/package.json")),
    // maplibre-gl-compare 依赖 Node events，浏览器用 polyfill 同源打包
    "events": require.resolve("events/events.js"),
  },
  logLevel: "info",
  metafile: true,
});

const outputs = Object.keys(result.metafile.outputs).map((p) => p.split("/").pop());
const mainJs = outputs.find((f) => /^main-.*\.js$/.test(f));
const mainCss = outputs.find((f) => /^main-.*\.css$/.test(f));
if (!mainJs || !mainCss) throw new Error(`指纹产物缺失: ${outputs.join(",")}`);

const brand = await copyBrandAssets(dist);
const html = await readFile(join(here, "index.html"), "utf8");
await writeFile(join(dist, "index.html"),
  applyBrandPlaceholders(html, brand)
    .replace("./dist/main.js", `./${mainJs}`).replace("./dist/main.css", `./${mainCss}`));
console.log(`wrote dist/index.html -> ${mainJs}, ${mainCss}, ${workerFile}`);
console.log("dist:", (await readdir(dist)).join(" "));
