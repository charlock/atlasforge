/**
 * AtlasMapView：RN 组件层薄封装（与纯逻辑层分离）。
 * 只做 props -> @maplibre/maplibre-react-native v11 组件的映射与事件转发：
 * Map(mapStyle/onPress/onDidFinishLoadingStyle/onDidFailLoadingMap) +
 * Camera(initialViewState) + GeoJSONSource/Layer + 少量 Marker。
 * 千级标注必须走 sources 的 GeoJSON 图层，不要逐个 Marker（原生 View 成本）。
 *
 * 未真机验证（D3 门禁未闭环）：prop 名按 v11 官方文档核查（见
 * docs/MOBILE-D3.md），真机构建时以绑定自身类型与运行结果为准复核。
 */
import { Camera, GeoJSONSource, Layer, Map, Marker } from "@maplibre/maplibre-react-native";
import { StyleSheet, Text, View } from "react-native";
import type {
  AtlasMobileController, MobileCamera, RenderSource, StyleDocument,
} from "@atlasforge/mobile";

export interface AtlasMarker {
  id: string;
  lngLat: [number, number];
  label?: string;
}

export interface AtlasMapViewProps {
  /** 离线 style 对象（controller.prepareOfflineMap 产物）或 style URL。 */
  mapStyle: StyleDocument | string;
  camera?: MobileCamera;
  /** GeoJSON 渲染源（标注/图层/Scene/轨迹），按数组顺序叠加。 */
  sources?: RenderSource[];
  /** 少量交互标记（View Marker）；千级标注请用 sources。 */
  markers?: AtlasMarker[];
  /** 界面实际显示的署名（ODbL 必显）；缺省显示 OSM 署名。 */
  attribution?: string;
  /** 控制器：提供时点选/加载事件自动转发进 core 事件总线。 */
  controller?: AtlasMobileController;
  onMapLoad?: () => void;
  onMapError?: (message: string) => void;
  /** 原生点选事件透传（controller 之外业务自理时用）。 */
  onPress?: (event: unknown) => void;
  /** 默认 2D：禁止 pitch 手势（缺省 true）；显式 false 才允许俯仰。 */
  lockPitch?: boolean;
  minZoom?: number;
  maxZoom?: number;
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  map: { flex: 1 },
  attributionBar: {
    position: "absolute", right: 6, bottom: 6,
    backgroundColor: "rgba(255,255,255,0.85)",
    paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4,
  },
  attributionText: { fontSize: 10, color: "#374151" },
  markerPin: {
    width: 14, height: 14, borderRadius: 7,
    backgroundColor: "#dc2626", borderWidth: 2, borderColor: "#ffffff",
  },
});

export function AtlasMapView(props: AtlasMapViewProps) {
  const {
    mapStyle, camera, sources = [], markers = [],
    attribution = "© OpenStreetMap contributors",
    controller, onMapLoad, onMapError, onPress,
    lockPitch = true, minZoom, maxZoom,
  } = props;

  return (
    <View style={styles.container}>
      <Map
        style={styles.map}
        mapStyle={mapStyle as string | Record<string, unknown>}
        attribution={true}
        touchPitch={!lockPitch}
        onPress={(event) => {
          onPress?.(event);
          if (controller) {
            void controller.handlePress(event);
          }
        }}
        onDidFinishLoadingStyle={() => {
          onMapLoad?.();
          if (controller) void controller.notifyMapLoaded(false);
        }}
        onDidFailLoadingMap={() => {
          const message =
            "地图样式加载失败（离线包 style/底图源可能损坏或路径错误），已明示不假报正常";
          onMapError?.(message);
          if (controller) void controller.notifyMapError(message, false);
        }}
      >
        {camera ? (
          <Camera
            initialViewState={{
              center: [camera.center[0], camera.center[1]],
              zoom: camera.zoom,
              pitch: camera.pitch ?? 0,
              bearing: camera.bearing ?? 0,
            }}
            minZoom={minZoom}
            maxZoom={maxZoom}
          />
        ) : null}
        {sources.map((source) => (
          <GeoJSONSource
            key={source.id}
            id={source.id}
            data={source.data as unknown as Record<string, unknown>}
            cluster={source.cluster}
            clusterRadius={source.clusterRadius}
            clusterMaxZoom={source.clusterMaxZoom}
          >
            {source.layers.map((layer) => (
              <Layer
                key={layer.id}
                id={layer.id}
                type={layer.type}
                filter={layer.filter}
                minzoom={layer.minzoom}
                maxzoom={layer.maxzoom}
                paint={layer.paint}
                layout={layer.layout}
              />
            ))}
          </GeoJSONSource>
        ))}
        {markers.map((marker) => (
          <Marker key={marker.id} id={marker.id} lngLat={marker.lngLat} anchor="center">
            <View style={styles.markerPin} />
          </Marker>
        ))}
      </Map>
      <View style={styles.attributionBar} pointerEvents="none">
        <Text style={styles.attributionText} numberOfLines={1}>
          {attribution}
        </Text>
      </View>
    </View>
  );
}

export default AtlasMapView;
