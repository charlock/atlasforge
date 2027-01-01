# AtlasForge VPS 部署（vps318）

容器部署，程序与数据目录 bind mount，复用 VPS 已有镜像，缺失基础镜像在 VPS 拉取钉版。

## 目录布局

```
/data/atlasforge/
  app/            程序目录（本仓库；deploy/ 为编排与网关配置）
  data/           数据目录（bind mount 进容器）
    postgis/      PostGIS 数据
    rustfs/       RustFS 对象数据
    pmtiles/      底图 PMTiles 包（Martin 只读供给，监督进程热加载）
    mbtiles/      底图 MBTiles 包（Martin 只读供给，监督进程热加载）
    terrain/      Cesium quantized-mesh 地形（nginx /terrain/ 同源供给）
    basemap/      style.json / sprites / glyphs / manifest.json
    textures/     纹理 png-dir 包 + textures.json（nginx /textures/ 同源供给）
    basemap-packages.json  离线包登记清单
    assets/       预留（资产落地/导出）
  certs/          预留（TLS 在 edge-nginx 终止，证书不放这里，见下）
```

密钥只在 VPS 本地 `app/deploy/.env`（权限 600）生成，不进仓。

## 镜像

| 服务 | 镜像 | 来源 |
|---|---|---|
| 网关/demo | nginx:1.30-alpine | 复用 VPS 已有 |
| 对象存储 | rustfs/rustfs:1.0.6 | 复用 VPS 已有 |
| PostGIS | imresamu/postgis:16-3.4 | VPS 新拉（官方镜像 amd64-only，此为多架构构建） |
| 瓦片 | ghcr.io/maplibre/martin:v0.15.0 | VPS 新拉（arm64，钉版） |
| API 构建 | node:24-alpine（v24.24.0） | VPS 新拉 |

## 起服

```bash
cd /data/atlasforge/app
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.vps.yml \
  --profile demo up -d
curl http://127.0.0.1:18087/health
```

入口仅 `127.0.0.1:18087`（项目 nginx 网关：demo 静态 + `/api` + `/martin` + `/basemap` + 桶名路径预签名代理）。PostGIS/RustFS/Martin/API 不发布宿主机端口。

## 公网入口（maps.satank.cn，已启用 2026-12-31）

Cloudflare DNS 已解析到 VPS，edge-nginx 终止 TLS（CF Origin CA 证书，
SAN maps.satank.cn，2041 到期）：证书原件在 `/data/atlasforge/certs/`
（key 600），edge 使用副本 `/data/edge/nginx/certs/maps.pem|maps.key`。
edge 模板 `maps.satank.cn` server 块经 `atlasforge-edge` 网络反代到
项目网关 `atlasforge-gateway:80`；edge compose 已登记该网络
（热加入 + 登记，下次 edge 重建自动生效）。CF SSL 模式未改动，
公网实测 https 200 与证书匹配。

`deploy/.env` 公开端点：`S3_PUBLIC_ENDPOINT=https://maps.satank.cn`
（桶名路径直代理，勿加路径后缀）、
`MARTIN_PUBLIC_URL=https://maps.satank.cn/martin`、
`CORS_ORIGINS=https://maps.satank.cn`。

## 代码更新

当前以本地打包同步到 `app/`（rsync，排除 node_modules 与 .env；
须带 `--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r`，构建机文件 0660 直同步会让
容器内 node/nginx 用户读不了而 403/重启循环，2027-01-01 实测）。
数据文件另同步到 `data/`（pmtiles/mbtiles/terrain/
basemap-packages.json/basemap/style.json/textures/），新包以临时名
同步后原子 rename，Martin 监督进程原地 reload、无需重启容器
（机制与验证步骤见 docs/MARTIN-TERRAIN.md）。API 镜像构建上下文为仓根
（`docker compose build api`，含 python3 + pipeline 离线工具 CLI）。
后续可在 VPS 生成只读 Deploy Key 加到私仓后改为 `git pull` 更新；
数据目录 `data/` 与 `.env` 不受代码更新影响。

### rsync 后权限固化（必做，防 nginx 403）

根因：构建机 umask/ACL 使产物落盘为文件 `0660`、目录 `2770`
（setgid + 组内可写、other 无任何权限），`rsync -a` 原样保留权限；
容器内 nginx worker / node 不是文件属组用户，读不到静态文件 →
demo/editor/底图/纹理/地形整片 403（2027-01-01 实测，运维手动
`chmod` 后恢复）。`--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r` 是同步时
预防，但只要有一次漏带、或改走 `scp`/打包解压/手动拷贝，权限就
会再坏，故每次同步后无条件执行兜底固化（幂等，可重复跑）：

```bash
cd /data/atlasforge
# 前端构建产物（demo/editor/landing 的 dist，nginx 静态供给）
chmod -R a+rX app/apps/*/dist
# 数据目录中 nginx/Martin 只读供给的部分
chmod -R a+rX data/basemap data/textures data/terrain
# 同步后抽查（任一 403 即权限未固化成功，先查权限再查配置）
curl -sI http://127.0.0.1:18087/ | head -1
curl -sI http://127.0.0.1:18087/editor/ | head -1
curl -sI http://127.0.0.1:18087/terrain/huangshan/layer.json | head -1
```

注意：`a+rX` 只给 other 加读（目录加进入），不放开写；**不要**
对 `app/deploy/.env`（600 密钥）、`data/postgis/`、`data/rustfs/`
执行——那三处不是静态供给，权限放开即密钥/数据泄露。地形包
更新时 `layer.json` 与全部 `.terrain` 瓦片须同批同步（法线扩展
声明与瓦片字节须一致，见 pipeline/make_terrain.py），同步后同样
跑上面 `data/terrain` 的 chmod。
