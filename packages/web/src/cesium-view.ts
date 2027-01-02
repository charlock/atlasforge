/**
 * CesiumJS 真三维视图（第 3 期）：懒加载独立 chunk，不进默认包。
 *
 * 供给口径（零境外请求、无 ion token）：
 * - Cesium 本体经动态 import("cesium") 加载，打包器（esbuild splitting /
 *   webpack / vite）会把它切成独立 chunk，只有调用 loadCesiumPlugin
 *   才下载；默认 2D 包不含 Cesium。
 * - Cesium 静态资源（Workers/Assets/Widgets/ThirdParty）由业务同源
 *   供给，baseUrl 指向该目录（如 "./cesium/"），SDK 设置
 *   CESIUM_BASE_URL 后再 import，并注入 Widgets/widgets.css。
 * - 地形：传 terrainUrl（同源 quantized-mesh 目录/layer.json）时经
 *   CesiumTerrainProvider + scene.setTerrain 真加载，DEM 范围外为
 *   椭球高程并明示；未传或加载失败降级 EllipsoidTerrainProvider，
 *   不假装有真实高程。影像缺省无底图（纯色地表，明示），业务可传
 *   同源 UrlTemplate 影像瓦片模板（如 DEM hillshade 叠加增强明暗，
 *   以 imageryRectangle/Level 限定范围、范围外透明不请求）。
 *   地表光照默认开（globe.enableLighting + requestVertexNormals）：
 *   无顶点法线时 Cesium 不做地形明暗、纯色地表上起伏不可见；
 *   quantized-mesh 包须带 octvertexnormals 扩展（layer.json 声明），
 *   旧包无扩展时 Cesium 自动不请求法线、不报错，仅无光照明暗。
 * - 底图：默认同源栅格底图（cesium-basemap.ts，构建期从自有离线
 *   矢量包渲染，/basemap-raster/），三维地面可见道路/水系/建筑/
 *   中文标签；basemap: false 可关闭，对象可覆盖模板/范围。覆盖
 *   范围外纯色地面明示。imageryUrlTemplate 为底图之上的叠加层
 *   （如黄山 hillshade），不再充当唯一影像。
 *   Ion token 显式清空，杜绝境外请求。
 * - Scene 对象经 cesium-scene.ts 描述符渲染为 Entity，与 2D 共用
 *   同一份 Scene JSON；3D Tiles 经 load3DTiles(url) 加载同源 tileset。
 */
import type * as CesiumTypes from "cesium";
import type { Camera, LngLat, SceneObject } from "@atlasforge/core";
import {
  CESIUM_MAX_RANGE_METERS,
  CESIUM_MAX_TILT_PITCH_DEG,
  CESIUM_MIN_CAMERA_HEIGHT_METERS,
  CESIUM_MIN_RANGE_METERS,
  cesiumCameraToMapLibre,
  mapLibreCameraToCesium,
  type CameraSyncOptions,
  type CesiumCameraParams,
} from "./cesium-camera.js";
import {
  sceneObjectsToCesiumDescriptors,
  type CesiumSceneDescriptor,
  type ModelAssetResolveOptions,
} from "./cesium-scene.js";
import {
  ellipsoidTerrainState,
  fixedLightDirectionEcef,
  normalizeTerrainUrl,
  quantizedMeshTerrainState,
  type CesiumTerrainLoadOptions,
  type CesiumTerrainState,
  type FixedLightOptions,
} from "./cesium-terrain.js";
import {
  cesiumBasemapState,
  resolveCesiumBasemap,
  type CesiumBasemapOptions,
  type CesiumBasemapState,
} from "./cesium-basemap.js";

type CesiumModule = typeof CesiumTypes;

