# Martin 热加载 / MBTiles 供给 + Cesium 真地形

子任务 B（2027-01-01）：新发布 PMTiles/MBTiles 包无需重启容器即可供给；
MBTiles 瓦片端点可用；黄山 DEM 生成 quantized-mesh 真地形同源供给，
Cesium 真加载。真实优先：降级明示、零境外请求、授权署名保留。

## 1. Martin 热加载机制

### 为什么不用原生 watch

钉版镜像 `ghcr.io/maplibre/martin:v0.15.0` 没有目录热加载：MBTiles 目录
watch 在 Martin 1.8.0（2026-04-28）才加入，PMTiles 目录 watch 在
1.11.0（2026-06-16）才加入。线上文档描述的是新版，不能据此以为
v0.15 已支持。为避免大版本升级（配置/缓存/镜像/健康检查）的整合
风险，本期不升 Martin，采用等价机制。

### 等价机制：容器内监督进程原地 reload

- `deploy/martin.yaml`：Martin 配置，三个目录源
  （`pmtiles.paths: [/data/pmtiles]`、
  `mbtiles.paths: [/data/mbtiles, /data/textures]`）。
  source id = 文件名 stem，瓦片经 nginx 为
  `/martin/<id>/{z}/{x}/{y}`。三目录 id 必须唯一。
  配置形状与新版 Martin 目录 `paths` 一致，未来升级 Martin 后可
  直接获得原生 watch，监督脚本即可退役。
- `deploy/martin-entrypoint.sh`：POSIX sh 监督进程（容器 entrypoint）。
  每 `MARTIN_WATCH_INTERVAL_SECONDS`（默认 2s）对三目录顶层
  `*.pmtiles`/`*.mbtiles` 做 `name|size|mtime` 指纹；指纹变化并
  稳定一个轮询间隔后，SIGTERM Martin 子进程（最多等 10s，超时
  SIGKILL）并在同一容器内重新启动。容器不重启，StartedAt 不变。
- 发布方必须先写临时名再原子 rename（`*.tmp` 不匹配监听模式，
  不会触发 reload，Martin 也不会读到半成品）。现有发布路径已
  全部原子化（见 §2）。
- Martin 自行退出（坏包等）时监督进程记录状态、等待一个间隔后
  重启；坏包修复/删除后指纹变化再次 reload。每次启动/reload
  打印包清单与原因，不静默冒充成功。
- 旧包不删除：新版本以新文件名发布（如 `city-2027.02.01.pmtiles`），
  旧包仍在目录中被供给。回滚 = 把 style/registry 指回旧包 id，
  或删除坏包触发再次 reload。

本地验证（无 Docker）：用假 Martin 进程实测监督脚本——临时名写入
不触发、rename 后只 reload 一次、新旧包同时可见、SIGTERM 正常
退出。真实 Martin 容器热加载须协调者在 VPS 实测（§5）。

## 2. 发布 → 瓦片可取全路径

### 底图包（PMTiles / MBTiles）

```bash
# PMTiles（Planetiler 切包产物）
python3 pipeline/offline_map.py package --pmtiles city.pmtiles \
  --name city --version 2027.02.01 --out-dir out/
# MBTiles（须署名+授权：metadata.attribution 或 --attribution，且 --license 必填）
python3 pipeline/offline_map.py package --mbtiles city.mbtiles \
  --name city --version 2027.02.01 --out-dir out/ \
  --license "<licence record>" --source "<source description>"
# 发布：按格式落 deploy/data/pmtiles|mbtiles，临时名+原子 rename，
# 登记 basemap-packages.json，旧包保留
python3 pipeline/offline_map.py publish \
  --package-dir out/city-2027.02.01 --deploy-dir deploy/data
python3 pipeline/offline_map.py verify deploy/data/mbtiles/city-2027.02.01.mbtiles
```

发布后约 4–6 秒（指纹稳定 + Martin 重启）新包出现在
`/martin/catalog`，瓦片 `/martin/city-2027.02.01/{z}/{x}/{y}` 可取，
无需重启容器。API `GET /api/v1/basemap/packages` 目录回退同时扫
pmtiles/mbtiles 两目录（`source: tile-directory`）。

### 纹理包（MBTiles / png-dir）

`pipeline/texture_tool.py publish` 对 mbtiles 包原子 rename 到
`deploy/data/textures/`（Martin mbtiles 路径之一），manifest 与
`textures.json` 注册表同样原子写。API 纹理清单为 mbtiles 包返回
真实 `tileUrlTemplate: <MARTIN_PUBLIC_URL>/<file-stem>/{z}/{x}/{y}`
与 tileNote；png-dir 包仍走 nginx 同源 `/textures/`。

### 真实 MBTiles 样例包

`deploy/data/textures/huangshan-dem-mbtiles.mbtiles`（约 1MB，入仓
小样例）：黄山 DEM terrarium PNG 瓦片逐字节打包为 MBTiles 1.3，
7 瓦片 z10–13，bounds
`[118.125, 30.06909396443886, 118.212890625, 30.145139954429094]`，
署名 `Terrain: AWS Terrain Tiles / SRTM`。可复现生成：

