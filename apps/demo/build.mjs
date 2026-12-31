/**
 * demo 构建：esbuild 打包 TS + MapLibre CSS，拷贝 MapLibre Worker。
 * 产物 dist/main.js + dist/main.css + dist/maplibre-gl-worker.mjs，
 * 全部同源本地文件，断网可开，无 CDN。
 * core/web 以源码别名打入（monorepo 内未发布包）；根 workspace
 * install 后亦可改为消费各包 dist，接口不变。
 */
import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

await mkdir(join(here, "dist"), { recursive: true });

await build({
  entryPoints: [join(here, "src/main.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  outfile: join(here, "dist/main.js"),
  alias: {
    "@atlasforge/core": join(here, "../../packages/core/src/index.ts"),
    "@atlasforge/web": join(here, "../../packages/web/src/index.ts"),
    // web 源码不在 demo node_modules 祖先链上；require.resolve 兼容
    // 本地安装与根 workspace hoist 两种布局
    "maplibre-gl": dirname(require.resolve("maplibre-gl/package.json")),
  },
  logLevel: "info",
});

// MapLibre v6 Worker 为独立文件，须同源供给（沙箱/慢网下不走境外源）
const workerSrc = require.resolve("maplibre-gl/dist/maplibre-gl-worker.mjs");
await copyFile(workerSrc, join(here, "dist/maplibre-gl-worker.mjs"));
console.log("copied maplibre-gl-worker.mjs -> dist/");

// dist 自包含：index.html 一并输出（Compose demo 直接挂 dist 为站点根）
const html = await readFile(join(here, "index.html"), "utf8");
await writeFile(join(here, "dist/index.html"), html.replaceAll("./dist/", "./"));
console.log("wrote dist/index.html");
