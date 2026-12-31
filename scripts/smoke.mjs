// AtlasForge phase-0 smoke: API in dev-memory mode (explicitly degraded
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

  const stub = await fetch(`http://127.0.0.1:${PORT}/api/v1/layers`, { headers: { Authorization: `Bearer ${KEY}` } });
  if (stub.status !== 501) fail(`phase-1 stub expected 501, got ${stub.status}`);
  console.log("phase-1 stub 501 explicit ok");

  for (const f of ["apps/demo/dist/index.html", "apps/demo/dist/main.js"]) {
    if (!existsSync(f)) fail(`demo artifact missing ${f} (run npm run build first)`);
  }
  console.log("demo dist artifacts ok");

  const v = spawnSync("python3", ["pipeline/verify_pmtiles.py", "deploy/data/pmtiles/lujiazui-sample.pmtiles"], { encoding: "utf8" });
  if (v.status !== 0) fail(`pmtiles verify failed: ${v.stdout} ${v.stderr}`);
  console.log("pmtiles sample verify ok");
  console.log("SMOKE PASS (dev-memory mode; Compose/PostGIS/RustFS/Martin not exercised)");
} finally {
  api.kill();
}
