/**
 * PMTiles v3 结构校验（纯逻辑，零依赖）。
 * 目的：离线包导入时在设备上先验包结构（magic/版本/分段边界/目录计数），
 * 不等 MapLibre Native 渲染失败才发现坏包；桌面 Node 同代码可测。
 * 口径与 pipeline/pmtiles_codec.py、pipeline/verify_pmtiles.py 一致。
 * 注意：这里只验结构，不解码 MVT 内容；瓦片内容正确性以构建期
 * verify_pmtiles.py 为准，渲染正确性以真机实测为准（D3 门禁未闭环）。
 */
import type { BBox, LngLat } from "@atlasforge/core";

export const PMTILES_HEADER_LEN = 127;

export const PMTILES_COMPRESSION_NAMES: Record<number, string> = {
  0: "unknown", 1: "none", 2: "gzip", 3: "brotli", 4: "zstd",
};
export const PMTILES_TILETYPE_NAMES: Record<number, string> = {
  0: "unknown", 1: "mvt", 2: "png", 3: "jpeg", 4: "webp", 5: "avif",
};

export interface PmtilesHeader {
  version: number;
  rootOffset: number;
  rootLength: number;
  metadataOffset: number;
  metadataLength: number;
  leafOffset: number;
  leafLength: number;
  tileDataOffset: number;
  tileDataLength: number;
  numAddressedTiles: number;
  numTileEntries: number;
  numTileContents: number;
  clustered: boolean;
  internalCompression: number;
  tileCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  bounds: BBox;
  centerZoom: number;
  center: LngLat;
}

export class PmtilesFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PmtilesFormatError";
  }
}

function u64(view: DataView, offset: number): number {
  const v = view.getBigUint64(offset, true);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PmtilesFormatError(`PMTiles 头字段偏移 ${offset} 超出安全整数范围：${v}`);
  }
  return Number(v);
}

/** 解析 127 字节头；bytes 可为全文件或仅头部（至少 127 字节）。 */
export function parsePmtilesHeader(bytes: Uint8Array): PmtilesHeader {
  if (bytes.length < PMTILES_HEADER_LEN) {
    throw new PmtilesFormatError(
      `PMTiles 文件过短：${bytes.length} 字节，头部需 ${PMTILES_HEADER_LEN} 字节`);
  }
  const magic = String.fromCharCode(...bytes.subarray(0, 7));
  if (magic !== "PMTiles") {
    throw new PmtilesFormatError(`PMTiles magic 不符：${JSON.stringify(magic)}，期望 "PMTiles"`);
  }
  const version = bytes[7];
  if (version !== 3) {
    throw new PmtilesFormatError(`PMTiles 版本 ${version} 不支持，本 SDK 只认 v3`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const e7 = (offset: number) => view.getInt32(offset, true) / 1e7;
  return {
    version,
    rootOffset: u64(view, 8),
    rootLength: u64(view, 16),
    metadataOffset: u64(view, 24),
    metadataLength: u64(view, 32),
    leafOffset: u64(view, 40),
    leafLength: u64(view, 48),
    tileDataOffset: u64(view, 56),
    tileDataLength: u64(view, 64),
    numAddressedTiles: u64(view, 72),
    numTileEntries: u64(view, 80),
    numTileContents: u64(view, 88),
    clustered: bytes[96] !== 0,
    internalCompression: bytes[97],
    tileCompression: bytes[98],
    tileType: bytes[99],
    minZoom: bytes[100],
    maxZoom: bytes[101],
    bounds: [e7(102), e7(106), e7(110), e7(114)],
    centerZoom: bytes[118],
    center: [e7(119), e7(123)],
  };
}

export interface PmtilesStructureReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  header: PmtilesHeader | null;
  fileBytes: number;
}

/**
 * 结构校验：分段不越界、zoom/bounds 合法、计数自洽（entries<=addressed 等）。
 * fileBytes 为文件总长（只传头部时显式给出）；不读目录内容。
 */
export function validatePmtilesStructure(
  bytes: Uint8Array,
  fileBytes: number = bytes.length,
): PmtilesStructureReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  let header: PmtilesHeader | null = null;
  try {
    header = parsePmtilesHeader(bytes);
  } catch (e) {
    errors.push(e instanceof Error ? e.message : String(e));
    return { ok: false, errors, warnings, header, fileBytes };
  }
  const sections: Array<[string, number, number]> = [
    ["root directory", header.rootOffset, header.rootLength],
    ["metadata", header.metadataOffset, header.metadataLength],
    ["leaf directory", header.leafOffset, header.leafLength],
    ["tile data", header.tileDataOffset, header.tileDataLength],
  ];
  for (const [name, offset, length] of sections) {
    if (offset + length > fileBytes) {
      errors.push(`${name} 分段 [${offset}, ${offset + length}) 超出文件大小 ${fileBytes}`);
    }
  }
  if (header.rootOffset < PMTILES_HEADER_LEN) {
    errors.push(`root directory 偏移 ${header.rootOffset} 与 ${PMTILES_HEADER_LEN} 字节头重叠`);
  }
  if (header.rootLength === 0) errors.push("root directory 长度为 0，无瓦片目录");
  if (header.minZoom > header.maxZoom) {
    errors.push(`minZoom ${header.minZoom} > maxZoom ${header.maxZoom}`);
  }
  if (header.maxZoom > 24) warnings.push(`maxZoom ${header.maxZoom} 异常高，请核对切包参数`);
  const [w, s, e, n] = header.bounds;
  if (!(w >= -180 && e <= 180 && s >= -90 && n <= 90 && w <= e && s <= n)) {
    errors.push(`bounds 非法：[${header.bounds.join(", ")}]`);
  }
  if (header.numTileEntries > header.numAddressedTiles) {
    errors.push(
      `tile entries ${header.numTileEntries} > addressed tiles ${header.numAddressedTiles}，计数不自洽`);
  }
  if (header.numTileContents > header.numTileEntries) {
    errors.push(
      `tile contents ${header.numTileContents} > tile entries ${header.numTileEntries}，计数不自洽`);
  }
  if (header.numAddressedTiles === 0) errors.push("addressed tiles 为 0，包内无瓦片");
  if (!(header.tileType in PMTILES_TILETYPE_NAMES) || header.tileType === 0) {
    warnings.push(`tileType ${header.tileType} 未知，MapLibre Native 可能拒绝该源`);
  }
  return { ok: errors.length === 0, errors, warnings, header, fileBytes };
}