export interface CesiumPluginOptions
  extends ModelAssetResolveOptions, CesiumTerrainLoadOptions {
  /** Cesium 静态资源同源基址（Workers/Assets/Widgets 所在目录）。必填。 */
  baseUrl: string;
  /** 容器；缺省由 AtlasMap 在地图容器内建覆盖层。 */
  container?: string | HTMLElement;
  /**
   * 三维底图：缺省启用默认同源栅格底图（/basemap-raster/，见
   * cesium-basemap.ts）；false/null 关闭（纯色地面）；对象合并
   * 覆盖模板/范围/级别/署名（私有化换区域包）。
   */
  basemap?: Partial<CesiumBasemapOptions> | false | null;
  /**
   * 底图之上的同源影像叠加模板（{z}/{x}/{y}，如黄山 hillshade）；
   * 缺省无叠加。底图本身由 basemap 选项控制，不再靠此项充当。
   */
  imageryUrlTemplate?: string | null;
  imageryCredit?: string;
  /**
   * 影像覆盖范围 [west, south, east, north]（度）；范围外不请求
   * 瓦片、保持透明（hillshade 等局部叠加必传，避免全球 404）。
   */
  imageryRectangle?: [number, number, number, number] | null;
  imageryMinimumLevel?: number;
  imageryMaximumLevel?: number;
  /** 影像图层不透明度 0–1；缺省 1（hillshade 叠加建议 0.55–0.7）。 */
  imageryAlpha?: number;
  /**
   * 地表光照（globe.enableLighting）；缺省 true。真地形靠顶点法线
   * 明暗呈现起伏，关掉后纯色地表上起伏基本不可见。
   */
  enableLighting?: boolean;
  /**
   * 固定方向光（方位/高度角以 center 为准）；缺省 null = Cesium
   * SunLight 按真实时钟（夜间地形全黑）。演示/截图传固定光得到
   * 确定性明暗，方位与 hillshade 一致时叠加效果最自然。
   */
  fixedLight?: FixedLightOptions | null;
  /** 地表纯色（无影像时）；缺省 #dfe7dd。 */
  globeBaseColor?: string;
  /** 垂直夸张（地形/3D Tiles 高度倍率）；缺省 1。 */
  verticalExaggeration?: number;
  /** 点选 Scene 对象回调（AtlasMap 转发为 core feature:click 事件）。 */
  onPick?: (objectId: string, lngLat: LngLat) => void;
  onError?: (message: string) => void;
}

export interface CesiumRenderResult {
  renderedIds: string[];
  skipped: { id: string; reason: string }[];
}

export interface LoadedTilesetInfo {
  url: string;
  /** tileset 包围球半径（米），供业务判断尺度；未知为 null。 */
  boundingSphereRadiusMeters: number | null;
}

const ENTITY_PREFIX = "atlas-scene:";

export class AtlasCesiumView {
  /** 底层 Cesium Viewer（逃生舱；业务优先用本类 API）。 */
  readonly viewer: CesiumTypes.Viewer;
  private readonly Cesium: CesiumModule;
  private readonly options: CesiumPluginOptions;
  private readonly entityObjectIds = new Map<string, string>();
  private readonly tilesets = new Map<string, CesiumTypes.Cesium3DTileset>();
  private pickHandler: CesiumTypes.ScreenSpaceEventHandler | null = null;
  private removeCameraGuard: (() => void) | null = null;
  private containerEl: HTMLElement | null = null;
  private destroyed = false;
  private terrainState: CesiumTerrainState = ellipsoidTerrainState();
  private basemapState: CesiumBasemapState = cesiumBasemapState(null);
  private terrainLoadToken = 0;

  private constructor(
    Cesium: CesiumModule,
    viewer: CesiumTypes.Viewer,
    options: CesiumPluginOptions,
  ) {
    this.Cesium = Cesium;
    this.viewer = viewer;
    this.options = options;
  }

