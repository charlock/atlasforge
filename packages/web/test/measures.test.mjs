import { test } from "node:test";
import assert from "node:assert/strict";
import {
  formatMeasurement, measurementsFromFeatures,
} from "../dist/tools/adapters/measures.js";

test("测量结果单位日常化（m/km、㎡/km²）", () => {
  assert.equal(formatMeasurement("1.23 km"), "1.23 km");
  assert.equal(formatMeasurement("456.78 m"), "456.78 m");
  assert.equal(formatMeasurement("12,345.67 m²"), "12,345.67 ㎡");
  assert.equal(formatMeasurement("0.12 km²"), "0.12 km²");
  assert.equal(formatMeasurement("89.90 ha"), "0.9 km²");
  assert.equal(formatMeasurement("12.50 a"), "1,250 ㎡");
});

test("从标签要素提取测量结果（空/异常不造假）", () => {
  assert.deepEqual(measurementsFromFeatures({ features: [] }), []);
  assert.deepEqual(measurementsFromFeatures(null), []);
  assert.deepEqual(
    measurementsFromFeatures({
      features: [
        { properties: { measurement: "1.23 km" } },
        { properties: { measurement: "0.12 km²" } },
        { properties: {} },
      ],
    }),
    ["1.23 km", "0.12 km²"]);
});
