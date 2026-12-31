/**
 * 离线包自研管理（纯逻辑）：清单校验、文件清单哈希核对、版本比较与升级计划、
 * 导入校验。文件 IO 与哈希计算经适配器接口注入——真机接 RNFS/expo-file-system
 * + expo-crypto 或 quick-crypto，桌面 Node 接 fs/crypto，逻辑本体不绑平台。
 *
 * 包形态（目录或解压后的目录）：
 *   manifest.json            本清单（format=atlasforge-offline-pack）
 *   basemap.pmtiles          底图单文件（pmtiles://file:// 本地源）
 *   style.json               底图样式（sources.basemap 将被改写为本地源）
 *   glyphs/{fontstack}/{range}.pbf、sprites/sprite[.json|.png]（可选）
 *   data/<layer>.geojson     图层快照导出（离线查询数据源）
 *   scenes/<name>.json       Scene 协议场景（可选）
 * 底图 manifest 字段与 pipeline/make_manifest.py 产物对齐（name/version/
 * crs/file/bytes/sha256/minZoom/maxZoom/bounds/center/attribution），
 * 既有 basemap manifest.json 可经 normalizeBasemapManifest 直接收编。
 * PMTiles 源不走 MapLibre Native offline pack 下载/缓存（官方明示不支持），
 * 故离线包由本模块自研管理，不依赖绑定 OfflineManager。
 */
import type { BBox, LngLat } from "@atlasforge/core";
import { isRecord, issueList, type ValidationResult } from "./types.js";

export const OFFLINE_PACK_FORMAT = "atlasforge-offline-pack";
export const OFFLINE_PACK_FORMAT_VERSION = 1;

export interface PackFileEntry {
  /** 包内相对路径（POSIX 分隔，不以 / 开头，不含 ..）。 */
  path: string;
  bytes: number;
  /** 小写 hex sha256。 */
  sha256: string;
}

export interface PackBasemap {
  file: string;
  bytes: number;
  sha256: string;
  tileType?: string;
  tileCompression?: string;
  minZoom: number;
  maxZoom: number;
  bounds: BBox;
  center: LngLat;
  centerZoom?: number;
  tileCount?: number;
  attribution: string;
}

export interface PackDataEntry {
  /** 图层 id（离线查询与渲染的 layerId）。 */
  id: string;
  file: string;
  kind: "snapshot" | "geojson";
  snapshotId?: string;
  snapshotVersion?: number | string;
  featureCount?: number;
  bytes?: number;
  sha256?: string;
}

export interface OfflinePackManifest {
  format: typeof OFFLINE_PACK_FORMAT;
  formatVersion: number;
  name: string;
  /** 包版本：日期版（2026.12.31）或语义版（1.2.0），比较规则见 comparePackVersions。 */
  version: string;
  /** D1 锁定 WGS84 单包；GCJ-02 包须构建期双包另行拍板，此处拒绝混入。 */
  crs: "EPSG:4326" | "WGS84";
  basemap: PackBasemap;
  styleFile: string;
  /** glyphs 模板相对路径，如 "glyphs/{fontstack}/{range}.pbf"；缺省则标签层无字形。 */
  glyphs?: string;
  /** sprite 基路径（不带扩展名），如 "sprites/sprite"。 */
  sprite?: string;
  data?: PackDataEntry[];
  scenes?: Array<{ id: string; file: string }>;
  /** 全量文件清单（含 basemap/style/data 本体），导入时逐个核字节数与哈希。 */
  files: PackFileEntry[];
  attribution: string;
  license?: string;
  createdAt?: string;
  [key: string]: unknown;
}

const SHA256_RE = /^[0-9a-f]{64}$/;

function isSafePackPath(p: unknown): p is string {
  return typeof p === "string" && p.length > 0 && !p.startsWith("/") &&
    !p.includes("\\") && !p.split("/").includes("..") && !p.includes("\0");
}

function checkSha(v: unknown, path: string, err: (p: string, m: string) => void): void {
  if (typeof v !== "string" || !SHA256_RE.test(v)) {
    err(path, "必须是 64 位小写 hex sha256");
  }
}

