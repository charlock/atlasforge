/**
 * Scene 对象 -> Cesium 渲染描述符（纯函数，可单测；不依赖 Cesium 本体）。
 *
 * 双引擎共用同一份 Scene JSON（core 协议）：marker/path/area/model
 * 四类在 2D 与 3D 均有对应渲染，切换不丢对象。描述符是中间层，
 * cesium-view.ts 把它翻译成 Cesium Entity；单测只验描述符口径。
 *
 * model 资产解析口径（asset 字段，core ModelObject.asset）：
 * 1. 业务传 assetResolver 时以其返回值为准（返回 null = 明示跳过）；
 * 2. asset 为绝对 URL（http/https/data/blob）或根相对/相对路径
 *    （以 / ./ ../ 开头）时原样使用；
 * 3. asset 为资产引用 "gltf/<name>@<version>"（版本可省）且给了
 *    modelBaseUrl 时，解析为 "<modelBaseUrl>/<name>.glb"；
 * 4. asset 以 .glb/.gltf 结尾且给了 modelBaseUrl 时，
 *    解析为 "<modelBaseUrl>/<basename>"；
 * 5. 其余情况无法解析：描述符 kind="skipped" 并带原因，不静默丢弃、
 *    不指向不存在的文件冒充渲染。
 *
 * 编辑器摆放口径（第 1 期编辑器 place-asset 落库的要素 properties）：
 * { name, assetId, assetType, assetRef, heading, scale }，其中
 * assetRef 为对象存储 key。modelObjectFromProperties 把它转成
 * Scene ModelObject：asset 取 properties.asset ?? assetRef；
 * 只有 assetId 时 asset="asset:<id>"，须业务 assetResolver 换取
 * 真实 URL（预签名等），SDK 不猜 URL。heading（度，0=北顺时针）
 * 与 scale（无量纲倍率）直接透传到三维渲染。
 */
import type { LngLat, ModelObject, SceneObject } from "@atlasforge/core";

export interface ModelAssetResolveOptions {
  /** glTF 资产同源基址，如 "./3d/models/" 或 "/models/"。 */
  modelBaseUrl?: string;
  /** 业务资产解析器：资产引用 -> 可加载 URL；返回 null 明示跳过。 */
  assetResolver?: (asset: string, object: ModelObject) => string | null;
}

export type CesiumSceneDescriptor =
  | {
      kind: "marker";
      id: string;
      label: string;
      position: LngLat;
      color: string;
    }
  | {
      kind: "path";
      id: string;
      label?: string;
      positions: LngLat[];
      color: string;
      width: number;
    }
  | {
      kind: "area";
      id: string;
      label?: string;
      /** [外环, ...洞]，环已闭合。 */
      rings: LngLat[][];
      fillColor: string;
      fillOpacity: number;
      outlineColor: string;
    }
  | {
      kind: "model";
      id: string;
      label?: string;
      position: LngLat;
      /** 已解析的可加载 glTF/glb URL（同源或业务解析结果）。 */
      uri: string;
      asset: string;
      headingDeg: number;
      scale: number;
    }
  | { kind: "skipped"; id: string; reason: string };

function closeRing(ring: readonly LngLat[]): LngLat[] {
  const pts = ring.map((p) => [p[0], p[1]] as LngLat);
  if (pts.length > 0) {
    const first = pts[0], last = pts[pts.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) pts.push([...first]);
  }
  return pts;
}

function joinBase(base: string, name: string): string {
  return base.endsWith("/") ? `${base}${name}` : `${base}/${name}`;
}

