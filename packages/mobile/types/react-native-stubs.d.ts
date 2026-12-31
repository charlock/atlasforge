/**
 * 离线类型桩：本仓库未安装 react/react-native/@maplibre/maplibre-react-native，
 * 组件层用最小结构类型做 tsc 校验（tsconfig.rn.json 的 paths 指向本文件）。
 * 真机/示例应用安装真实依赖后，以绑定自身类型为准——若 prop 名有出入，
 * 以 docs/MOBILE-D3.md 核查的 v11 文档与真机编译错误为准修正组件层，
 * 不得把本桩当作绑定 API 的证据。桩不进发布包（package.json files 不含 types/）。
 */
declare module "react" {
  export type ReactNode = unknown;
  export interface ReactElement {
    type: unknown;
    props: Record<string, unknown>;
    key: string | null;
  }
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement;
  export const Fragment: unique symbol;
  export function useState<T>(initial: T | (() => T)): [T, (v: T | ((prev: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: unknown[]): void;
  export function useMemo<T>(factory: () => T, deps: unknown[]): T;
  export function useRef<T>(initial: T): { current: T };
  export function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]): T;
  const React: { createElement: typeof createElement; Fragment: typeof Fragment };
  export default React;
}

declare namespace JSX {
  interface Element {
    type: unknown;
    props: Record<string, unknown>;
    key: string | null;
  }
  interface IntrinsicElements {
    [elemName: string]: Record<string, unknown>;
  }
  interface ElementChildrenAttribute {
    children: unknown;
  }
}

declare module "react/jsx-runtime" {
  export const Fragment: unique symbol;
  export function jsx(
    type: unknown,
    props: Record<string, unknown>,
    key?: string,
  ): JSX.Element;
  export function jsxs(
    type: unknown,
    props: Record<string, unknown>,
    key?: string,
  ): JSX.Element;
}

declare module "react-native" {
  import type { ReactNode } from "react";
  export type ViewStyle = Record<string, unknown>;
  export type TextStyle = Record<string, unknown>;
  export function View(props: {
    key?: string;
    style?: ViewStyle | ViewStyle[];
    children?: ReactNode;
    pointerEvents?: string;
  }): JSX.Element;
  export function Text(props: {
    key?: string;
    style?: TextStyle | TextStyle[];
    children?: ReactNode;
    numberOfLines?: number;
  }): JSX.Element;
  export function Pressable(props: {
    key?: string;
    style?: ViewStyle | ViewStyle[];
    onPress?: () => void;
    children?: ReactNode;
  }): JSX.Element;
  export const StyleSheet: {
    create<T extends Record<string, ViewStyle | TextStyle>>(styles: T): T;
  };
}

declare module "@maplibre/maplibre-react-native" {
  import type { ReactNode } from "react";
  export type LngLat = [number, number];
  export interface PressEvent {
    lngLat: LngLat;
    point?: [number, number];
  }
  export interface PressEventWithFeatures extends PressEvent {
    features: unknown[];
  }
  export type NativeSyntheticEvent<T> = {
    nativeEvent: T;
    stopPropagation?: () => void;
  };
  export function Map(props: {
    key?: string;
    style?: Record<string, unknown>;
    mapStyle: string | Record<string, unknown>;
    attribution?: boolean;
    logo?: boolean;
    compass?: boolean;
    scaleBar?: boolean;
    touchPitch?: boolean;
    touchRotate?: boolean;
    onPress?: (event: NativeSyntheticEvent<PressEvent | PressEventWithFeatures>) => void;
    onLongPress?: (event: NativeSyntheticEvent<PressEvent>) => void;
    onDidFinishLoadingStyle?: (event: NativeSyntheticEvent<null>) => void;
    onDidFinishLoadingMap?: (event: NativeSyntheticEvent<null>) => void;
    onDidFailLoadingMap?: (event: NativeSyntheticEvent<null>) => void;
    children?: ReactNode;
  }): JSX.Element;
  export function Camera(props: {
    key?: string;
    initialViewState?: {
      center: LngLat;
      zoom: number;
      pitch?: number;
      bearing?: number;
    };
    minZoom?: number;
    maxZoom?: number;
    maxBounds?: [number, number, number, number];
  }): JSX.Element;
  export function GeoJSONSource(props: {
    key?: string;
    id: string;
    data: string | Record<string, unknown>;
    cluster?: boolean;
    clusterRadius?: number;
    clusterMaxZoom?: number;
    onPress?: (event: NativeSyntheticEvent<PressEventWithFeatures>) => void;
    children?: ReactNode;
  }): JSX.Element;
  export function Layer(props: {
    key?: string;
    id: string;
    type: string;
    source?: string;
    filter?: unknown;
    minzoom?: number;
    maxzoom?: number;
    paint?: Record<string, unknown>;
    layout?: Record<string, unknown>;
  }): JSX.Element;
  export function Marker(props: {
    key?: string;
    id?: string;
    lngLat: LngLat;
    anchor?: string;
    selected?: boolean;
    onPress?: () => void;
    children?: ReactNode;
  }): JSX.Element;
}