/** 校验离线包清单结构（不读文件本体）。 */
export function validateOfflinePackManifest(input: unknown): ValidationResult {
  const { err, warn, result } = issueList();
  if (!isRecord(input)) {
    err("$", "离线包清单必须是 JSON 对象");
    return result();
  }
  if (input.format !== OFFLINE_PACK_FORMAT) {
    err("$.format", `必须是 "${OFFLINE_PACK_FORMAT}"，收到 ${JSON.stringify(input.format)}`);
  }
  if (typeof input.formatVersion !== "number" ||
      input.formatVersion > OFFLINE_PACK_FORMAT_VERSION) {
    err("$.formatVersion",
      `清单格式版本 ${JSON.stringify(input.formatVersion)} 高于 SDK 支持的 ${OFFLINE_PACK_FORMAT_VERSION}，请升级 SDK，不静默误读`);
  }
  if (typeof input.name !== "string" || !input.name) err("$.name", "必须是非空字符串");
  if (typeof input.version !== "string" || !input.version) err("$.version", "必须是非空字符串");
  if (input.crs !== "EPSG:4326" && input.crs !== "WGS84") {
    err("$.crs",
      `D1 锁定 WGS84 单包，crs 必须是 "EPSG:4326"，收到 ${JSON.stringify(input.crs)}；GCJ-02 须构建期双包，不做运行时偏移`);
  }
  if (typeof input.attribution !== "string" || !input.attribution) {
    err("$.attribution", "必须声明数据署名（OSM 数据为 © OpenStreetMap contributors，界面须实际显示）");
  }
  if (!isSafePackPath(input.styleFile)) err("$.styleFile", "必须是包内相对路径，如 \"style.json\"");

  const bm = input.basemap;
  if (!isRecord(bm)) {
    err("$.basemap", "必须是对象（底图 PMTiles 描述）");
  } else {
    if (!isSafePackPath(bm.file) || !(bm.file as string).endsWith(".pmtiles")) {
      err("$.basemap.file", "必须是包内 .pmtiles 相对路径");
    }
    if (typeof bm.bytes !== "number" || bm.bytes <= 0) err("$.basemap.bytes", "必须是正数");
    checkSha(bm.sha256, "$.basemap.sha256", err);
    if (typeof bm.minZoom !== "number" || typeof bm.maxZoom !== "number" ||
        bm.minZoom > bm.maxZoom) {
      err("$.basemap.minZoom/maxZoom", "必须是数字且 minZoom <= maxZoom");
    }
    if (!Array.isArray(bm.bounds) || bm.bounds.length !== 4 ||
        !bm.bounds.every((n) => typeof n === "number" && Number.isFinite(n))) {
      err("$.basemap.bounds", "必须是 [west, south, east, north]");
    }
    if (!Array.isArray(bm.center) || bm.center.length < 2) {
      err("$.basemap.center", "必须是 [lng, lat]");
    }
    if (typeof bm.attribution !== "string" || !bm.attribution) {
      err("$.basemap.attribution", "底图署名必填（进 style source attribution）");
    }
  }

  if (!Array.isArray(input.files) || input.files.length === 0) {
    err("$.files", "必须是非空文件清单（导入逐个核字节数与哈希）");
  } else {
    const seen = new Set<string>();
    input.files.forEach((f, i) => {
      const p = `$.files[${i}]`;
      if (!isRecord(f)) { err(p, "必须是对象"); return; }
      if (!isSafePackPath(f.path)) err(`${p}.path`, "必须是包内相对路径（禁绝对路径与 ..）");
      else if (seen.has(f.path)) err(`${p}.path`, `文件路径重复：${f.path}`);
      else seen.add(f.path);
      if (typeof f.bytes !== "number" || f.bytes < 0) err(`${p}.bytes`, "必须是非负数");
      checkSha(f.sha256, `${p}.sha256`, err);
    });
    if (isRecord(bm) && isSafePackPath(bm.file) && !seen.has(bm.file)) {
      err("$.files", `文件清单缺少底图本体 ${bm.file}，无法核哈希`);
    }
    if (isSafePackPath(input.styleFile) && !seen.has(input.styleFile)) {
      warn("$.files", `文件清单未含样式 ${input.styleFile}，导入时样式不核哈希`);
    }
  }

  if (input.data !== undefined) {
    if (!Array.isArray(input.data)) {
      err("$.data", "必须是数组");
    } else {
      const ids = new Set<string>();
      input.data.forEach((d, i) => {
        const p = `$.data[${i}]`;
        if (!isRecord(d)) { err(p, "必须是对象"); return; }
        if (typeof d.id !== "string" || !d.id) err(`${p}.id`, "图层 id 必填");
        else if (ids.has(d.id)) err(`${p}.id`, `图层 id 重复：${d.id}`);
        else ids.add(d.id);
        if (!isSafePackPath(d.file)) err(`${p}.file`, "必须是包内相对路径");
        if (d.kind !== "snapshot" && d.kind !== "geojson") {
          err(`${p}.kind`, '必须是 "snapshot" 或 "geojson"');
        }
        if (d.sha256 !== undefined) checkSha(d.sha256, `${p}.sha256`, err);
      });
    }
  }
  return result();
}

/**
 * 收编 pipeline/make_manifest.py 的底图 manifest（kind=basemap-vector-pmtiles）
 * 为离线包清单骨架；files 清单只有底图本体，style/data 由打包方补齐后
 * 再过 validateOfflinePackManifest。不臆造哈希：原样搬运 sha256/bytes。
 */
