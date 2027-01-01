import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../index.html"), "utf8");

test("首屏预算：HTML+CSS+JS gzip ≤180KB，不加载重引擎", () => {
  assert.ok(gzipSync(src).length <= 180 * 1024, `gzip=${gzipSync(src).length}`);
  assert.doesNotMatch(src, /(?:src|href)="[^"]*(?:cesium|maplibre)/i, "不加载重引擎资源");
  assert.doesNotMatch(src, /https?:\/\/(?!maps\.satank\.cn)/, "零境外资源引用");
});

test("双 CTA 与状态徽章真实口径", () => {
  assert.match(src, /href="\/demo\/"/);
  assert.match(src, /href="\/editor\/"/);
  assert.match(src, /把整张地图/);
  assert.match(src, /真机未验证/);
  assert.match(src, /prefers-reduced-motion/);
});

test("构建产物指纹资产齐全（build 后）", () => {
  const dist = join(here, "../dist/index.html");
  if (!existsSync(dist)) return; // 未构建时跳过，CI 顺序 build→test
  const html = readFileSync(dist, "utf8");
  assert.doesNotMatch(html, /__[A-Z_0-9]+__/);
  assert.match(html, /hero-demo-[a-f0-9]{10}\.webp/);
  assert.match(html, /logo-[a-f0-9]{10}\.svg/);
});
