/** 框选几何判定：Scene 对象与 bbox 的相交/包含（交互预览级，见 geometry 说明）。 */
import {
  lineIntersectsBBox,
  pointInBBox,
  polygonIntersectsBBox,
  type BBox,
} from "./geometry.js";
import type { SceneObject } from "./scene.js";

/** 单个 Scene 对象是否命中框选范围（相交语义：压边即命中）。 */
export function objectIntersectsBBox(obj: SceneObject, bbox: BBox): boolean {
  switch (obj.type) {
    case "marker":
    case "model":
      return pointInBBox(obj.position, bbox);
    case "path":
      return lineIntersectsBBox(obj.coordinates, bbox);
    case "area":
      return polygonIntersectsBBox(obj.coordinates, bbox);
  }
}

/** 返回命中框选的全部对象（保持输入顺序；selectable=false 的对象跳过）。 */
export function selectObjectsByBBox(
  objects: readonly SceneObject[], bbox: BBox,
): SceneObject[] {
  return objects.filter(
    (o) => o.selectable !== false && objectIntersectsBBox(o, bbox),
  );
}
