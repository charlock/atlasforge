# @atlasforge/web — Web SDK（MapLibre 2D + Cesium 3D）

## 第 3 期三维（CesiumJS 懒加载）

Cesium 本体经动态 `import("cesium")` 加载，打包器（esbuild splitting /
webpack / vite）切成独立 chunk，不进默认 2D 包（demo 实测：main
gzip 约 298KB，Cesium chunk minify 后 4.8MB / gzip 约 1.36MB，
仅点 3D 时下载）。静态资源（Workers/Assets/Widgets/ThirdParty，
约 7.5MB）须同源供给，`baseUrl` 指向该目录；零境外请求、
无 Cesium ion token（SDK 显式清空）。

```ts
const atlas = new AtlasMap({
  container: "map",
  style: "/basemap/style.json",
  cesium: {
    baseUrl: "./cesium/",          // Cesium 静态资源同源目录
    modelBaseUrl: "./3d/models/",  // glTF 资产同源基址
    // imageryUrlTemplate: "/imagery/{z}/{x}/{y}.png", // 可选同源影像
  },
  onViewModeChange: (mode) => console.log(mode),
});

await atlas.setViewMode("3d");     // 懒加载 Cesium + 相机同步 + 对象共用
await atlas.load3DTiles("./3d/3dtiles/lujiazui-sample/tileset.json");
await atlas.setViewMode("2d");     // 相机回写 MapLibre
```

### API

- `loadCesiumPlugin(options?) -> Promise<AtlasCesiumView>`：
  懒加载并创建三维视图（重复调用返回同一视图）；失败抛错并经
  `onError`/`map:error` 明示，2D 不受影响。
- `setViewMode("2d" | "3d")` / `getViewMode()`：2D/3D 切换。
  相机同步口径（`src/cesium-camera.ts`）：中心点、朝向
  （bearing↔heading）、俯仰（pitch↔pitch-90）、尺度以地面分辨率
  （zoom↔等效相机高）近似换算；两引擎投影不同，非像素级等价，
  Cesium 近水平视角回 2D 时 pitch 钳制 85°，明示不假装等价。
- `load3DTiles(url) -> {url, boundingSphereRadiusMeters}` /
  `remove3DTiles(url)`：加载/移除 3D Tiles（同源 tileset.json）。
- `setTerrain(enabled, exaggeration?) -> TerrainState`：
  enabled 只控制垂直夸张，返回状态明示当前地形口径。
- 真地形：构造选项 `cesium: { terrainUrl, terrainBounds,
  terrainCredit }`（同源 quantized-mesh 目录/layer.json）或运行时
  `setCesiumTerrain({...})` 真加载（CesiumTerrainProvider +
  scene.setTerrain）；真实高程仅在 terrainBounds 内，范围外椭球；
  未配置/加载失败降级椭球并在状态 note 明示，不假装有真实高程。
  `getTerrainState()` 返回 terrain/url/bounds/credit/note。
- `getCesiumView()`：底层视图（`viewer` 逃生舱、`flyToCenter`、
  `setSceneObjects`、`load3DTiles` 等）。

### Scene 双引擎共用

同一份 Scene JSON（core 协议）四类对象双引擎渲染，切换不丢：
marker（2D 标注针 / 3D 点+标签）、path（线）、area（面）、
model（2D 标注针示位置 / 3D 按 asset+heading+scale 渲染 glTF）。
三维点选 Scene 对象经 core 类型化事件 `feature:click` 发出
（与 2D 同名同义，中间件链一致）。

model 资产解析口径（`src/cesium-scene.ts`）：

1. 业务 `assetResolver(asset, object)` 优先（返回 null 明示跳过）；
2. asset 为绝对 URL 或 `/`、`./`、`../` 路径时原样使用；
3. asset 为 `gltf/<name>@<version>` 且给了 `modelBaseUrl` 时
   解析为 `<modelBaseUrl>/<name>.glb`；
4. asset 以 `.glb/.gltf` 结尾且给了 `modelBaseUrl` 时取 basename 拼接；
5. 无法解析的对象三维明示跳过（onError 报告），不指向不存在文件。

编辑器摆放口径：第 1 期编辑器 place-asset 落库要素 properties 为
`{name, assetId, assetType, assetRef, heading, scale}`。
`modelObjectFromProperties(id, lngLat, properties)` 转 Scene
ModelObject：asset 取 `properties.asset ?? assetRef ?? objectKey`；
只有 assetId 时 asset=`asset:<id>`，须业务 assetResolver 换真实
URL（预签名等），SDK 不猜 URL。heading（度，0=北顺时针）与
scale（倍率）直接透传三维渲染。glTF 模型约定：原点地面中心、
+Y 向上、单位米。

### 降级明示

- 无影像底图时为纯色椭球地表（`imageryUrlTemplate` 可传同源影像）；
- 未配置 terrainUrl 或加载失败时椭球地形明示降级；真地形范围外
  为椭球高程，垂直夸张作用于地形/3D Tiles/模型高度呈现；
- Cesium 加载失败保持 2D 并明示，不白屏不假报三维可用。
