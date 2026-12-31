/**
 * AtlasMobileController：移动 SDK 核心状态机（纯逻辑，组件层薄封装）。
 * 职责：离线包 -> style/相机/署名准备；Scene 校验与渲染数据；图层数据集
 * 注册与离线查询；点选/框选事件发射（core 同名同义）；轨迹回放驱动。
 * 不碰文件 IO 与原生视图：文件经 PackFileAdapter 注入，渲染经 RN 组件层。
 */
import {
  assertScene, EventBus, validateScene,
  type AtlasEventMap, type BBox, type FeatureClickPayload, type LayerStyle,
  type LngLat, type Scene, type SelectedFeature, type TrackGap,
  type TrackPosition,
} from "@atlasforge/core";
import {
  buildAnnotationSource, layerFeaturesToRenderSource, sceneToRenderData,
  type AnnotationPoint, type SceneRenderData,
} from "./annotations.js";
import { mapErrorPayload, pressEventToFeatureClick } from "./events.js";
import type { OfflinePackManifest } from "./offline-pack.js";
import {
  OfflineFeatureIndex, type OfflineDataset, type QueryResult,
} from "./query.js";
import {
  buildMinimalOfflineStyle, buildOfflineStyle, packFileUri,
  type BuildOfflineStyleOptions,
} from "./style.js";
import { buildTrackRenderData, TrackPlayer, type TrackRenderData } from "./track.js";
import type { MobileCamera, RenderSource, StyleDocument } from "./types.js";

export interface PreparedOfflineMap {
  style: StyleDocument;
  camera: MobileCamera;
  /** 界面必须实际显示的署名（ODbL，不可只藏元数据）。 */
  attribution: string;
  warnings: string[];
  manifest: OfflinePackManifest;
}

export interface ControllerOptions {
  bus?: EventBus;
  onHandlerError?: (type: string, error: unknown) => void;
}

export class AtlasMobileController {
  readonly bus: EventBus;
  private manifest: OfflinePackManifest | null = null;
  private datasets: OfflineDataset[] = [];
  private index: OfflineFeatureIndex | null = null;
  private selectedIds: string[] = [];
  private trackPlayer: TrackPlayer | null = null;

  constructor(options: ControllerOptions = {}) {
    this.bus = options.bus ?? new EventBus({
      onHandlerError: options.onHandlerError as never,
    });
  }

  /**
   * 准备离线地图：清单 + 包根目录 +（可选）原始 style.json 内容 ->
   * 本地源 style。无原始 style 时用最小兜底 style 并警告。
   * 相机缺省取包中心/centerZoom；pitch 缺省 0（默认 2D）。
   */
  prepareOfflineMap(
    manifest: OfflinePackManifest,
    packRootUri: string,
    baseStyle?: unknown,
    options: BuildOfflineStyleOptions & { camera?: Partial<MobileCamera> } = {},
  ): PreparedOfflineMap {
    this.manifest = manifest;
    const built = baseStyle !== undefined
      ? buildOfflineStyle(baseStyle, manifest, packRootUri, options)
      : buildMinimalOfflineStyle(
          packFileUri(packRootUri, manifest.basemap.file),
          {
            attribution: manifest.basemap.attribution,
            minZoom: manifest.basemap.minZoom,
            maxZoom: manifest.basemap.maxZoom,
            bounds: manifest.basemap.bounds,
            glyphsUri: options.glyphsUri ??
              (manifest.glyphs
                ? `${packRootUri.replace(/\/+$/, "")}/${manifest.glyphs}`
                : undefined),
          },
        );
    const warnings = [...built.warnings];
    if (baseStyle === undefined) {
      warnings.push("未提供包内 style.json，已用最小兜底 style（OpenMapTiles 子集）；生产包应带构建流水线 style");
    }
    return {
      style: built.style,
      camera: {
        center: options.camera?.center ?? manifest.basemap.center,
        zoom: options.camera?.zoom ?? manifest.basemap.centerZoom ??
          manifest.basemap.maxZoom,
        pitch: options.camera?.pitch ?? 0,
        bearing: options.camera?.bearing ?? 0,
      },
      attribution: manifest.attribution,
      warnings,
      manifest,
    };
  }

  get currentManifest(): OfflinePackManifest | null {
    return this.manifest;
  }

  /** 地图样式加载完成（组件层 onDidFinishLoadingStyle 转发）。 */
  async notifyMapLoaded(degraded = false): Promise<void> {
    await this.bus.emit("map:load", { degraded });
  }

  /** 地图加载失败（组件层 onDidFailLoadingMap 转发，明示不假报正常）。 */
  async notifyMapError(message: string, degraded = false): Promise<void> {
    await this.bus.emit("map:error", mapErrorPayload("style", message, { degraded }));
  }

  /**
   * 载入 Scene：core 协议校验（未知对象明示跳过）-> 渲染数据 + scene:load 事件。
   * 校验失败抛 SceneValidationError，不部分渲染坏场景。
   */
  async loadScene(sceneInput: unknown): Promise<SceneRenderData> {
    const validation = validateScene(sceneInput);
    const scene = assertScene(sceneInput) as Scene;
    const data = sceneToRenderData(scene);
    await this.bus.emit("scene:load", {
      scene, skippedObjectIds: validation.skippedObjectIds,
    });
    return data;
  }