```bash
python3 pipeline/make_sample_mbtiles.py \
  --register deploy/data/textures/textures.json
# 验证瓦片：GET /martin/huangshan-dem-mbtiles/13/6784/3376 -> PNG
```

## 3. Cesium 真地形（黄山 quantized-mesh）

### 生成（脚本入仓、数据不入 git）

```bash
python3 pipeline/make_terrain.py --force
# -> deploy/data/terrain/huangshan/{layer.json,manifest.json,{z}/{x}/{y}.terrain}
python3 pipeline/make_terrain.py --verify-only
```

- 输入：仓内黄山 DEM terrarium png-dir 包
  （`deploy/data/textures/huangshan-dem` + manifest）。最高 zoom
  （z13）瓦片反解高程、双线性采样到规则网格。授权/署名从源
  manifest 复制，缺失拒绝生成（D2）。
- 输出：quantized-mesh-1.0，EPSG:4326 地理网格（level 0 为 2×1，
  两根瓦片都生成，西半球平坦椭球），TMS y，level 0–14，
  每瓦片 65×65 顶点。黄山包实测 156 瓦片、约 11.7MB 原始
  （gzip 后约 0.9MB；nginx 对 `application/vnd.quantized-mesh`
  开 gzip，文件存未压缩 `.terrain`）。
- `.terrain` 已 gitignore；`layer.json`/`manifest.json` 入仓。
  部署须同步生成数据（§4），或在 VPS 上跑生成脚本。
- 顶点法线：每瓦片带 octvertexnormals 扩展（id 1，ECEF 法线由
  高程网格梯度算），`layer.json` 以 `extensions` 声明；SDK 开
  `globe.enableLighting` + `requestVertexNormals: true` 做地形
  明暗——无此扩展时 Cesium 不做光照、纯色地表上起伏不可见
  （2027-01-01 实测缺陷）。**`layer.json` 与全部 `.terrain`
  须同批同步**：只更新 layer.json 而瓦片是旧包（无扩展字节）
  会在 Cesium 侧错位解析；旧 layer.json + 新瓦片则只是不读法线。
- 分辨率口径：terrarium z13 瓦片采样约 16.5m，level 14 网格
  间距约 16.5m，但底层 SRTM 约 30m，有效分辨率约 30m，网格
  不产生超出源数据的细节。观测高程约 285.0–1817.36m（SRTM
  采样未必命中莲花峰真高，不宣称峰值）。
- 范围外口径：DEM bbox 内为真实高程；bbox 外 0.018°（约 1.9km，
  2027-01-01 UX 批由 0.006° 加宽、边缘高程按距离模糊，裙边坡度
  更缓、放射状条纹减弱）羽化过渡带为边缘高程 smoothstep 缩放的
  视觉过渡，非实测地形；再外高程为 0（椭球）。manifest 与 demo
  文案均明示。hillshade 叠加 alpha 同批 0.65→0.45，弱化范围
  边缘颜色接缝。

### 供给与加载

- nginx `location ^~ /terrain/` 同源供给
  `deploy/data/terrain/`（VPS 为 `data/terrain/`），版本化目录
  不可变、缓存 1 天；新地形发布新目录、旧目录保留回滚。缺失
  瓦片诚实 404，不造 fallback 地形。
- SDK：`CesiumPluginOptions.terrainUrl/terrainBounds/terrainCredit`，
  或运行时 `AtlasMap.setCesiumTerrain({...})` /
  `AtlasCesiumView.setTerrainUrl(url, {...})`。真加载路径为
  `CesiumTerrainProvider.fromUrl` +
  `scene.setTerrain(new Cesium.Terrain(providerPromise))`。
  加载失败回退椭球、状态 note 与 onError 明示原因，不抛错、
  不假装真地形。`getTerrainState()` 返回
  `terrain: "quantized-mesh" | "ellipsoid"`、url、bounds、credit、note。
- demo：Cesium 配置传同源 `/terrain/huangshan/` + DEM bounds +
  SRTM credit，并叠同源 hillshade 影像（DEM bbox 内、z10–13、
  alpha 0.65，范围外透明不请求）与固定西北光（方位 315°/高度
  45°，与 hillshade 一致，避免 SunLight 夜间全黑）；「真地形飞
  黄山」按钮切 3D、确认地形状态、飞 `[118.169, 30.107]`
  （range 10000m、俯仰 -25°，见地平线与山体剪影）见真实起伏
  明暗；陆家嘴在 DEM 范围外，日志明示椭球高程。

## 4. 部署需同步的数据文件与命令

代码 rsync 之外，VPS 数据目录需：