/** Hilbert 曲线 tile id（与 pipeline/pmtiles_codec.py zxy_to_tileid 同口径）。 */
export function zxyToTileId(z: number, x: number, y: number): number {
  if (!Number.isInteger(z) || z < 0 || z > 26) {
    throw new PmtilesFormatError(`zoom 超出范围：${z}（JS 安全整数内支持 0–26）`);
  }
  const n = 2 ** z;
  if (!(x >= 0 && x < n && y >= 0 && y < n)) {
    throw new PmtilesFormatError(`瓦片坐标超出范围：${z}/${x}/${y}`);
  }
  // 与 pipeline/pmtiles_codec.py 的 _rotate/zxy_to_tileid 逐行同口径
  let d = 0;
  let cx = x;
  let cy = y;
  for (let s = n / 2; s > 0; s = Math.floor(s / 2)) {
    const rx = (cx & s) !== 0 ? 1 : 0;
    const ry = (cy & s) !== 0 ? 1 : 0;
    d += s * s * ((3 * rx) ^ ry);
    if (ry === 0) {
      if (rx === 1) {
        cx = s - 1 - cx;
        cy = s - 1 - cy;
      }
      const t = cx;
      cx = cy;
      cy = t;
    }
  }
  return (4 ** z - 1) / 3 + d;
}

export interface PmtilesDirectoryEntry {
  tileId: number;
  offset: number;
  length: number;
  /** 0 表示 leaf directory 指针；>0 表示连续 runLength 个 tile id 共用此内容。 */
  runLength: number;
}

function readVarint(data: Uint8Array, state: { pos: number }): number {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (state.pos >= data.length) throw new PmtilesFormatError("目录 varint 截断");
    const b = data[state.pos++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return result;
    shift += 7;
    if (shift > 56) throw new PmtilesFormatError("目录 varint 过长");
  }
}

/**
 * 解码已解压的目录字节（root 或 leaf）。压缩目录须由调用方先解压
 * （Node: zlib.gunzipSync；RN 真机：原生侧或 JS 解压库注入，见 README）。
 */
export function decodePmtilesDirectory(data: Uint8Array): PmtilesDirectoryEntry[] {
  const state = { pos: 0 };
  const count = readVarint(data, state);
  const tileIds: number[] = [];
  let lastId = 0;
  for (let i = 0; i < count; i++) {
    lastId += readVarint(data, state);
    tileIds.push(lastId);
  }
  const runLengths: number[] = [];
  for (let i = 0; i < count; i++) runLengths.push(readVarint(data, state));
  const lengths: number[] = [];
  for (let i = 0; i < count; i++) lengths.push(readVarint(data, state));
  const entries: PmtilesDirectoryEntry[] = [];
  for (let i = 0; i < count; i++) {
    const rawOffset = readVarint(data, state);
    const offset = rawOffset === 0
      ? (i === 0 ? 0 : entries[i - 1].offset + entries[i - 1].length)
      : rawOffset - 1;
    entries.push({ tileId: tileIds[i], offset, length: lengths[i], runLength: runLengths[i] });
  }
  return entries;
}

/**
 * 在目录条目中查 tileId 命中（runLength 覆盖区间）；leaf 指针（runLength=0）
 * 不在此展开，命中 leaf 时返回该条目由调用方读 leaf 再查。
 */
export function findDirectoryEntry(
  entries: readonly PmtilesDirectoryEntry[],
  tileId: number,
): PmtilesDirectoryEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  let candidate: PmtilesDirectoryEntry | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (entries[mid].tileId <= tileId) {
      candidate = entries[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!candidate) return null;
  if (candidate.runLength === 0) return candidate; // leaf 指针，调用方展开
  return tileId < candidate.tileId + candidate.runLength ? candidate : null;
}
