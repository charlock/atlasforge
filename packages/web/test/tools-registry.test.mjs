import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "../dist/tools/registry.js";

const ctx = () => ({
  map: {}, container: {}, style: "/basemap/style.json",
  emit: () => {}, options: {},
});
const def = (id, load) => ({
  manifest: {
    id, name: id, version: "1.0.0", dependencies: [],
    origin: "builtin",
  },
  load,
});

test("register/enable/disable/unregister 插拔清理", async () => {
  const states = [];
  const reg = new ToolRegistry(ctx, (s) => states.push(`${s.manifest.id}:${s.state}`));
  let disposed = 0;
  reg.register(def("a", async () => () => ({
    dispose: () => { disposed++; },
    api: { ping: () => "pong" },
  })));
  assert.equal(reg.get("a").state, "registered");
  assert.equal(reg.api("a"), null);
  const on = await reg.enable("a");
  assert.equal(on.state, "enabled");
  assert.equal(reg.api("a").ping(), "pong");
  reg.disable("a");
  assert.equal(disposed, 1);
  assert.equal(reg.get("a").state, "disabled");
  assert.equal(reg.api("a"), null);
  // 再次启用可用（插拔往返）
  await reg.enable("a");
  assert.equal(reg.isEnabled("a"), true);
  assert.equal(reg.unregister("a"), true);
  assert.equal(disposed, 2);
  assert.equal(reg.get("a"), null);
  assert.equal(reg.unregister("a"), false);
  assert.ok(states.includes("a:enabled"));
});

test("单插件加载失败隔离：error 明示、其余可用、可重试", async () => {
  const reg = new ToolRegistry(ctx);
  let fail = true;
  reg.register(def("bad", async () => {
    if (fail) throw new Error("chunk 加载失败（模拟）");
    return () => ({ dispose: () => {} });
  }));
  reg.register(def("good", async () => () => ({ dispose: () => {} })));
  const bad = await reg.enable("bad");
  assert.equal(bad.state, "error");
  assert.match(bad.error, /模拟/);
  const good = await reg.enable("good");
  assert.equal(good.state, "enabled");
  fail = false;
  assert.equal((await reg.enable("bad")).state, "enabled");
});

test("全部停用与加载中停用不残留", async () => {
  const reg = new ToolRegistry(ctx);
  let disposed = 0;
  reg.register(def("slow", () => new Promise((resolve) =>
    setTimeout(() => resolve(() => ({
      dispose: () => { disposed++; },
    })), 30))));
  reg.register(def("b", async () => () => ({
    dispose: () => { disposed++; },
  })));
  const pending = reg.enable("slow");
  reg.disable("slow"); // 加载中停用
  await pending;
  assert.equal(disposed, 1); // 迟到句柄被清理
  assert.equal(reg.isEnabled("slow"), false);
  await reg.enable("b");
  reg.disableAll();
  assert.equal(reg.list().every((s) => s.state !== "enabled"), true);
});

test("重复注册与未注册启用明确报错", async () => {
  const reg = new ToolRegistry(ctx);
  reg.register(def("a", async () => () => ({ dispose: () => {} })));
  assert.throws(() => reg.register(def("a", async () => () => ({ dispose: () => {} }))));
  await assert.rejects(() => reg.enable("nope"));
});