export function normalizeBasemapManifest(
  input: unknown,
  options: { styleFile?: string; packName?: string } = {},
): OfflinePackManifest {
  if (!isRecord(input)) throw new Error("底图 manifest 必须是 JSON 对象");
  const file = typeof input.file === "string" ? input.file : "";
  const sha256 = typeof input.sha256 === "string" ? input.sha256 : "";
  const bytes = typeof input.bytes === "number" ? input.bytes : 0;
  const attribution = typeof input.attribution === "string"
    ? input.attribution : "© OpenStreetMap contributors";
  return {
    format: OFFLINE_PACK_FORMAT,
    formatVersion: OFFLINE_PACK_FORMAT_VERSION,
    name: options.packName ??
      (typeof input.name === "string" ? input.name : "basemap"),
    version: typeof input.version === "string" ? input.version : "0",
    crs: "EPSG:4326",
    basemap: {
      file,
      bytes,
      sha256,
      tileType: typeof input.tileType === "string" ? input.tileType : undefined,
      tileCompression: typeof input.tileCompression === "string"
        ? input.tileCompression : undefined,
      minZoom: typeof input.minZoom === "number" ? input.minZoom : 0,
      maxZoom: typeof input.maxZoom === "number" ? input.maxZoom : 0,
      bounds: (Array.isArray(input.bounds) ? input.bounds : [0, 0, 0, 0]) as BBox,
      center: (Array.isArray(input.center) ? input.center : [0, 0]) as LngLat,
      centerZoom: typeof input.centerZoom === "number" ? input.centerZoom : undefined,
      tileCount: typeof input.tileCount === "number" ? input.tileCount : undefined,
      attribution,
    },
    styleFile: options.styleFile ?? "style.json",
    files: [{ path: file, bytes, sha256 }],
    attribution,
    license: typeof input.license === "string" ? input.license : undefined,
    createdAt: typeof input.generatedAt === "string" ? input.generatedAt : undefined,
  };
}

/**
 * 包版本比较：按点分段逐段数值比较（2026.12.31 > 2026.12.9，1.10 > 1.9）；
 * 非纯数字段退回字符串比较。返回 -1/0/1。
 */
