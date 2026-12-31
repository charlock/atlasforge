// AtlasForge phase-1 smoke: API in dev-memory mode (explicitly degraded
// without PostGIS/RustFS) + demo build artifacts + PMTiles sample verify.
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const PORT = 3107;
const KEY = "smoke-bootstrap-key-not-a-secret";
const env = { ...process.env, PORT: String(PORT), HOST: "127.0.0.1", ATLASFORGE_BOOTSTRAP_KEY: KEY };
delete env.DATABASE_URL;
const api = spawn("node", ["services/api/src/server.mjs"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
api.stdout.on("data", (d) => (log += d));
api.stderr.on("data", (d) => (log += d));

const fail = (msg) => { console.error(`SMOKE FAIL: ${msg}\n${log}`); api.kill(); process.exit(1); };
const wait = async () => {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/health`); if (r.ok) return r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  fail("api did not start");
};

try {
  const health = await wait();
  if (health.status !== "degraded") fail(`expected degraded without DB/RustFS, got ${health.status}`);
  console.log("health degraded explicit:", JSON.stringify(health.checks ?? health));

  const noKey = await fetch(`http://127.0.0.1:${PORT}/api/v1/basemap/packages`);
  if (noKey.status !== 401) fail(`unauthenticated expected 401, got ${noKey.status}`);
  console.log("unauthenticated default-deny 401 ok");

  const pkgs = await fetch(`http://127.0.0.1:${PORT}/api/v1/basemap/packages`, { headers: { Authorization: `Bearer ${KEY}` } });
  const body = await pkgs.json();
  const list = body.packages ?? body.data ?? [];
  if (!pkgs.ok || !list.some((p) => (p.id ?? p.name) === "lujiazui-sample")) fail(`sample package missing: ${JSON.stringify(body).slice(0, 300)}`);
  console.log("basemap packages ok:", list.map((p) => p.id ?? p.name).join(","));

  const auth = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };
  const layers = await fetch(`http://127.0.0.1:${PORT}/api/v1/layers`, { headers: auth });
  if (!layers.ok) fail(`phase-1 layers expected 200, got ${layers.status}`);
  const created = await fetch(`http://127.0.0.1:${PORT}/api/v1/layers`, { method: "POST", headers: auth, body: JSON.stringify({ name: "smoke-layer", geometryType: "point" }) });
  const layer = (await created.json()).data;
  if (created.status !== 201 || !layer?.id) fail(`layer create failed ${created.status}`);
  const feat = await fetch(`http://127.0.0.1:${PORT}/api/v1/layers/${layer.id}/features`, { method: "POST", headers: auth, body: JSON.stringify({ features: [{ type: "Feature", geometry: { type: "Point", coordinates: [121.5, 31.24] }, properties: { name: "smoke" } }] }) });
  if (feat.status !== 201) fail(`feature create failed ${feat.status}`);
  const pub = await fetch(`http://127.0.0.1:${PORT}/api/v1/layers/${layer.id}/publish`, { method: "POST", headers: auth, body: "{}" });
  if (pub.status !== 201) fail(`publish failed ${pub.status}`);
  console.log("phase-1 layer/feature/publish ok");

  const poly = { type: "Polygon", coordinates: [[[121.49, 31.23], [121.51, 31.23], [121.51, 31.25], [121.49, 31.25], [121.49, 31.23]]] };
  const topo = await fetch(`http://127.0.0.1:${PORT}/api/v1/topology/contains`, { method: "POST", headers: auth, body: JSON.stringify({ a: poly, b: { type: "Point", coordinates: [121.5, 31.24] } }) });
  const topoBody = await topo.json();
  if (!topo.ok || topoBody.data?.result !== true) fail(`phase-2 topology contains failed ${topo.status}: ${JSON.stringify(topoBody).slice(0, 300)}`);
  const tpl = await fetch(`http://127.0.0.1:${PORT}/api/v1/resource-categories/templates`, { headers: auth });
  if (!tpl.ok) fail(`phase-2 resource templates expected 200, got ${tpl.status}`);
  console.log("phase-2 topology/resource templates ok");

  const { readdirSync } = await import("node:fs");
  for (const app of ["apps/demo/dist", "apps/editor/dist"]) {
    const files = existsSync(app) ? readdirSync(app) : [];
    if (!files.includes("index.html") || !files.some((f) => /^main-[A-Za-z0-9]+\.js$/.test(f))) {
      fail(`${app} fingerprinted artifacts missing: ${files.join(",")} (run npm run build first)`);
    }
  }
  console.log("demo/editor dist artifacts ok");

  const v = spawnSync("python3", ["pipeline/verify_pmtiles.py", "deploy/data/pmtiles/lujiazui-sample.pmtiles"], { encoding: "utf8" });
  if (v.status !== 0) fail(`pmtiles verify failed: ${v.stdout} ${v.stderr}`);
  console.log("pmtiles sample verify ok");
  console.log("SMOKE PASS (dev-memory mode; Compose/PostGIS/RustFS/Martin not exercised)");
} finally {
  api.kill();
}
