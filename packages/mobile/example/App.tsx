/**
 * AtlasForge 移动示例（最小 App 源码，未真机运行——D3 门禁未闭环）。
 * 演示路径：离线包清单 -> prepareOfflineMap(pmtiles:// 本地源 style) ->
 * AtlasMapView + 千级探针标注 + 离线查询/点选事件日志。
 * 真机构建与离线包放置见同目录 README.md；PACK_ROOT_URI 须改成设备上
 * 离线包解压目录的 file:// URI（示例不内置 1.5MB 样例 PMTiles 本体）。
 */
import { useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  AtlasMobileController,
  generateProbeAnnotations,
  normalizeBasemapManifest,
  type OfflinePackManifest,
  type RenderSource,
} from "@atlasforge/mobile";
import { AtlasMapView } from "@atlasforge/mobile/react-native";
import sampleManifestJson from "./assets/manifest.sample.json";
import sampleStyleJson from "./assets/style.sample.json";

/** TODO(真机): 改为设备上离线包目录，如 file:///data/user/0/<pkg>/files/atlasforge/packs/lujiazui-sample */
const PACK_ROOT_URI = "file:///data/atlasforge/packs/lujiazui-sample";
const PROBE_COUNT = 5000;

export default function App() {
  const controller = useMemo(() => new AtlasMobileController(), []);
  const [log, setLog] = useState<string[]>(["等待地图加载…（离线包路径未配置时将明示失败）"]);
  const [sources, setSources] = useState<RenderSource[]>([]);

  const manifest: OfflinePackManifest = useMemo(() => {
    const base = normalizeBasemapManifest(sampleManifestJson);
    return {
      ...base,
      styleFile: "style.json",
      glyphs: "glyphs/{fontstack}/{range}.pbf",
      sprite: "sprites/sprite",
    };
  }, []);

  const prepared = useMemo(
    () => controller.prepareOfflineMap(
      manifest, PACK_ROOT_URI, sampleStyleJson),
    [controller, manifest],
  );

  useEffect(() => {
    const offs = [
      controller.bus.on("map:load", () =>
        setLog((l) => ["map:load 样式加载完成", ...l].slice(0, 6))),
      controller.bus.on("map:error", (p) =>
        setLog((l) => [`map:error ${p.kind} ${p.message}`, ...l].slice(0, 6))),
      controller.bus.on("feature:click", (p) =>
        setLog((l) => [
          `feature:click [${p.lngLat.map((n) => n.toFixed(5)).join(", ")}] 命中 ${p.features.length} 个`,
          ...l,
        ].slice(0, 6))),
    ];
    return () => offs.forEach((off) => off());
  }, [controller]);

  const loadProbe = async () => {
    const points = generateProbeAnnotations(
      PROBE_COUNT, manifest.basemap.bounds, 42);
    const source = controller.annotationSource(points, { cluster: true });
    const features = points.map((p) => ({
      type: "Feature" as const, id: p.id,
      geometry: { type: "Point", coordinates: p.lngLat },
      properties: { name: p.label },
    }));
    await controller.registerDataset(
      { layerId: "probe", features }, { visible: false });
    setSources([source]);
    const hit = controller.queryBBox(
      [121.49, 31.225, 121.52, 31.255], { limit: 5 });
    setLog((l) => [
      `探针标注 ${PROBE_COUNT} 个已上图（测试数据）；离线 bbox 查询命中 ${hit.total} 个`,
      ...l,
    ].slice(0, 6));
  };

  return (
    <View style={styles.container}>
      <AtlasMapView
        mapStyle={prepared.style}
        camera={prepared.camera}
        sources={sources}
        attribution={prepared.attribution}
        controller={controller}
      />
      <View style={styles.panel}>
        <Text style={styles.title}>
          AtlasForge 移动示例（离线包 {manifest.name}@{manifest.version}）
        </Text>
        {prepared.warnings.map((w) => (
          <Text key={w} style={styles.warning}>⚠ {w}</Text>
        ))}
        <Pressable style={styles.button} onPress={() => void loadProbe()}>
          <Text style={styles.buttonText}>载入 {PROBE_COUNT} 个探针标注并离线查询</Text>
        </Pressable>
        {log.map((line, i) => (
          <Text key={`${i}-${line}`} style={styles.log}>{line}</Text>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  panel: { padding: 12, gap: 6, backgroundColor: "#ffffff" },
  title: { fontSize: 15, fontWeight: "600", color: "#111827" },
  warning: { fontSize: 12, color: "#b45309" },
  button: {
    backgroundColor: "#2563eb", borderRadius: 6,
    paddingVertical: 10, alignItems: "center",
  },
  buttonText: { color: "#ffffff", fontSize: 14 },
  log: { fontSize: 12, color: "#374151" },
});