export function comparePackVersions(a: string, b: string): number {
  const pa = a.split(/[.\-+_]/);
  const pb = b.split(/[.\-+_]/);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? "0";
    const sb = pb[i] ?? "0";
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na < nb ? -1 : 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

export type PackUpdateAction = "install" | "upgrade" | "same" | "downgrade-blocked";

export interface PackUpdatePlan {
  action: PackUpdateAction;
  fromVersion?: string;
  toVersion: string;
  reason: string;
}

/** 升级计划：同名包才可升级；降级默认阻断（明示，不静默回滚到旧包）。 */
export function planPackUpdate(
  installed: Pick<OfflinePackManifest, "name" | "version"> | null,
  incoming: Pick<OfflinePackManifest, "name" | "version">,
  options: { allowDowngrade?: boolean } = {},
): PackUpdatePlan {
  if (!installed) {
    return { action: "install", toVersion: incoming.version, reason: "未安装该离线包" };
  }
  if (installed.name !== incoming.name) {
    return {
      action: "install",
      fromVersion: installed.version,
      toVersion: incoming.version,
      reason: `包名不同（已装 ${installed.name}，新包 ${incoming.name}），按新包安装，不覆盖`,
    };
  }
  const cmp = comparePackVersions(incoming.version, installed.version);
  if (cmp === 0) {
    return {
      action: "same", fromVersion: installed.version, toVersion: incoming.version,
      reason: "版本相同，无需更新（内容差异须靠哈希核对，见 verifyPackFiles）",
    };
  }
  if (cmp > 0) {
    return {
      action: "upgrade", fromVersion: installed.version, toVersion: incoming.version,
      reason: `新版本 ${incoming.version} 高于已装 ${installed.version}`,
    };
  }
  return options.allowDowngrade
    ? {
        action: "upgrade", fromVersion: installed.version, toVersion: incoming.version,
        reason: `降级到 ${incoming.version}（调用方显式 allowDowngrade）`,
      }
    : {
        action: "downgrade-blocked", fromVersion: installed.version,
        toVersion: incoming.version,
        reason: `新包 ${incoming.version} 低于已装 ${installed.version}，默认阻断降级`,
      };
}

export interface ActualPackFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface PackVerifyReport {
  ok: boolean;
  /** 清单有、实际缺失 */
  missing: string[];
  /** 实际有、清单未登记（警告级：不阻断，但明示） */
  extra: string[];
  mismatched: Array<{ path: string; field: "bytes" | "sha256"; expected: string; actual: string }>;
  checkedFiles: number;
  totalBytes: number;
}

/** 清单 vs 实际文件逐个核对（纯逻辑；实际哈希由适配器算好后传入）。 */
export function verifyPackFiles(
  manifest: OfflinePackManifest,
  actual: readonly ActualPackFile[],
): PackVerifyReport {
  const actualByPath = new Map(actual.map((f) => [f.path, f]));
  const missing: string[] = [];
  const mismatched: PackVerifyReport["mismatched"] = [];
  let totalBytes = 0;
  for (const entry of manifest.files) {
    totalBytes += entry.bytes;
    const got = actualByPath.get(entry.path);
    if (!got) {
      missing.push(entry.path);
      continue;
    }
    if (got.bytes !== entry.bytes) {
      mismatched.push({
        path: entry.path, field: "bytes",
        expected: String(entry.bytes), actual: String(got.bytes),
      });
    }
    if (got.sha256.toLowerCase() !== entry.sha256.toLowerCase()) {
      mismatched.push({
        path: entry.path, field: "sha256",
        expected: entry.sha256, actual: got.sha256,
      });
    }
  }
  const listed = new Set(manifest.files.map((f) => f.path));
  const extra = actual.filter((f) => !listed.has(f.path)).map((f) => f.path);
  return {
    ok: missing.length === 0 && mismatched.length === 0,
    missing, extra, mismatched,
    checkedFiles: manifest.files.length,
    totalBytes,
  };
}

/**
 * 文件系统适配器：真机实现接 RNFS/expo-file-system，桌面接 node:fs。
 * 路径均为包根目录下的相对路径，适配器负责拼绝对路径与权限。
 */
export interface PackFileAdapter {
  readTextFile(relPath: string): Promise<string>;
  readBinaryFile(relPath: string, maxBytes?: number): Promise<Uint8Array>;
  /** 文件字节数；不存在返回 null。 */
  statFile(relPath: string): Promise<{ bytes: number } | null>;
  /** 计算 sha256 小写 hex（大文件须流式/分块，不得整文件进内存冒充）。 */
  hashFile(relPath: string): Promise<string>;
  listFiles(): Promise<string[]>;
}

export interface PackImportReport {
  ok: boolean;
  manifest: OfflinePackManifest | null;
  manifestIssues: ValidationResult["issues"];
  verify: PackVerifyReport | null;
  plan: PackUpdatePlan | null;
}

/**
 * 导入校验全流程（只读不写）：读 manifest.json → 结构校验 → 逐文件
 * stat+hash 核对 → 升级计划。任一步失败明示原因，不部分导入、不静默跳过坏文件。
 * 落盘/解压/原子替换由调用方在 ok 后执行（真机接文件系统，见 example 说明）。
 */
export async function validatePackImport(
  adapter: PackFileAdapter,
  options: {
    manifestPath?: string;
    installed?: Pick<OfflinePackManifest, "name" | "version"> | null;
    allowDowngrade?: boolean;
    /** 只核字节数不算哈希（快速预检）；正式导入必须算哈希，缺省 false。 */
    skipHash?: boolean;
  } = {},
): Promise<PackImportReport> {
  const manifestPath = options.manifestPath ?? "manifest.json";
  let parsed: unknown;
  try {
    parsed = JSON.parse(await adapter.readTextFile(manifestPath));
  } catch (e) {
    return {
      ok: false, manifest: null, verify: null, plan: null,
      manifestIssues: [{
        path: manifestPath, severity: "error",
        message: `清单读取/解析失败：${e instanceof Error ? e.message : String(e)}`,
      }],
    };
  }
  const validation = validateOfflinePackManifest(parsed);
  if (!validation.ok) {
    return {
      ok: false, manifest: null, verify: null, plan: null,
      manifestIssues: validation.issues,
    };
  }
  const manifest = parsed as OfflinePackManifest;
  const actual: ActualPackFile[] = [];
  for (const entry of manifest.files) {
    const stat = await adapter.statFile(entry.path);
    if (!stat) continue; // 缺失由 verifyPackFiles 明示
    actual.push({
      path: entry.path,
      bytes: stat.bytes,
      sha256: options.skipHash ? entry.sha256 : await adapter.hashFile(entry.path),
    });
  }
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const path of await adapter.listFiles()) {
    if (!listed.has(path) && path !== manifestPath) {
      const stat = await adapter.statFile(path);
      if (stat) actual.push({ path, bytes: stat.bytes, sha256: "" });
    }
  }
  const verify = verifyPackFiles(manifest, actual);
  const plan = planPackUpdate(options.installed ?? null, manifest, {
    allowDowngrade: options.allowDowngrade,
  });
  return {
    ok: verify.ok && plan.action !== "downgrade-blocked",
    manifest,
    manifestIssues: validation.issues,
    verify,
    plan,
  };
}