/** 按上文口径解析 model 资产引用；无法解析返回 null（调用方明示跳过）。 */
export function resolveModelAssetUrl(
  object: ModelObject, options: ModelAssetResolveOptions = {},
): string | null {
  const asset = object.asset?.trim();
  if (!asset) return null;
  if (options.assetResolver) return options.assetResolver(asset, object);
  if (/^(https?:|data:|blob:)/i.test(asset)) return asset;
  if (asset.startsWith("/") || asset.startsWith("./") ||
      asset.startsWith("../")) {
    return asset;
  }
  if (!options.modelBaseUrl) return null;
  const ref = /^gltf\/([^@/]+)(?:@[^/]+)?$/i.exec(asset);
  if (ref) return joinBase(options.modelBaseUrl, `${ref[1]}.glb`);
  if (/\.(glb|gltf)$/i.test(asset)) {
    return joinBase(options.modelBaseUrl, asset.split("/").pop()!);
  }
  return null;
}

/** 单个 Scene 对象 -> Cesium 描述符（无法渲染时 kind="skipped" 带原因）。 */
export function sceneObjectToCesiumDescriptor(
  object: SceneObject, options: ModelAssetResolveOptions = {},
): CesiumSceneDescriptor {
  switch (object.type) {
    case "marker":
      return {
        kind: "marker",
        id: object.id,
        label: object.label ?? object.id,
        position: object.position,
        color: object.style?.color ?? "#dc2626",
      };
    case "path":
      return {
        kind: "path",
        id: object.id,
        label: object.label,
        positions: object.coordinates.map((p) => [p[0], p[1]] as LngLat),
        color: object.style?.color ?? "#d97706",
        width: object.style?.width ?? 3,
      };
    case "area":
      return {
        kind: "area",
        id: object.id,
        label: object.label,
        rings: object.coordinates.map(closeRing),
        fillColor: object.style?.fillColor ?? object.style?.color ?? "#2563eb",
        fillOpacity: object.style?.fillOpacity ?? 0.25,
        outlineColor: object.style?.color ?? "#2563eb",
      };
    case "model": {
      const uri = resolveModelAssetUrl(object, options);
      if (!uri) {
        return {
          kind: "skipped",
          id: object.id,
          reason:
            `model 资产引用 "${object.asset}" 无法解析为可加载 URL` +
            "（需 modelBaseUrl 或 assetResolver），三维视图明示不渲染该对象",
        };
      }
      return {
        kind: "model",
        id: object.id,
        label: object.label,
        position: object.position,
        uri,
        asset: object.asset,
        headingDeg: object.heading ?? 0,
        scale: object.scale ?? 1,
      };
    }
    default:
      return {
        kind: "skipped",
        id: (object as { id: string }).id,
        reason: `未知对象类型 ${JSON.stringify((object as { type: unknown }).type)}，明示跳过`,
      };
  }
}

export function sceneObjectsToCesiumDescriptors(
  objects: readonly SceneObject[],
  options: ModelAssetResolveOptions = {},
): CesiumSceneDescriptor[] {
  return objects.map((o) => sceneObjectToCesiumDescriptor(o, options));
}

/**
 * 编辑器摆放要素 properties -> Scene ModelObject（口径见文件头）。
 * 无任何资产标识时返回 null（调用方明示，不造对象）。
 */
export function modelObjectFromProperties(
  id: string,
  position: LngLat,
  properties: Record<string, unknown> | null | undefined,
): ModelObject | null {
  const props = properties ?? {};
  const assetRaw = props.asset ?? props.assetRef ?? props.objectKey;
  const assetId = props.assetId;
  let asset: string | null = null;
  if (typeof assetRaw === "string" && assetRaw.trim() !== "") {
    asset = assetRaw.trim();
  } else if (typeof assetId === "string" && assetId.trim() !== "") {
    asset = `asset:${assetId.trim()}`;
  }
  if (!asset) return null;
  const heading = Number(props.heading);
  const scale = Number(props.scale);
  return {
    id,
    type: "model",
    asset,
    position,
    label: typeof props.name === "string" ? props.name : undefined,
    heading: Number.isFinite(heading) ? heading : 0,
    scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
    properties: { ...props },
  };
}
