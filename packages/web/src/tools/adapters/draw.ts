/**
 * 8 绘制编辑：Terra Draw + MapLibre adapter（均 MIT）适配层。
 * 选型：与 9 Geoman Free 二选一选 Terra（全功能 MIT、内置撤销重做
 * 与吸附、无 open-core 分界；Geoman undo/redo 在商业 Pro，落选不装）。
 * marker 默认图为境外 GitHub raw，已覆盖为 data URI，零境外请求。
 */
import {
  TerraDraw, TerraDrawLineStringMode, TerraDrawPointMode,
  TerraDrawPolygonMode, TerraDrawSelectMode,
  TerraDrawModeUndoRedo, TerraDrawSessionUndoRedo,
} from "terra-draw";
import { TerraDrawMapLibreGLAdapter } from "terra-draw-maplibre-gl-adapter";
import type { ToolContext, ToolHandle } from "../registry.js";
import { hydrateIconButtons } from "../../ux.js";
import { DRAW_STYLE } from "../../draw-style.js";

const MARKER_DATA_URI =
  "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24">' +
    '<circle cx="12" cy="12" r="8" fill="#2563eb" stroke="#fff" ' +
    'stroke-width="3"/></svg>');

export type DrawModeName = "select" | "point" | "linestring" | "polygon";