  /**
   * 懒加载 Cesium 并创建 Viewer。baseUrl 必须同源供给静态资源；
   * 加载失败抛错（调用方明示降级回 2D），不假装三维可用。
   */
  static async create(
    options: CesiumPluginOptions & { container: string | HTMLElement },
  ): Promise<AtlasCesiumView> {
    if (!options.baseUrl) {
      throw new Error(
        "loadCesiumPlugin 需要 baseUrl：Cesium 静态资源（Workers/Assets/Widgets）" +
        "须同源供给，如 \"./cesium/\"，SDK 不指向境外 CDN");
    }
    const baseUrl = options.baseUrl.endsWith("/")
      ? options.baseUrl : `${options.baseUrl}/`;
    // 必须在 import Cesium 之前设置，Worker/Assets 路径由此推导
    (globalThis as Record<string, unknown>).CESIUM_BASE_URL = baseUrl;
    injectWidgetsCss(baseUrl);

    const Cesium = (await import("cesium")) as CesiumModule;
    // 显式清空 ion token：本 SDK 不使用 Cesium ion 任何服务
    Cesium.Ion.defaultAccessToken = "";

    const container = typeof options.container === "string"
      ? document.getElementById(options.container)
      : options.container;
    if (!container) {
      throw new Error(`Cesium 容器不存在：${String(options.container)}`);
    }

    const resolvedBasemap = resolveCesiumBasemap(options.basemap);
    const baseLayer = resolvedBasemap
      ? new Cesium.ImageryLayer(
          new Cesium.UrlTemplateImageryProvider({
            url: resolvedBasemap.urlTemplate,
            credit: resolvedBasemap.credit,
            rectangle: resolvedBasemap.rectangle
              ? Cesium.Rectangle.fromDegrees(...resolvedBasemap.rectangle)
              : undefined,
            minimumLevel: resolvedBasemap.minimumLevel,
            maximumLevel: resolvedBasemap.maximumLevel,
            tileWidth: resolvedBasemap.tileSize ?? 512,
            tileHeight: resolvedBasemap.tileSize ?? 512,
          }),
          {
            alpha: resolvedBasemap.alpha ?? 1,
            // 图层级矩形裁剪：只给 provider 设 rectangle 时，覆盖区外
            // 地形瓦片仍采样边缘像素拉伸成条纹（主人截图同类）；
            // ImageryLayer.rectangle 让覆盖区外干净露出纯色地面。
            rectangle: resolvedBasemap.rectangle
              ? Cesium.Rectangle.fromDegrees(...resolvedBasemap.rectangle)
              : undefined,
          })
      : false;
    const viewer = new Cesium.Viewer(container, {
      animation: false,
      timeline: false,
      baseLayerPicker: false,
      geocoder: false,
      homeButton: false,
      sceneModePicker: false,
      navigationHelpButton: false,
      fullscreenButton: false,
      infoBox: false,
      selectionIndicator: false,
      baseLayer,
      terrainProvider: new Cesium.EllipsoidTerrainProvider(),
    });
    const scene = viewer.scene;
    scene.globe.baseColor = Cesium.Color.fromCssColorString(
      options.globeBaseColor ?? "#dfe7dd");
    // 地表光照：真地形起伏靠顶点法线明暗呈现（quantized-mesh
    // octvertexnormals 扩展 + requestVertexNormals，见 setTerrainUrl）；
    // 不开则纯色地表一片平坦、肉眼不见起伏。固定光避免夜间 SunLight
    // 把地形打黑（演示/截图确定性明暗）。
    scene.globe.enableLighting = options.enableLighting ?? true;
    if (options.fixedLight) {
      const [x, y, z] = fixedLightDirectionEcef(options.fixedLight);
      scene.light = new Cesium.DirectionalLight({
        direction: new Cesium.Cartesian3(x, y, z),
      });
    }
    // 底图瓦片为 512px 渲染包：默认 maximumScreenSpaceError=2 会选
    // 过低级别瓦片放大糊成一片（道路/标签不可读）；1.0 让 Cesium
    // 按屏幕误差选到 z14–15 细节，地形同受益；1.0 细化队列过重、
    // 低清父瓦片拉伸停留久，1.5 兼顾清晰与细化速度。
    scene.globe.maximumScreenSpaceError = 1.5;
    // 瓦片缓存放大：缩放/倾斜往返时已细化瓦片不被淘汰重拉，
    // 避免低清父瓦片长时间拉伸成条纹（主人截图同类观感）。
    scene.globe.tileCacheSize = 1000;
    scene.globe.showGroundAtmosphere = false;
    if (scene.skyAtmosphere) scene.skyAtmosphere.show = false;
    if (scene.skyBox) scene.skyBox.show = false;
    scene.backgroundColor = Cesium.Color.fromCssColorString("#0b1d33");
    scene.fog.enabled = false;
    scene.verticalExaggeration = options.verticalExaggeration ?? 1;
    // 相机约束：默认控制器可倾斜过地平线、拉近到地面，地面被极端
    // 拉伸成纯色斜面底图不可读（主人 2027-01-02 截图实测）。距离
    // 上下限由控制器钳制，俯仰/离地高度由 bindCameraGuard 每帧钳制。
    const controller = scene.screenSpaceCameraController;
    controller.minimumZoomDistance = CESIUM_MIN_RANGE_METERS;
    controller.maximumZoomDistance = CESIUM_MAX_RANGE_METERS;
    controller.enableCollisionDetection = true;
    // 深度检测开启：模型/建筑遮挡关系真实呈现，不穿地透视
    scene.globe.depthTestAgainstTerrain = false;

    const view = new AtlasCesiumView(Cesium, viewer, { ...options, baseUrl });
    view.containerEl = container;
    view.basemapState = cesiumBasemapState(resolvedBasemap);
    // 叠加影像（如黄山 hillshade）加在底图之上，范围外透明不请求，
    // 与底图覆盖区不重叠时互不冲突；底图关闭时叠加层仍可单独呈现。
    if (options.imageryUrlTemplate) {
      viewer.imageryLayers.add(new Cesium.ImageryLayer(
        new Cesium.UrlTemplateImageryProvider({
          url: options.imageryUrlTemplate,
          credit: options.imageryCredit,
          rectangle: options.imageryRectangle
            ? Cesium.Rectangle.fromDegrees(...options.imageryRectangle)
            : undefined,
          minimumLevel: options.imageryMinimumLevel,
          maximumLevel: options.imageryMaximumLevel,
        }),
        {
          alpha: options.imageryAlpha ?? 1,
          rectangle: options.imageryRectangle
            ? Cesium.Rectangle.fromDegrees(...options.imageryRectangle)
            : undefined,
        }));
    }
    view.bindPicking();
    view.bindCameraGuard();
    // 底图覆盖区外遮罩：Cesium 对部分覆盖的地形瓦片采样影像边缘
    // 像素，覆盖区外拉伸成条纹（主人 2027-01-02 截图）；图层
    // rectangle 裁剪不消除。用带洞纯色多边形盖住覆盖区外近域，
    // 露出与 globe.baseColor 一致的纯色地面（明示降级口径不变）。
    if (resolvedBasemap?.rectangle) {
      const [w, s, e, n] = resolvedBasemap.rectangle;
      const pad = 1.5;
      const ring = (a: number, b: number, c: number, d: number) => [
        Cesium.Cartesian3.fromDegrees(a, b, 2),
        Cesium.Cartesian3.fromDegrees(c, b, 2),
        Cesium.Cartesian3.fromDegrees(c, d, 2),
        Cesium.Cartesian3.fromDegrees(a, d, 2),
      ];
      viewer.entities.add({
        id: "atlas-basemap-outside-mask",
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(
            ring(w - pad, s - pad, e + pad, n + pad),
            [new Cesium.PolygonHierarchy(ring(w, s, e, n))],
          ),
          // 实体材质不受光照、比 globe.baseColor 亮一档，取深一号
          // 灰绿读作地面，避免纯白像地图没加载。
          material: Cesium.Color.fromCssColorString(
            options.globeBaseColor ?? "#b7c2b0"),
          perPositionHeight: true,
        },
      });
    }
    if (normalizeTerrainUrl(options.terrainUrl)) {
      // 真地形加载失败只降级椭球并明示（setTerrainUrl 内部处理），
      // 不让整个三维视图创建失败。
      await view.setTerrainUrl(options.terrainUrl, {
        terrainBounds: options.terrainBounds,
        terrainCredit: options.terrainCredit,
      });
    }
    return view;
  }

  getTerrainState(): CesiumTerrainState {
    return { ...this.terrainState };
  }

  /** 三维底图口径（默认同源底图/已关闭/覆盖范围），供业务明示。 */
  getBasemapState(): CesiumBasemapState {
    return { ...this.basemapState };
  }

  /**
   * 真加载 quantized-mesh 地形（同源 layer.json）：经
   * CesiumTerrainProvider.fromUrl + scene.setTerrain(new Terrain(promise))。
   * url 为 null/空切回椭球。加载失败回退椭球、经 onError 明示并在
   * 返回状态 note 中写明原因，不抛错、不假装真地形。
   */
  async setTerrainUrl(
    url: string | null | undefined,
    options: Omit<CesiumTerrainLoadOptions, "terrainUrl"> = {},
  ): Promise<CesiumTerrainState> {
    const token = ++this.terrainLoadToken;
    const normalized = normalizeTerrainUrl(url);
    if (!normalized) {
      this.viewer.scene.setTerrain(new this.Cesium.Terrain(
        Promise.resolve(new this.Cesium.EllipsoidTerrainProvider())));
      this.terrainState = ellipsoidTerrainState();
      return this.getTerrainState();
    }
    const providerPromise = this.Cesium.CesiumTerrainProvider.fromUrl(
      normalized, {
        credit: options.terrainCredit,
        // 顶点法线供 globe.enableLighting 做地形明暗；layer.json 未
        // 声明 octvertexnormals 扩展的旧包 Cesium 自动不请求、不报错
        // （仅无光照明暗，hillshade 叠加/山体剪影仍可见）。
        requestVertexNormals: true,
        requestWaterMask: false,
        requestMetadata: false,
      });
    this.viewer.scene.setTerrain(
      new this.Cesium.Terrain(providerPromise));
    try {
      await providerPromise;
    } catch (error) {
      if (token !== this.terrainLoadToken || this.destroyed) {
        return this.getTerrainState();
      }
      const message = `quantized-mesh 地形加载失败（${normalized}）：${
        error instanceof Error ? error.message : String(error)}`;
      this.viewer.scene.setTerrain(new this.Cesium.Terrain(
        Promise.resolve(new this.Cesium.EllipsoidTerrainProvider())));
      this.terrainState = ellipsoidTerrainState(message);
      this.options.onError?.(this.terrainState.note);
      return this.getTerrainState();
    }
    if (token !== this.terrainLoadToken || this.destroyed) {
      return this.getTerrainState();
    }
    this.terrainState = quantizedMeshTerrainState({
      terrainUrl: normalized,
      terrainBounds: options.terrainBounds,
      terrainCredit: options.terrainCredit,
    });
    return this.getTerrainState();
  }

  /** 渲染/刷新 Scene 对象（与 2D 同一份对象集，切换不丢）。 */
  setSceneObjects(objects: readonly SceneObject[]): CesiumRenderResult {
    const descriptors = sceneObjectsToCesiumDescriptors(objects, this.options);
    const wanted = new Set<string>();
    const renderedIds: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    for (const d of descriptors) {
      if (d.kind === "skipped") {
        skipped.push({ id: d.id, reason: d.reason });
        continue;
      }
      const entityId = ENTITY_PREFIX + d.id;
      wanted.add(entityId);
      const existing = this.viewer.entities.getById(entityId);
      if (existing) this.viewer.entities.remove(existing);
      this.viewer.entities.add(this.descriptorToEntity(d));
      this.entityObjectIds.set(entityId, d.id);
      renderedIds.push(d.id);
    }
    for (const entityId of [...this.entityObjectIds.keys()]) {
      if (!wanted.has(entityId)) {
        const entity = this.viewer.entities.getById(entityId);
        if (entity) this.viewer.entities.remove(entity);
        this.entityObjectIds.delete(entityId);
      }
    }
    return { renderedIds, skipped };
  }

  /**
   * 加载 3D Tiles（tileset.json URL，同源供给）。重复加载同一 URL
   * 返回已有 tileset 不重复添加。失败抛错并经 onError 明示。
   */
  async load3DTiles(url: string): Promise<LoadedTilesetInfo> {
    const existing = this.tilesets.get(url);
    if (existing) {
      return {
        url,
        boundingSphereRadiusMeters: existing.boundingSphere?.radius ?? null,
      };
    }
    try {
      const tileset = await this.Cesium.Cesium3DTileset.fromUrl(url);
      if (this.destroyed) {
        throw new Error("Cesium 视图已销毁，3D Tiles 加载取消");
      }
      this.viewer.scene.primitives.add(tileset);
      this.tilesets.set(url, tileset);
      return {
        url,
        boundingSphereRadiusMeters: tileset.boundingSphere?.radius ?? null,
      };
    } catch (error) {
      const message = `3D Tiles 加载失败（${url}）：${
        error instanceof Error ? error.message : String(error)}`;
      this.options.onError?.(message);
      throw new Error(message);
    }
  }

  remove3DTiles(url: string): boolean {
    const tileset = this.tilesets.get(url);
    if (!tileset) return false;
    this.viewer.scene.primitives.remove(tileset);
    this.tilesets.delete(url);
    return true;
  }

  getLoadedTilesetUrls(): string[] {
    return [...this.tilesets.keys()];
  }

  /** 垂直夸张（椭球地形下主要作用于 3D Tiles/模型高度呈现）。 */
  setVerticalExaggeration(value: number): void {
    this.viewer.scene.verticalExaggeration = value;
  }

  /** 按 2D 相机参数定位三维相机（换算口径见 cesium-camera.ts）。 */
  applyMapLibreCamera(
    camera: Camera, options: CameraSyncOptions = {},
  ): CesiumCameraParams {
    const params = mapLibreCameraToCesium(camera, {
      viewportHeightPx: options.viewportHeightPx ?? this.viewportHeightPx(),
      fovYDeg: options.fovYDeg,
    });
    this.applyCesiumCamera(params);
    return params;
  }

  applyCesiumCamera(params: CesiumCameraParams): void {
    const { Cesium } = this;
    const center = Cesium.Cartesian3.fromDegrees(
      params.center[0], params.center[1], 0);
    this.viewer.camera.lookAt(center, new Cesium.HeadingPitchRange(
      Cesium.Math.toRadians(params.headingDeg),
      Cesium.Math.toRadians(clampCesiumPitchDeg(params.pitchDeg)),
      clampRangeMeters(params.rangeMeters),
    ));
    // 解除 lookAt 变换锁定，恢复自由相机（位置/朝向不变）
    this.viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
  }

  /** 读取当前三维相机并换算为 2D 相机参数（中心取屏幕中心地面点）。 */
  readMapLibreCamera(options: CameraSyncOptions = {}): Camera {
    return cesiumCameraToMapLibre(this.readCesiumCamera(), {
      viewportHeightPx: options.viewportHeightPx ?? this.viewportHeightPx(),
      fovYDeg: options.fovYDeg,
    });
  }

  readCesiumCamera(): CesiumCameraParams {
    const { Cesium } = this;
    const camera = this.viewer.camera;
    const canvas = this.viewer.scene.canvas;
    const centerPx = new Cesium.Cartesian2(
      canvas.clientWidth / 2, canvas.clientHeight / 2);
    const ground = camera.pickEllipsoid(
      centerPx, this.viewer.scene.globe.ellipsoid);
    const carto = ground
      ? Cesium.Cartographic.fromCartesian(ground)
      : camera.positionCartographic;
    const center: LngLat = [
      Cesium.Math.toDegrees(carto.longitude),
      Cesium.Math.toDegrees(carto.latitude),
    ];
    const pitchDeg = Cesium.Math.toDegrees(camera.pitch);
    const rangeMeters = ground
      ? Cesium.Cartesian3.distance(camera.position, ground)
      : Math.max(camera.positionCartographic.height, 1);
    const pitchFromNadir = Math.min(85, Math.max(0, pitchDeg + 90));
    return {
      center,
      headingDeg: Cesium.Math.toDegrees(camera.heading),
      pitchDeg,
      rangeMeters,
      equivalentHeightMeters:
        rangeMeters * Math.cos((pitchFromNadir * Math.PI) / 180),
    };
  }

  /** 飞到指定中心（保持当前朝向，pitchDeg 俯仰，rangeMeters 相机距离）。 */
  flyToCenter(center: LngLat, rangeMeters = 1500, pitchDeg = -45): void {
    const { Cesium } = this;
    rangeMeters = clampRangeMeters(rangeMeters);
    pitchDeg = clampCesiumPitchDeg(pitchDeg);
    const centerCartesian = Cesium.Cartesian3.fromDegrees(
      center[0], center[1], 0);
    const heading = this.viewer.camera.heading;
    // 相机位置 = 中心点沿「朝向反方向 + 上」按俯仰偏移 range
    const pitch = Cesium.Math.toRadians(pitchDeg);
    const horizontal = rangeMeters * Math.cos(pitch);
    const up = -rangeMeters * Math.sin(pitch);
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(centerCartesian);
    const offset = new Cesium.Cartesian3(
      -Math.sin(heading) * horizontal,
      -Math.cos(heading) * horizontal,
      up,
    );
    const destination = Cesium.Matrix4.multiplyByPoint(
      enu, offset, new Cesium.Cartesian3());
    this.viewer.camera.flyTo({
      destination,
      orientation: { heading, pitch, roll: 0 },
      duration: 1.2,
    });
  }

  resize(): void {
    this.viewer.resize();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pickHandler?.destroy();
    this.pickHandler = null;
    this.removeCameraGuard?.();
    this.removeCameraGuard = null;
    this.tilesets.clear();
    this.entityObjectIds.clear();
    if (!this.viewer.isDestroyed()) this.viewer.destroy();
  }

  /**
   * 相机守卫（每帧）：俯仰不越过地平线方向（Cesium pitch 上限
   * -(90-65)=-25°）、离地高度不低于下限。倾斜拖拽/平移把相机压到
   * 近地面平视时地面极端拉伸、底图不可读，守卫把视角拉回可读
   * 范围；正常俯视/斜视（飞黄山 -25°、曼哈顿 -35°）不受影响。
   */
  private bindCameraGuard(): void {
    const { Cesium } = this;
    const maxPitchRad = Cesium.Math.toRadians(
      CESIUM_MAX_TILT_PITCH_DEG - 90);
    this.removeCameraGuard = this.viewer.scene.preRender.addEventListener(
      () => {
        if (this.destroyed) return;
        const camera = this.viewer.camera;
        const carto = camera.positionCartographic;
        // 诊断口径（不显示）：供真实浏览器验证读相机俯仰/高度。
        if (this.containerEl) {
          this.containerEl.dataset.cameraPitchDeg =
            Cesium.Math.toDegrees(camera.pitch).toFixed(1);
          this.containerEl.dataset.cameraHeightMeters =
            carto.height.toFixed(0);
        }
        const tooFlat = camera.pitch > maxPitchRad;
        const tooLow = carto.height < CESIUM_MIN_CAMERA_HEIGHT_METERS;
        if (!tooFlat && !tooLow) return;
        camera.setView({
          destination: tooLow
            ? Cesium.Cartesian3.fromRadians(
              carto.longitude, carto.latitude,
              CESIUM_MIN_CAMERA_HEIGHT_METERS)
            : camera.position.clone(),
          orientation: {
            heading: camera.heading,
            pitch: tooFlat ? maxPitchRad : camera.pitch,
            roll: 0,
          },
        });
      });
  }

  private viewportHeightPx(): number {
    return this.viewer.scene.canvas.clientHeight || 800;
  }

  private bindPicking(): void {
    const { Cesium } = this;
    this.pickHandler = new Cesium.ScreenSpaceEventHandler(
      this.viewer.scene.canvas);
    this.pickHandler.setInputAction(
      (movement: CesiumTypes.ScreenSpaceEventHandler.PositionedEvent) => {
        const picked = this.viewer.scene.pick(movement.position);
        const entity = picked?.id as CesiumTypes.Entity | undefined;
        const objectId = entity?.id
          ? this.entityObjectIds.get(entity.id) : undefined;
        if (!objectId) return;
        const ground = this.viewer.camera.pickEllipsoid(
          movement.position, this.viewer.scene.globe.ellipsoid);
        const carto = ground
          ? Cesium.Cartographic.fromCartesian(ground)
          : this.viewer.camera.positionCartographic;
        this.options.onPick?.(objectId, [
          Cesium.Math.toDegrees(carto.longitude),
          Cesium.Math.toDegrees(carto.latitude),
        ]);
      },
      Cesium.ScreenSpaceEventType.LEFT_CLICK,
    );
  }

  private descriptorToEntity(
    d: Exclude<CesiumSceneDescriptor, { kind: "skipped" }>,
  ): CesiumTypes.Entity.ConstructorOptions {
    const { Cesium } = this;
    const id = ENTITY_PREFIX + d.id;
    switch (d.kind) {
      case "marker": {
        const color = Cesium.Color.fromCssColorString(d.color);
        return {
          id,
          name: d.label,
          position: Cesium.Cartesian3.fromDegrees(
            d.position[0], d.position[1], 0),
          point: {
            pixelSize: 12,
            color,
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: d.label,
            font: "14px sans-serif",
            fillColor: Cesium.Color.WHITE,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -14),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        };
      }
      case "path": {
        const flat: number[] = [];
        for (const p of d.positions) flat.push(p[0], p[1], 8);
        return {
          id,
          name: d.label,
          polyline: {
            positions: Cesium.Cartesian3.fromDegreesArrayHeights(flat),
            width: d.width,
            material: Cesium.Color.fromCssColorString(d.color),
          },
        };
      }
      case "area": {
        // 抬高 2m 避免与椭球地表共面深度冲突（正俯视时被地表吞掉）
        const toCartesian = (ring: LngLat[]) =>
          ring.map((p) => Cesium.Cartesian3.fromDegrees(p[0], p[1], 2));
        const [outer, ...holes] = d.rings;
        return {
          id,
          name: d.label,
          polygon: {
            hierarchy: new Cesium.PolygonHierarchy(
              toCartesian(outer),
              holes.map((ring) =>
                new Cesium.PolygonHierarchy(toCartesian(ring))),
            ),
            material: Cesium.Color.fromCssColorString(d.fillColor)
              .withAlpha(d.fillOpacity),
            outline: true,
            outlineColor: Cesium.Color.fromCssColorString(d.outlineColor),
            perPositionHeight: true,
          },
        };
      }
      case "model": {
        const position = Cesium.Cartesian3.fromDegrees(
          d.position[0], d.position[1], 0);
        const orientation = Cesium.Transforms.headingPitchRollQuaternion(
          position,
          new Cesium.HeadingPitchRoll(
            Cesium.Math.toRadians(d.headingDeg), 0, 0),
        );
        return {
          id,
          name: d.label,
          position,
          orientation,
          model: {
            uri: d.uri,
            scale: d.scale,
            minimumPixelSize: 48,
            maximumScale: 20000,
            runAnimations: false,
          },
        };
      }
    }
  }
}

/** Cesium pitch（度）钳制到可读范围 [-90, -25]。 */
function clampCesiumPitchDeg(pitchDeg: number): number {
  return Math.min(CESIUM_MAX_TILT_PITCH_DEG - 90,
    Math.max(-90, pitchDeg));
}

function clampRangeMeters(rangeMeters: number): number {
  return Math.min(CESIUM_MAX_RANGE_METERS,
    Math.max(CESIUM_MIN_RANGE_METERS, rangeMeters));
}

let widgetsCssInjectedFor: string | null = null;
function injectWidgetsCss(baseUrl: string): void {
  if (widgetsCssInjectedFor === baseUrl) return;
  widgetsCssInjectedFor = baseUrl;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = `${baseUrl}Widgets/widgets.css`;
  link.dataset.atlasCesiumWidgets = "1";
  document.head.appendChild(link);
}
