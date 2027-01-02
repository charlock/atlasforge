import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { absolutizeStyleUrls, absolutizeUrl } from "../dist/style-url.js";

const BASE = "https://maps.example.test/basemap/style.json";

test("absolutizeUrl: 相对/根相对解析，占位符保留，绝对与自定义协议不动", () => {
  assert.equal(absolutizeUrl("./sprites/sprite", BASE),
    "https://maps.example.test/basemap/sprites/sprite");
  assert.equal(absolutizeUrl("/martin/pkg/{z}/{x}/{y}", BASE),
    "https://maps.example.test/martin/pkg/{z}/{x}/{y}");
  assert.equal(absolutizeUrl("./glyphs-v2/{fontstack}/{range}.pbf", BASE),
    "https://maps.example.test/basemap/glyphs-v2/{fontstack}/{range}.pbf");
  assert.equal(absolutizeUrl("https://cdn.example.test/sprite", BASE),
    "https://cdn.example.test/sprite");
  assert.equal(absolutizeUrl("pmtiles://../pmtiles/a.pmtiles", BASE),
    "pmtiles://../pmtiles/a.pmtiles");
});

function collectUrls(style) {
  const urls = [];
  if (typeof style.sprite === "string") urls.push(style.sprite);
  if (Array.isArray(style.sprite)) urls.push(...style.sprite.map((s) => s.url));
  if (style.glyphs) urls.push(style.glyphs);
  for (const src of Object.values(style.sources ?? {})) {
    if (Array.isArray(src.tiles)) urls.push(...src.tiles);
    if (typeof src.url === "string") urls.push(src.url);
    if (typeof src.data === "string") urls.push(src.data);
  }
  return urls;
}

test("样例 style.json: 变换后无相对 URL，sprite/glyph 文件真实存在", () => {
  const stylePath = fileURLToPath(
    new URL("../../../deploy/data/basemap/style.json", import.meta.url));
  const raw = JSON.parse(readFileSync(stylePath, "utf8"));
  // 第 3 期 glyph 生产字体已供给：字段存在且指向真实 PBF（见下）
  assert.equal(raw.glyphs, "./glyphs-v2/{fontstack}/{range}.pbf");
  const style = absolutizeStyleUrls(raw, BASE);
  const urls = collectUrls(style);
  assert.ok(urls.length >= 2, "至少 sprite + tiles");
  for (const url of urls) {
    assert.match(url, /^https?:\/\//, `URL 必须为绝对地址: ${url}`);
  }
  assert.equal(style.sprite, "https://maps.example.test/basemap/sprites-v2/sprite");
  // sprite 指向的同源文件在仓内真实存在（json/png 及 @2x）
  const spritesDir = fileURLToPath(
    new URL("../../../deploy/data/basemap/sprites-v2/", import.meta.url));
  for (const f of ["sprite.json", "sprite.png", "sprite@2x.json", "sprite@2x.png"]) {
    assert.ok(existsSync(spritesDir + f), `缺失 sprite 文件 ${f}`);
  }
  assert.equal(style.glyphs,
    "https://maps.example.test/basemap/glyphs-v2/{fontstack}/{range}.pbf");
  // glyph PBF 真实存在：两 fontstack 的 ASCII/中文/空区间抽查
  const glyphsDir = fileURLToPath(
    new URL("../../../deploy/data/basemap/glyphs/", import.meta.url));
  for (const stack of ["Noto Sans Regular", "Noto Sans Bold"]) {
    for (const range of ["0-255", "19968-20223", "65280-65535"]) {
      assert.ok(existsSync(`${glyphsDir}${stack}/${range}.pbf`),
        `缺失 glyph 文件 ${stack}/${range}.pbf`);
    }
  }
  assert.ok(existsSync(`${glyphsDir}LICENSE.txt`), "缺失 glyph LICENSE.txt");
  // 入参不被修改
  assert.equal(raw.sprite, "./sprites-v2/sprite");
});