export default function createDrawTool(ctx: ToolContext): ToolHandle {
  const draw = new TerraDraw({
    adapter: new TerraDrawMapLibreGLAdapter({ map: ctx.map }),
    modes: [
      new TerraDrawSelectMode({
        flags: {
          point: { feature: { draggable: true } },
          linestring: {
            feature: {
              draggable: true,
              coordinates: {
                draggable: true, deletable: true,
                snappable: { toCoordinate: true, toLine: true },
              },
            },
          },
          polygon: {
            feature: {
              draggable: true,
              coordinates: {
                draggable: true, deletable: true,
                snappable: { toCoordinate: true, toLine: true },
              },
            },
          },
        },
        styles: {
          selectedMarkerUrl: MARKER_DATA_URI,
          // 与测量统一（DRAW_STYLE）：选中线 3、面描边 2/填充 0.1、
          // 选中顶点半径 5+白描边 2、中点半径 3
          selectedLineStringWidth: DRAW_STYLE.completedLineWidth,
          selectedPolygonOutlineWidth: DRAW_STYLE.lineWidth,
          selectedPolygonFillOpacity: DRAW_STYLE.fillOpacity,
          selectionPointWidth: DRAW_STYLE.vertexActiveRadius,
          selectionPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          selectionPointOutlineColor: "#ffffff",
          midPointWidth: DRAW_STYLE.midPointRadius,
          midPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          midPointOutlineColor: "#ffffff",
        },
      }),
      new TerraDrawPointMode({
        styles: {
          pointWidth: DRAW_STYLE.vertexActiveRadius,
          pointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          pointOutlineColor: "#ffffff",
          snappingPointWidth: DRAW_STYLE.vertexActiveRadius,
          snappingPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          snappingPointOutlineColor: "#ffffff",
          editedPointWidth: DRAW_STYLE.vertexActiveRadius,
          editedPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          editedPointOutlineColor: "#ffffff",
        },
      }),
      new TerraDrawLineStringMode({
        snapping: { toCoordinate: true, toLine: true },
        styles: {
          lineStringWidth: DRAW_STYLE.lineWidth,
          coordinatePointWidth: DRAW_STYLE.vertexRadius,
          coordinatePointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          coordinatePointOutlineColor: "#ffffff",
          closingPointWidth: DRAW_STYLE.vertexActiveRadius,
          closingPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          closingPointOutlineColor: "#ffffff",
          snappingPointWidth: DRAW_STYLE.vertexActiveRadius,
          snappingPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          snappingPointOutlineColor: "#ffffff",
        },
      }),
      new TerraDrawPolygonMode({
        snapping: { toCoordinate: true, toLine: true },
        styles: {
          outlineWidth: DRAW_STYLE.lineWidth,
          fillOpacity: DRAW_STYLE.fillOpacity,
          coordinatePointWidth: DRAW_STYLE.vertexRadius,
          coordinatePointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          coordinatePointOutlineColor: "#ffffff",
          closingPointWidth: DRAW_STYLE.vertexActiveRadius,
          closingPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          closingPointOutlineColor: "#ffffff",
          snappingPointWidth: DRAW_STYLE.vertexActiveRadius,
          snappingPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          snappingPointOutlineColor: "#ffffff",
          editedPointWidth: DRAW_STYLE.vertexActiveRadius,
          editedPointOutlineWidth: DRAW_STYLE.vertexStrokeWidth,
          editedPointOutlineColor: "#ffffff",
        },
      }),
    ],
    undoRedo: {
      modeLevel: new TerraDrawModeUndoRedo({ maxStackSize: 50 }),
      sessionLevel: new TerraDrawSessionUndoRedo({ maxStackSize: 50 }),
    },
  });
  draw.start();
  draw.setMode("select");
  const snapshot = () => draw.getSnapshot().map((f) => ({
    ...f,
    properties: { ...(f.properties ?? {}) },
  }));
  draw.on("change", (ids, type) =>
    ctx.emit("draw:change", { ids, type, features: snapshot() }));
  draw.on("finish", (id) =>
    ctx.emit("draw:finish", { id, features: snapshot() }));
  draw.on("select", (id) => ctx.emit("draw:select", { id }));
  draw.on("deselect", () => ctx.emit("draw:deselect", {}));

  // 中文工具栏（调用方也可只用 api 自备 UI，options.toolbar=false）
  let toolbar: HTMLDivElement | null = null;
  const buttons = new Map<string, HTMLButtonElement>();
  if (ctx.options.toolbar !== false) {
    toolbar = document.createElement("div");
    toolbar.dataset.atlasTool = "draw";
    toolbar.className = "maplibregl-ctrl maplibregl-ctrl-group";
    toolbar.style.cssText =
      "display:flex;gap:2px;padding:4px";
    const items: [string, string][] = [
      ["select", "选择"], ["point", "画点"], ["linestring", "画线"],
      ["polygon", "画面"], ["undo", "撤销"], ["redo", "重做"],
      ["clear", "清空"],
    ];
    for (const [mode, label] of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      // 纯图标（decorateMapControls 注入 Tabler），文字进 tooltip
      btn.dataset.uxTip = label;
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.dataset.drawMode = mode;
      btn.style.cssText = "cursor:pointer";
      btn.addEventListener("click", () => {
        if (mode === "undo") draw.undo();
        else if (mode === "redo") draw.redo();
        else if (mode === "clear") {
          draw.clear();
          ctx.emit("draw:change", { ids: [], type: "clear", features: [] });
        } else setMode(mode as DrawModeName);
      });
      buttons.set(mode, btn);
      toolbar.appendChild(btn);
    }
    const control = {
      onAdd: () => toolbar!,
      onRemove: () => toolbar?.remove(),
      getDefaultPosition: () => "top-left" as const,
    };
    ctx.map.addControl(control, "top-left");
    hydrateIconButtons(toolbar);
    (toolbar as unknown as { _control: unknown })._control = control;
  }
  function setMode(mode: DrawModeName): void {
    draw.setMode(mode);
    for (const [name, btn] of buttons) {
      const active = name === mode;
      btn.style.background = active ? "#2563eb" : "transparent";
      btn.style.color = active ? "#fff" : "";
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
    ctx.emit("draw:mode", { mode });
  }
  setMode("select");

  return {
    dispose: () => {
      try { draw.clear(); } catch { /* 已停 */ }
      try { draw.stop(); } catch { /* 已停 */ }
      const control = (toolbar as unknown as
        { _control?: Parameters<typeof ctx.map.removeControl>[0] } | null)
        ?._control;
      if (control) {
        try { ctx.map.removeControl(control); } catch { /* 已移除 */ }
      }
      toolbar?.remove();
    },
    api: {
      setMode: (mode: DrawModeName) => setMode(mode),
      getMode: () => draw.getMode(),
      getFeatures: () => snapshot(),
      addFeatures: (features: never[]) => draw.addFeatures(features),
      clear: () => draw.clear(),
      removeFeatures: (ids: never[]) => draw.removeFeatures(ids),
      undo: () => draw.undo(),
      redo: () => draw.redo(),
      canUndo: () => draw.canUndo(),
      canRedo: () => draw.canRedo(),
    } as ToolHandle["api"],
  };
}
