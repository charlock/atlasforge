/**
 * Scene JSON 协议类型与校验（设计文档第 9 章）。
 * 协议描述“场景里有什么”，不描述某个引擎怎么画；引擎可换、协议不变。
 * 第 0 期口径：WGS84 单包（D1 锁定），crs 必须声明为 "WGS84"；
 * GCJ-02 双包为对外公开服务触发条件，未触发前校验拒绝并明示原因，
 * 不做逐对象偏移冒充。
 */
import { isLngLat, type LngLat } from "./geometry.js";

export type { LngLat };

/** SDK 当前支持的 Scene 协议主版本；同时兼容前一主版本（设计第 9 章）。 */
export const SCENE_PROTOCOL_MAJOR = 1;

export type Crs = "WGS84";

export interface BasemapRef {
  id: string;
  version: string;
  /** 样式标识，如 "default@3" */
  style?: string;
  [key: string]: unknown;
}

export interface TerrainConfig {
  enabled: boolean;
  exaggeration?: number;
  hillshade?: boolean;
  contours?: boolean;
  [key: string]: unknown;
}

export interface LayerRef {
  /** 不可变图层快照引用，如 "layer-park@12"；不引用草稿态。 */
  snapshot: string;
  visible?: boolean;
  /** 以图层样式字段路径为键的补丁，如 {"paint.fill-color":"#..."} */
  styleOverrides?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ObjectStyle {
  color?: string;
  fillColor?: string;
  fillOpacity?: number;
  opacity?: number;
  width?: number;
  radius?: number;
  [key: string]: unknown;
}

export type ClickAction = "detail" | "event" | "bookmark" | "none";

interface SceneObjectBase {
  id: string;
  label?: string;
  /** 富资源类别标识（第 2 期注册表）；协议本身不硬编码类别。 */
  category?: string;
  style?: ObjectStyle;
  properties?: Record<string, unknown>;
  selectable?: boolean;
  hoverable?: boolean;
  clickAction?: ClickAction;
  /** 未知字段保留，往返不丢（设计第 9 章扩展规则）。 */
  [key: string]: unknown;
}

export interface MarkerObject extends SceneObjectBase {
  type: "marker";
  position: LngLat;
  icon?: string;
}

export interface PathObject extends SceneObjectBase {
  type: "path";
  coordinates: LngLat[];
}

export interface AreaObject extends SceneObjectBase {
  type: "area";
  /** GeoJSON Polygon rings：[外环, ...洞]，环可不闭合，渲染端闭合。 */
  coordinates: LngLat[][];
}

export interface ModelObject extends SceneObjectBase {
  type: "model";
  /** 资产引用，如 "gltf/milk-truck@2" */
  asset: string;
  position: LngLat;
  heading?: number;
  scale?: number;
}

export type SceneObject = MarkerObject | PathObject | AreaObject | ModelObject;
export type SceneObjectType = SceneObject["type"];
export const SCENE_OBJECT_TYPES: readonly SceneObjectType[] = [
  "marker", "path", "area", "model",
];

export interface Camera {
  center: LngLat;
  zoom: number;
  pitch?: number;
  bearing?: number;
  [key: string]: unknown;
}

export interface CameraBookmark extends Camera {
  name: string;
}

export interface SceneTime {
  start?: string;
  end?: string;
  current?: string;
  [key: string]: unknown;
}

export interface Scene {
  /** 语义化版本，如 "1.0" */
  sceneVersion: string;
  crs: Crs;
  basemap?: BasemapRef;
  terrain?: TerrainConfig;
  layers?: LayerRef[];
  objects: SceneObject[];
  camera?: Camera;
  bookmarks?: CameraBookmark[];
  time?: SceneTime;
  [key: string]: unknown;
}

export interface SceneValidationIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
}

export interface SceneValidationResult {
  ok: boolean;
  issues: SceneValidationIssue[];
  /** 未知类型等被明示跳过的对象 id（不整场失败，设计第 9 章）。 */
  skippedObjectIds: string[];
}

