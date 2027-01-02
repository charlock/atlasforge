import { test } from "node:test";
import assert from "node:assert/strict";
import { DRAW_STYLE } from "../dist/draw-style.js";

// 基准 = 测量插件现值；绘制编辑/编辑器/画圈/吸附/路线共用，防漂移
test("DRAW_STYLE 与测量绘制数值一致", () => {
  assert.deepEqual({ ...DRAW_STYLE }, {
    lineWidth: 2,
    completedLineWidth: 3,
    fillOpacity: 0.1,
    vertexRadius: 3,
    vertexActiveRadius: 5,
    vertexStrokeWidth: 2,
    midPointRadius: 3,
  });
});
