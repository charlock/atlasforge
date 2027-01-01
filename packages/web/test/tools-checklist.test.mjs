import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePersistedToolIds } from "../dist/tools/checklist.js";

const VALID = ["compare", "measures", "export", "draw"];

test("持久化勾选解析：合法 id 保留、未知/重复/非字符串剔除", () => {
  assert.deepEqual(
    parsePersistedToolIds('["measures","draw","measures","nope",3]', VALID),
    ["measures", "draw"]);
  assert.deepEqual(parsePersistedToolIds('["compare"]', VALID), ["compare"]);
});

test("持久化勾选解析：坏数据回退为空，不抛错", () => {
  assert.deepEqual(parsePersistedToolIds(null, VALID), []);
  assert.deepEqual(parsePersistedToolIds("", VALID), []);
  assert.deepEqual(parsePersistedToolIds("{bad json", VALID), []);
  assert.deepEqual(parsePersistedToolIds('{"a":1}', VALID), []);
  assert.deepEqual(parsePersistedToolIds('"measures"', VALID), []);
});