export class SceneValidationError extends Error {
  readonly issues: SceneValidationIssue[];
  constructor(issues: SceneValidationIssue[]) {
    super(
      "Scene 协议校验失败：" +
        issues.filter((i) => i.severity === "error")
          .map((i) => `${i.path} ${i.message}`).join("；"),
    );
    this.name = "SceneValidationError";
    this.issues = issues;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkCamera(
  v: unknown, path: string, issues: SceneValidationIssue[],
): void {
  if (!isRecord(v)) {
    issues.push({ path, message: "必须是对象", severity: "error" });
    return;
  }
  if (!isLngLat(v.center)) {
    issues.push({ path: `${path}.center`, message: "必须是 [lng, lat] 且在合法范围", severity: "error" });
  }
  if (typeof v.zoom !== "number" || !Number.isFinite(v.zoom)) {
    issues.push({ path: `${path}.zoom`, message: "必须是数字", severity: "error" });
  }
}

/**
 * 校验未知输入是否为合法 Scene。逐条指出路径（设计第 9 章）。
 * 未知对象类型只警告并记入 skippedObjectIds，不整场失败。
 */
export function validateScene(input: unknown): SceneValidationResult {
  const issues: SceneValidationIssue[] = [];
  const skippedObjectIds: string[] = [];
  const err = (path: string, message: string) =>
    issues.push({ path, message, severity: "error" });
  const warn = (path: string, message: string) =>
    issues.push({ path, message, severity: "warning" });

  if (!isRecord(input)) {
    err("$", "Scene 必须是 JSON 对象");
    return { ok: false, issues, skippedObjectIds };
  }

  // 版本：支持当前 + 前一主版本，更高明确拒绝提示升级
  const version = input.sceneVersion;
  if (typeof version !== "string" || !/^\d+\.\d+$/.test(version)) {
    err("$.sceneVersion", '必须是 "主.次" 语义化版本字符串，如 "1.0"');
  } else {
    const major = Number(version.split(".")[0]);
    if (major > SCENE_PROTOCOL_MAJOR) {
      err("$.sceneVersion",
        `协议版本 ${version} 高于 SDK 支持的 ${SCENE_PROTOCOL_MAJOR}.x，请升级 SDK，不静默误读`);
    } else if (major < SCENE_PROTOCOL_MAJOR - 1) {
      err("$.sceneVersion",
        `协议版本 ${version} 过旧，SDK 仅支持 ${SCENE_PROTOCOL_MAJOR - 1}.x 与 ${SCENE_PROTOCOL_MAJOR}.x`);
    }
  }

  if (input.crs !== "WGS84") {
    err("$.crs",
      `第 0 期为 WGS84 单包（D1 锁定），crs 必须声明 "WGS84"，收到 ${JSON.stringify(input.crs)}；` +
      "GCJ-02 须走构建期双包，不做逐对象偏移");
  }

  if (input.basemap !== undefined) {
    if (!isRecord(input.basemap) ||
        typeof input.basemap.id !== "string" ||
        typeof input.basemap.version !== "string") {
      err("$.basemap", "必须含字符串 id 与 version（引用底图标识+版本，不内嵌瓦片）");
    }
  }

  if (input.layers !== undefined) {
    if (!Array.isArray(input.layers)) {
      err("$.layers", "必须是数组");
    } else {
      input.layers.forEach((layer, i) => {
        if (!isRecord(layer) || typeof layer.snapshot !== "string") {
          err(`$.layers[${i}].snapshot`, "必须引用不可变快照标识字符串，如 \"layer-park@12\"");
        }
      });
    }
  }

  if (input.camera !== undefined) checkCamera(input.camera, "$.camera", issues);
  if (input.bookmarks !== undefined) {
    if (!Array.isArray(input.bookmarks)) {
      err("$.bookmarks", "必须是数组");
    } else {
      input.bookmarks.forEach((b, i) => {
        checkCamera(b, `$.bookmarks[${i}]`, issues);
        if (isRecord(b) && typeof b.name !== "string") {
          err(`$.bookmarks[${i}].name`, "书签必须有字符串 name");
        }
      });
    }
  }

  if (!Array.isArray(input.objects)) {
    err("$.objects", "必须是数组（可为空数组）");
  } else {
    const seen = new Set<string>();
    input.objects.forEach((obj, i) => {
      const path = `$.objects[${i}]`;
      if (!isRecord(obj)) {
        err(path, "对象必须是 JSON 对象");
        return;
      }
      if (typeof obj.id !== "string" || obj.id === "") {
        err(`${path}.id`, "对象必须有非空字符串 id");
        return;
      }
      if (seen.has(obj.id)) err(`${path}.id`, `对象 id 重复：${obj.id}`);
      seen.add(obj.id);

      switch (obj.type) {
        case "marker":
          if (!isLngLat(obj.position)) err(`${path}.position`, "marker.position 必须是合法 [lng, lat]");
          break;
        case "model":
          if (!isLngLat(obj.position)) err(`${path}.position`, "model.position 必须是合法 [lng, lat]");
          if (typeof obj.asset !== "string" || obj.asset === "") {
            err(`${path}.asset`, 'model.asset 必须是资产引用字符串，如 "gltf/milk-truck@2"');
          }
          break;
        case "path": {
          const coords = obj.coordinates;
          if (!Array.isArray(coords) || coords.length < 2 || !coords.every(isLngLat)) {
            err(`${path}.coordinates`, "path.coordinates 必须是至少 2 个合法 [lng, lat] 的数组");
          }
          break;
        }
        case "area": {
          const rings = obj.coordinates;
          const valid = Array.isArray(rings) && rings.length >= 1 &&
            rings.every((ring) =>
              Array.isArray(ring) && ring.length >= 3 && ring.every(isLngLat));
          if (!valid) {
            err(`${path}.coordinates`, "area.coordinates 必须是 rings 数组，每环至少 3 个合法 [lng, lat]");
          } else {
            const outer = (rings as LngLat[][])[0];
            const first = outer[0], last = outer[outer.length - 1];
            if (first[0] !== last[0] || first[1] !== last[1]) {
              warn(`${path}.coordinates[0]`, "外环未闭合，渲染端将自动闭合");
            }
          }
          break;
        }
        default:
          warn(`${path}.type`,
            `未知对象类型 ${JSON.stringify(obj.type)}，明示跳过该对象，不整场失败`);
          skippedObjectIds.push(obj.id);
      }
    });
  }

  return {
    ok: !issues.some((i) => i.severity === "error"),
    issues,
    skippedObjectIds,
  };
}

/** 校验并断言为 Scene；失败抛 SceneValidationError（含逐条路径）。 */
export function assertScene(input: unknown): Scene {
  const result = validateScene(input);
  if (!result.ok) throw new SceneValidationError(result.issues);
  return input as Scene;
}

/** 从 Scene 中剔除被跳过的未知类型对象，返回可渲染对象。 */
export function renderableObjects(scene: Scene): SceneObject[] {
  return scene.objects.filter((o) =>
    (SCENE_OBJECT_TYPES as readonly string[]).includes(o.type));
}