  /** 注册离线图层数据集（快照导出/GeoJSON），重建查询索引并发 layer:load。 */
  async registerDataset(
    dataset: OfflineDataset,
    options: { style?: LayerStyle | null; visible?: boolean } = {},
  ): Promise<{ source: RenderSource; skippedNoGeometry: number }> {
    this.datasets = [
      ...this.datasets.filter((d) => d.layerId !== dataset.layerId),
      dataset,
    ];
    this.index = new OfflineFeatureIndex(this.datasets);
    const rendered = layerFeaturesToRenderSource(dataset.layerId, dataset.features, {
      style: options.style, visible: options.visible,
      snapshotId: dataset.snapshotId, snapshotVersion: dataset.snapshotVersion,
    });
    await this.bus.emit("layer:load", {
      layerId: dataset.layerId,
      source: dataset.snapshotId ? "snapshot" : "layer",
      snapshotId: dataset.snapshotId,
      snapshotVersion: dataset.snapshotVersion,
      featureCount: dataset.features.length,
    });
    return rendered;
  }

  async removeDataset(layerId: string): Promise<void> {
    this.datasets = this.datasets.filter((d) => d.layerId !== layerId);
    this.index = this.datasets.length ? new OfflineFeatureIndex(this.datasets) : null;
    await this.bus.emit("layer:remove", { layerId });
  }

  async setLayerVisibility(layerId: string, visible: boolean): Promise<void> {
    await this.bus.emit("layer:visibility", { layerId, visible });
  }

  get queryIndex(): OfflineFeatureIndex | null {
    return this.index;
  }

  private requireIndex(): OfflineFeatureIndex {
    if (!this.index) {
      throw new Error("离线查询索引未建立：先 registerDataset 注册图层数据集");
    }
    return this.index;
  }

  queryBBox(bbox: BBox, options?: Parameters<OfflineFeatureIndex["queryBBox"]>[1]): QueryResult {
    return this.requireIndex().queryBBox(bbox, options);
  }

  queryPoint(lngLat: LngLat, options?: Parameters<OfflineFeatureIndex["queryPoint"]>[1]): QueryResult {
    return this.requireIndex().queryPoint(lngLat, options);
  }

  queryText(text: string, options?: Parameters<OfflineFeatureIndex["queryText"]>[1]): QueryResult {
    return this.requireIndex().queryText(text, options);
  }

  /** 标注点集 -> 渲染源（千级标注走 GeoJSON 图层，不走逐个 View）。 */
  annotationSource(
    points: readonly AnnotationPoint[],
    options?: Parameters<typeof buildAnnotationSource>[1],
  ): RenderSource {
    return buildAnnotationSource(points, options);
  }

  /**
   * 点选处理：RN onPress 原生事件 -> feature:click；原生未命中时
   * 用离线索引点半径兜底查询（半径内要素），仍无命中则 features=[]
   * 照发事件，不假装命中。坐标提取失败发 map:error 并返回 null。
   */
  async handlePress(
    nativeEvent: unknown,
    options: { fallbackRadiusMeters?: number } = {},
  ): Promise<FeatureClickPayload | null> {
    const payload = pressEventToFeatureClick(nativeEvent);
    if (!payload) {
      await this.bus.emit("map:error", mapErrorPayload(
        "other", "点选事件坐标提取失败，已明示丢弃该次点选", { degraded: true }));
      return null;
    }
    if (payload.features.length === 0 && this.index) {
      const fallback = this.index.queryPoint(payload.lngLat, {
        radiusMeters: options.fallbackRadiusMeters ?? 100,
        limit: 20,
      });
      payload.features = fallback.features;
    }
    await this.bus.emit("feature:click", payload);
    return payload;
  }

  /** 框选：离线索引 bbox 查询 -> boxselect + selection:change（replace/append/invert）。 */
  async boxSelect(
    bbox: BBox,
    mode: AtlasEventMap["boxselect"]["mode"] = "replace",
    options: { layerIds?: readonly string[]; limit?: number } = {},
  ): Promise<{ features: SelectedFeature[]; total: number; truncated: boolean }> {
    const result = this.requireIndex().queryBBox(bbox, options);
    const ids = result.features.map((f) => f.id);
    if (mode === "replace") {
      this.selectedIds = ids;
    } else if (mode === "append") {
      this.selectedIds = [...new Set([...this.selectedIds, ...ids])];
    } else {
      const idSet = new Set(ids);
      const kept = this.selectedIds.filter((id) => !idSet.has(id));
      const added = ids.filter((id) => !this.selectedIds.includes(id));
      this.selectedIds = [...kept, ...added];
    }
    await this.bus.emit("boxselect", { bbox, features: result.features, mode });
    await this.bus.emit("selection:change", { selectedIds: [...this.selectedIds] });
    return result;
  }

  get selection(): string[] {
    return [...this.selectedIds];
  }

  /** 轨迹渲染数据 + 建立回放器。 */
  loadTrack(
    trackId: string,
    points: readonly TrackPosition[],
    options: { gaps?: readonly TrackGap[]; gapSeconds?: number; color?: string } = {},
  ): TrackRenderData {
    this.trackPlayer = new TrackPlayer(trackId, points, { gaps: options.gaps });
    return buildTrackRenderData(trackId, points, options);
  }

  get player(): TrackPlayer | null {
    return this.trackPlayer;
  }

  /** 回放时钟推进并把 track:playback/track:gap 发进总线。 */
  async tickPlayback(nowMs: number): Promise<void> {
    if (!this.trackPlayer) throw new Error("轨迹未载入：先 loadTrack");
    const { events } = this.trackPlayer.tick(nowMs);
    for (const e of events) {
      if (e.type === "track:playback") await this.bus.emit("track:playback", e.payload);
      else await this.bus.emit("track:gap", e.payload);
    }
  }
}
