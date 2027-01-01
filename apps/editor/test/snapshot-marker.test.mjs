import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "../src/main.ts"), "utf8");

/** 取某个 async function 到下一个顶层 async function 之间的源码。 */
function bodyOf(name) {
  const start = src.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `找不到 ${name}`);
  const next = src.indexOf("\nasync function ", start + 1);
  return src.slice(start, next === -1 ? undefined : next);
}

test("快照清单标记取自 currentLayer.currentSnapshotVersion", () => {
  assert.match(
    src,
    /currentLayer\?\.currentSnapshotVersion === snap\.version \? "（当前发布）"/,
  );
});

test("publish 成功即以响应版本同步标记，先于清单刷新", () => {
  const body = bodyOf("publish");
  const publishAt = body.indexOf("client.publishLayer(");
  const syncAt = body.indexOf("layer.currentSnapshotVersion = snap.version");
  const refreshAt = body.indexOf("refreshSnapshots()");
  assert.ok(publishAt !== -1 && syncAt > publishAt, "发布后须同步当前版");
  assert.ok(refreshAt > syncAt, "同步须先于 refreshSnapshots 首帧渲染");
});

test("rollback 成功即同步标记并重渲染清单，随后服务端刷新对齐", () => {
  const body = bodyOf("rollback");
  const rollbackAt = body.indexOf("client.rollbackLayer(");
  const syncAt = body.indexOf("layer.currentSnapshotVersion = version");
  const renderAt = body.indexOf("renderSnapshotList()");
  assert.ok(rollbackAt !== -1 && syncAt > rollbackAt, "回滚后须同步当前版");
  assert.ok(renderAt > syncAt, "同步后须立即重渲染清单标记");
  assert.ok(body.indexOf("refreshSnapshots()") > renderAt,
    "清单/保留区须再以服务端值刷新");
});

test("refreshLayers 换新图层对象后连带重渲染快照清单", () => {
  const body = bodyOf("refreshLayers");
  const freshAt = body.indexOf("currentLayer = fresh");
  const renderAt = body.indexOf("renderSnapshotList()", freshAt);
  assert.ok(freshAt !== -1 && renderAt > freshAt,
    "图层刷新后标记不得停在旧对象版本");
});

test("refreshRetention 以服务端当前版同步标记（切图层不串）", () => {
  const body = bodyOf("refreshRetention");
  assert.match(body,
    /layer\.currentSnapshotVersion = res\.data\.currentSnapshotVersion/);
  assert.match(body, /if \(currentLayer === layer\) renderSnapshotList\(\)/);
});