```bash
# 1) 新数据目录
mkdir -p /data/atlasforge/data/mbtiles /data/atlasforge/data/terrain

# 2) MBTiles 样例包 + 注册表（textures.json 同步前先与 VPS 现有
#    注册表 diff，避免覆盖 VPS 独有包；无独有包才可整文件同步）
rsync -av deploy/data/textures/huangshan-dem-mbtiles.mbtiles \
  deploy/data/textures/huangshan-dem-mbtiles.manifest.json \
  deploy/data/textures/textures.json \
  vps318:/data/atlasforge/data/textures/

# 3) 地形数据：本地生成后同步（或在 VPS app 目录跑生成脚本后
#    把 deploy/data/terrain/huangshan 同步到 data/terrain/）
python3 pipeline/make_terrain.py --force
rsync -av --delete --chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r \
  deploy/data/terrain/huangshan/ \
  vps318:/data/atlasforge/data/terrain/huangshan/
# 同步后权限兜底（构建机 0660/2770 直同步致 nginx 403，见
# docs/DEPLOY-VPS.md「rsync 后权限固化」）：
#   ssh vps318 'chmod -R a+rX /data/atlasforge/data/terrain \
#     /data/atlasforge/data/basemap /data/atlasforge/data/textures \
#     /data/atlasforge/app/apps/*/dist'

# 4) 重创受影响容器（新 entrypoint/挂载/nginx 配置/API 环境）
cd /data/atlasforge/app
docker compose -f deploy/docker-compose.yml \
  -f deploy/docker-compose.vps.yml --profile demo up -d martin demo api
```

注意：`deploy/martin.yaml`、`deploy/martin-entrypoint.sh` 随代码
同步到 `app/deploy/`；VPS override 已含全部挂载。rsync 权限口径
见 docs/DEPLOY-VPS.md（`--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r`）。

## 5. VPS 实测步骤（协调者）

本机无 Docker，以下未在本机验证，部署后逐项实测：

1. 容器健康与日志：`docker compose ... ps` 五容器 healthy；
   `docker compose ... logs martin` 见监督进程启动包清单，
   含既有 PMTiles 与 `huangshan-dem-mbtiles`。
2. 目录与瓦片：`curl https://maps.satank.cn/martin/catalog`
   含新旧包；`curl -o /tmp/t.png
   https://maps.satank.cn/martin/huangshan-dem-mbtiles/13/6784/3376`
   为 PNG（约 185KB）；既有 PMTiles 包任取一瓦片 200。
3. 热加载（不重启容器）：记录 martin 容器 ID 与 StartedAt；
   把一个新包以临时名拷入 `data/mbtiles/`（或 pmtiles/）后
   原子 rename 为 `*.mbtiles`；等约 4–6 秒后 catalog 出现新
   source、新瓦片可取、旧包瓦片仍可取；容器 ID/StartedAt 不变。
4. 坏包与恢复：放入损坏的 `*.mbtiles`，日志明示 Martin 退出/
   重启且健康状态如实反映；删除坏包后再次 reload 恢复，
   catalog 回到正常清单。
5. API：带 access_key 查 `/api/v1/textures`，
   `huangshan-dem-mbtiles` 的 `tileUrlTemplate` 指向
   `https://maps.satank.cn/martin/huangshan-dem-mbtiles/{z}/{x}/{y}`；
   `/api/v1/basemap/packages` 正常。
6. 地形供给：`curl https://maps.satank.cn/terrain/huangshan/layer.json`
   200 且 attribution 为 SRTM 署名；任取一 `.terrain`
   （如 `14/27139/10934.terrain`）200、Content-Type
   `application/vnd.quantized-mesh`、gzip 生效。
7. 真实浏览器：打开 demo，点「真地形飞黄山」，console 无错误、
   网络请求全同源、`layer.json`/`.terrain` 200、见黄山真实
   起伏截图；日志明示真地形范围与范围外椭球；再飞陆家嘴
   确认范围外降级文案。移动端观感一并看。

## 6. 限制与后续

- Martin 监督 reload 期间（约 1 秒量级）瓦片请求可能短暂失败，
  客户端重试即可；这是 v0.15 无原生 watch 的等价代价，明示。
- 三个监听目录 source id 必须唯一，重名包后启动者覆盖/报错以
  Martin 日志为准，发布前查 catalog。
- 地形只有黄山 DEM 范围；扩围需新 DEM 数据与授权登记后重跑
  生成脚本发布新版本目录。三维底图已补（2027-01-02，主人截图实测三维地面纯色后修复）：
`pipeline/render_basemap_raster.py` 构建期从自有离线矢量包
（PMTiles）+ 同一份 style.json 用 MapLibre 无头渲染 512px PNG
XYZ 瓦片（z10–15，含中文标签），同源供给 `/basemap-raster/`，
SDK 默认作 Cesium baseLayer（`basemap: false` 可关、对象可覆盖
模板/范围），黄山 hillshade 为其上叠加层。覆盖仅离线包 bounds
（陆家嘴），范围外纯色地面明示；瓦片不进 git（manifest 入仓），
部署同步到 VPS `data/basemap-raster/` 并 chmod a+rX。换区域包后
重跑渲染脚本并同步新瓦片 + manifest，SDK 默认 bounds 须随包更新
（或经 basemap 选项覆盖）。
- 未来升级 Martin ≥1.11 后可改原生目录 watch 并退役监督脚本，
  `deploy/martin.yaml` 目录配置可直接沿用。
