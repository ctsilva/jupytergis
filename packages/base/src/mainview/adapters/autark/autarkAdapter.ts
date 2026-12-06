import type {
  IHillshadeLayer,
  IIdentifiedFeature,
  IImageSource,
  IJGISLayer,
  IJGISOptions,
  IJGISSource,
  IJGISUIState,
  IJupyterGISModel,
  IMarkerSource,
  IStorySegmentLayer,
  ITerrainLayer,
  IVectorTileSource,
  JgisCoordinates,
} from '@jupytergis/schema';
import { AutkMap } from '@urban-toolkit/autk-map';
import type {
  MapBounds,
  SetViewParams,
  TerrainTileSource,
} from '@urban-toolkit/autk-map';
import type { Geometry } from 'geojson';
import { extend, createEmpty } from 'ol/extent';
import GeoJSON from 'ol/format/GeoJSON';
import { get as getProjection } from 'ol/proj';
import proj4 from 'proj4';

import { NOOP_DRAW_TOOL } from '@/src/features/draw-tool/drawToolAdapter';
import { getProj4Definition } from '@/src/features/metadata/utils/crs';
import { maybeProxied } from '@/src/shared/proxy';
import { loadFile, throttle } from '@/src/tools';

import type { ClientPointer } from '../../CollaboratorPointers';
import {
  type IMapAdapter,
  type IMapAdapterOptions,
  type IMapLayerComparison,
  VIEWPORT_SYNC_INTERVAL,
} from '../../mapAdapter';
import { getUnsupportedReason } from '../../mapAdapterFeatures';
import {
  autarkFeatures,
  autarkProjectionCodes,
  hasAutarkImage,
  isAutarkVectorSource,
} from './capabilities';
import { AutarkDrawTool, AutarkGeometryEditor } from './drawTool';
import {
  loadMarkerImage,
  markerCollection,
  markerColor,
  type AutarkPointMarker,
} from './markerSource';
import { polygonCollection } from './polygonSource';
import { autarkDatasetSource, autarkRasterColorStyle } from './rasterDataset';
import {
  autarkHillshadeSource,
  autarkTerrainSource,
  autarkTileSource,
  type AutarkRasterSource,
} from './rasterSource';
import { stacBounds, stacRasterSource } from './stacSource';
import {
  type Collection,
  type GeometryFamily,
  constantVectorStyle,
  geometryStyle,
  resolveVectorFeatureStyle,
  resolveVectorLabels,
  resolveVectorThematic,
  vectorCollection,
  vectorSkippedFeatures,
} from './vectorLayer';
import {
  autarkVectorTilePlans,
  autarkVectorTileSource,
  type AutarkVectorTileOptions,
} from './vectorTileSource';

interface RenderedGroup {
  id: string;
  family: GeometryFamily;
  sourceIndices: number[];
  size?: number;
  updateZoomStyle?: (zoom: number) => void;
}

interface LoadedTerrain {
  type: 'TerrainLayer';
  sourceId: string;
  source: TerrainTileSource;
  verticalScale: number;
  visible: boolean;
}

type TileFeatureId = string | number;
interface TileFeatureHit {
  id?: TileFeatureId;
  selectionId?: TileFeatureId;
  sourceLayer?: string;
  properties: Readonly<Record<string, string | number | boolean>>;
  tile: { z: number; x: number; y: number };
}

type LoadedLayer =
  | {
      type: 'RasterLayer';
      sourceId?: string;
      documentType: IJGISLayer['type'];
      styleKey?: string;
    }
  | LoadedTerrain
  | {
      type: 'VectorTileLayer';
      sourceId: string;
      groups: Array<{ id: string; opacityFactor: number }>;
      styleKey: string;
    }
  | {
      type: 'VectorLayer';
      sourceId: string;
      documentType: IJGISLayer['type'];
      features: Collection['features'];
      groups: RenderedGroup[];
      styleKey: string;
    };

interface GeographicView {
  center: { longitude: number; latitude: number };
  zoom: number;
  pitch: number;
  bearing: number;
}

interface TileCoverage {
  layerId: string;
  total: number;
  ready: number;
  fallback: number;
  idle: boolean;
}

const WORLD_METERS_PER_TILE_PIXEL = 156543.03392804097;
const geoJSON = new GeoJSON({ featureProjection: 'EPSG:3857' });
const vectorStyleKey = (layer: IJGISLayer) =>
  JSON.stringify([
    layer.parameters?.symbologyState,
    layer.filters,
    layer.parameters?.filled,
    layer.parameters?.stroked,
  ]);
const rasterStyleKey = (layer: IJGISLayer) =>
  JSON.stringify([
    layer.parameters?.symbologyState,
    layer.parameters?.shadowColor,
    layer.parameters?.gamma,
    layer.parameters?.color,
    layer.type === 'StacLayer' ? layer.parameters?.data : undefined,
  ]);

type ThematicColorMap = NonNullable<
  ReturnType<typeof resolveVectorThematic>
>['colorMap'];
type Coordinate = readonly [number, number];
type ImageCorners = readonly [Coordinate, Coordinate, Coordinate, Coordinate];

// The prototype also builds against the published release candidate.
type EmbeddedMap = AutkMap & {
  readonly isInitialized?: boolean;
  getView?(): GeographicView | null;
  getBounds?(): MapBounds | null;
  getResolution?(): number | null;
  setNavigationEnabled?(enabled: boolean): void;
  setLayerClips?(
    clips: ReadonlyMap<string, readonly [number, number, number, number]>,
  ): void;
  updateCollection?(
    id: string,
    collection: Collection,
    options?: { property?: string | null },
  ): void;
  updateColorMap(
    id: string,
    params: { colorMap: ThematicColorMap | { explicitStops: null } },
  ): void;
  updateRenderInfo(
    id: string,
    params:
      | {
          featureStyle: ReturnType<typeof resolveVectorFeatureStyle>;
        }
      | { pointMarker: AutarkPointMarker | undefined },
  ): void;
  queryFeatures?(
    x: number,
    y: number,
    options: { layer: string; tolerance: number },
  ): Promise<number[]>;
  setFeatureSelection?(layer: string, features: number[]): void;
  setGeometryHighlight?(
    geometry: Geometry | null,
    options?: { sourceCrs?: string },
  ): void;
  loadVectorTiles?(params: AutarkVectorTileOptions & { id: string }): void;
  queryVectorTileFeatures?(
    x: number,
    y: number,
    options: { layer: string; tolerance: number },
  ): Promise<TileFeatureHit[]>;
  setVectorTileSelection?(
    layer: string,
    features: readonly TileFeatureId[],
  ): void;
  setFeatureSkipped?(layer: string, features: readonly number[]): void;
  setLayerLabels?(
    layer: string,
    params:
      | (NonNullable<ReturnType<typeof resolveVectorLabels>> & {
          sourceCrs: string;
        })
      | null,
  ): Promise<void>;
  loadTiles(
    id: string,
    params: {
      source: AutarkRasterSource;
      opacity: number;
      colorStyle?: ReturnType<typeof autarkRasterColorStyle>;
    },
  ): void;
  loadImage?(
    id: string,
    params: { url: string; coordinates: ImageCorners; opacity: number },
  ): Promise<void>;
  sampleRasterTile?(
    layer: string,
    x: number,
    y: number,
  ): {
    tile: { z: number; x: number; y: number };
    pixel: readonly [number, number];
    values: readonly (number | null)[];
  } | null;
  identifyRasterTile?(
    id: string,
    x: number,
    y: number,
    signal?: AbortSignal,
  ): Promise<readonly (number | null)[] | null>;
  flyTo?(
    view: SetViewParams,
    options?: { duration: number; easing?: (progress: number) => number },
  ): Promise<void>;
};

/** WebGPU renderer for JupyterGIS documents. */
export class AutarkAdapter implements IMapAdapter {
  readonly rebuildOnProjectionChange = true;
  private comparison: IMapLayerComparison | null = null;
  constructor(private readonly model: IJupyterGISModel) {}

  get supportedFeatures() {
    return this.activeTerrain && autarkFeatures.layerComparison
      ? { ...autarkFeatures, layerComparison: false }
      : autarkFeatures;
  }
  get drawTool() {
    return this.drawing ?? NOOP_DRAW_TOOL;
  }
  private drawing?: AutarkDrawTool;
  private projection = 'EPSG:3857';
  private map?: EmbeddedMap;
  private target?: HTMLElement;
  private key?: string;
  private callbacks?: IMapAdapterOptions['callbacks'];
  private canvasEvents?: AbortController;
  private controlsTarget?: HTMLElement;
  private zoomButtons?: HTMLDivElement;
  private zoomButtonsEnabled = false;
  private presenting = false;
  private readonly groupPrefix = `autark-${crypto.randomUUID()}`;
  private readonly locationLayer = `${this.groupPrefix}-location`;
  private locationWatch?: number;
  private hasLocationLayer = false;
  private readonly markerImages = new Map<string, Promise<ImageBitmap>>();
  private readonly sourceViews = new Map<string, IJGISSource>();
  private navigationEnabled = true;
  private zoomFromControl = false;
  private viewFrame?: number;
  private identifyRequest = 0;
  private identifyController?: AbortController;
  private resolution?: number;
  private identifiedLayer?: string;
  private identifiedIndices = new Map<string, number>();
  private identifiedTiles = new Map<
    string,
    Array<{ layer: string; id: TileFeatureId }>
  >();
  private zoom = 1;
  private order: string[] = [];
  private pending = new Map<
    string,
    { sourceId: string | undefined; controller: AbortController }
  >();
  private settled = new Set<string>();
  private loaded = new Map<string, LoadedLayer>();
  private activeTerrain?: LoadedTerrain;
  private sourceStatus = new Map<string, boolean>();
  private tileErrors = new Map<string, string>();
  private vectorSources = new Map<
    string,
    Promise<ReturnType<typeof vectorCollection>>
  >();

  async initialize(
    target: HTMLElement,
    options: IMapAdapterOptions,
  ): Promise<void> {
    const projection = options.projection ?? 'EPSG:3857';
    if (!autarkProjectionCodes.includes(projection)) {
      throw new Error(`Autark cannot render documents in ${projection}.`);
    }
    getProj4Definition(projection);
    this.projection = projection;
    this.target = target;
    this.callbacks = options.callbacks;
    this.controlsTarget = options.controlsTarget ?? target;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width: 100%; height: 100%; display: block';
    target.appendChild(canvas);
    const map = new AutkMap(canvas, {
      crs: projection,
      showUi: false,
    }) as EmbeddedMap;
    this.map = map;
    try {
      await map.init();
      if (this.map !== map) return;
      // The published 5.0 release candidate resolves init() on unavailable WebGPU.
      const ready =
        map.isInitialized ??
        Boolean(map.renderer.context && map.renderer.device);
      if (!ready) throw new Error('WebGPU initialization failed.');
      if (AutarkGeometryEditor) {
        this.drawing = new AutarkDrawTool(
          new AutarkGeometryEditor(map, target),
          map,
          this.model,
          this.callbacks,
        );
      }
      const [x, y] = options.lonLat ?? options.center ?? [0, 0];
      this.setView(
        { x, y },
        options.zoom ?? 1,
        options.rotation,
        options.pitch,
      );
      map.draw({ onDemand: true });
      this.bindViewEvents(map, options.mainViewId);
      this.setZoomButtonsEnabled(options.zoomButtonsEnabled);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  destroy(): void {
    this.drawing?.destroy();
    this.drawing = undefined;
    this.identifyController?.abort();
    this.stopLocationIndicator();
    this.unregisterMap();
    this.canvasEvents?.abort();
    if (this.viewFrame !== undefined) cancelAnimationFrame(this.viewFrame);
    this.viewFrame = undefined;
    for (const { controller } of this.pending.values()) controller.abort();
    this.pending.clear();
    this.settled.clear();
    this.loaded.clear();
    this.activeTerrain = undefined;
    this.sourceStatus.clear();
    this.tileErrors.clear();
    this.vectorSources.clear();
    this.sourceViews.clear();
    for (const image of this.markerImages.values())
      void image.then(
        (bitmap) => bitmap.close(),
        () => undefined,
      );
    this.markerImages.clear();
    this.identifiedLayer = undefined;
    this.identifiedIndices.clear();
    this.identifiedTiles.clear();
    this.callbacks = undefined;
    this.zoomButtons?.remove();
    this.zoomButtons = undefined;
    this.map?.destroy();
    this.map?.canvas.remove();
    this.map = undefined;
    this.target = undefined;
  }

  private bindViewEvents(map: EmbeddedMap, mainViewId?: string): void {
    this.canvasEvents = new AbortController();
    const { signal } = this.canvasEvents;
    const canvas = map.canvas;
    const pointerPosition = (event: MouseEvent) => {
      const rect = canvas.getBoundingClientRect();
      return map.screenToLonLat(
        event.clientX - rect.left,
        event.clientY - rect.top,
      );
    };
    canvas.addEventListener(
      'contextmenu',
      (event) => {
        const position = pointerPosition(event);
        this.callbacks?.onContextMenu?.(
          event,
          position ? proj4('EPSG:4326', this.projection, position) : null,
        );
      },
      { signal },
    );
    let pointer: [number, number] | null = null;
    const syncPointer = throttle(() => {
      if (signal.aborted) return;
      if (!pointer) {
        this.model.syncPointer(undefined, mainViewId);
        this.callbacks?.onCursorChange?.(null);
        return;
      }
      this.model.syncPointer(
        { coordinates: { x: pointer[0], y: pointer[1] } },
        mainViewId,
      );
      const [x, y] = proj4('EPSG:4326', this.projection, pointer);
      this.callbacks?.onCursorChange?.({ x, y, unit: 'm' });
    }, VIEWPORT_SYNC_INTERVAL);
    canvas.addEventListener(
      'pointermove',
      (event) => {
        pointer = pointerPosition(event);
        syncPointer();
      },
      { signal },
    );
    canvas.addEventListener(
      'pointerleave',
      () => {
        pointer = null;
        syncPointer();
      },
      { signal },
    );

    let lastViewportUpdate = -Infinity;
    let userMoved = false;
    const isUserMove = (event: unknown) =>
      this.zoomFromControl || (event as { source?: string }).source === 'user';
    const publishViewport = (view: GeographicView, bounds: MapBounds) => {
      const [west, south] = proj4(this.projection, 'EPSG:4326', [
        bounds[0],
        bounds[1],
      ]);
      const [east, north] = proj4(this.projection, 'EPSG:4326', [
        bounds[2],
        bounds[3],
      ]);
      const extent: [number, number, number, number] = [
        west,
        south,
        east,
        north,
      ];
      this.model.updateBboxSignal.emit(extent);
      this.model.syncViewport(
        {
          coordinates: { x: view.center.longitude, y: view.center.latitude },
          zoom: view.zoom,
          extent,
        },
        mainViewId,
      );
      lastViewportUpdate = performance.now();
    };
    const onChange = (event: unknown) => {
      userMoved = isUserMove(event);
      const resolution = map.getResolution?.();
      if (resolution && this.resolution !== resolution) {
        this.resolution = resolution;
        const zoom = Math.log2(WORLD_METERS_PER_TILE_PIXEL / resolution);
        for (const layer of this.loaded.values()) {
          if (layer.type !== 'VectorLayer') continue;
          for (const group of layer.groups) {
            group.updateZoomStyle?.(zoom);
            if (group.size === undefined) continue;
            map.updateRenderInfo(
              group.id,
              group.family === 'points'
                ? { pointSize: group.size * resolution }
                : { polylinesWidth: group.size * resolution },
            );
          }
        }
      }
      if (this.viewFrame !== undefined) return;
      this.viewFrame = requestAnimationFrame(() => {
        this.viewFrame = undefined;
        this.callbacks?.onPostRender?.();
        this.callbacks?.onClientPointerPositionChanged?.();
        if (
          userMoved &&
          !this.model.localState?.remoteUser &&
          performance.now() - lastViewportUpdate >= VIEWPORT_SYNC_INTERVAL
        ) {
          const view = map.getView?.();
          const bounds = map.getBounds?.();
          if (view && bounds) publishViewport(view, bounds);
        }
      });
    };
    const onSettled = (event: unknown) => {
      const view = map.getView?.();
      if (!view) return;
      const { longitude, latitude } = view.center;
      const bounds = map.getBounds?.();
      const resolution = map.getResolution?.();
      if (resolution != null) {
        this.callbacks?.onScaleChange?.(
          (resolution * Math.cos((latitude * Math.PI) / 180)) / 0.00028,
        );
      }
      if (!isUserMove(event) || this.model.localState?.remoteUser) return;
      if (bounds) publishViewport(view, bounds);
      this.model.setOptions({
        ...this.model.getOptions(),
        longitude,
        latitude,
        zoom: view.zoom,
        bearing: view.bearing,
        pitch: view.pitch,
        ...(bounds ? { extent: bounds } : {}),
      });
    };
    const onClick = (event: unknown) => {
      const { x, y } = event as { x: number; y: number };
      if (this.drawing && this.model.currentMode === 'drawing') {
        const position = map.screenToLonLat(x, y);
        if (position) this.drawing.handleClick(position);
        return;
      }
      void this.identifyAt(map, x, y, mainViewId).catch((error: unknown) => {
        if (this.map === map)
          console.warn('Autark feature query failed.', error);
      });
    };
    map.events.on('pointerClick', onClick);
    const onDeviceLost = (event: unknown) => {
      const { message } = event as { message: string };
      const view = map.getView?.();
      this.callbacks?.onRendererUnavailable?.(
        message || 'The WebGPU device was lost.',
        view
          ? {
              longitude: view.center.longitude,
              latitude: view.center.latitude,
              zoom: view.zoom,
              bearing: view.bearing,
            }
          : undefined,
      );
    };
    map.events.on('deviceLost', onDeviceLost);
    const onRender = () => this.callbacks?.onPostRender?.();
    const onTileProgress = (event: unknown) =>
      this.updateTileProgress(event as TileCoverage[]);
    const onLayerError = (event: unknown) => {
      const { layerId, message } = event as {
        layerId: string;
        message: string;
      };
      this.tileErrors.set(layerId, message);
      for (const layer of this.loaded.values()) {
        if (
          layer.type === 'VectorTileLayer' &&
          layer.groups.some((group) => group.id === layerId)
        ) {
          this.publishSourceStatus(layer.sourceId, false, message);
          break;
        }
      }
    };
    map.events.on('render', onRender);
    map.events.on('tileProgress', onTileProgress);
    map.events.on('layerError', onLayerError);
    map.events.on('viewChange', onChange);
    map.events.on('viewSettled', onSettled);
    signal.addEventListener(
      'abort',
      () => {
        map.events.off('pointerClick', onClick);
        map.events.off('deviceLost', onDeviceLost);
        map.events.off('render', onRender);
        map.events.off('tileProgress', onTileProgress);
        map.events.off('layerError', onLayerError);
        map.events.off('viewChange', onChange);
        map.events.off('viewSettled', onSettled);
      },
      { once: true },
    );
  }

  private updateTileProgress(layers: TileCoverage[]): void {
    let loaded = 0;
    let total = 0;
    const sources = new Map<string, { available: boolean; error?: string }>();
    for (const { layerId, total: count, ready, fallback, idle } of layers) {
      total += count;
      loaded += idle ? count : ready;
      const layer = this.loaded.get(layerId);
      if (!layer?.sourceId || count === 0) continue;
      if (ready + fallback > 0) {
        sources.set(layer.sourceId, { available: true });
      } else if (idle && !sources.has(layer.sourceId)) {
        sources.set(layer.sourceId, {
          available: false,
          error: this.tileErrors.get(layerId),
        });
      }
    }
    for (const [id, { available, error }] of sources)
      this.publishSourceStatus(id, available, error);
    this.callbacks?.onTileProgress?.(loaded, total);
  }

  private publishSourceStatus(
    id: string,
    available: boolean,
    message?: string,
  ): void {
    if (this.sourceStatus.get(id) === available) return;
    this.sourceStatus.set(id, available);
    if (available) this.callbacks?.onSourceDataLoaded?.(id);
    else this.callbacks?.onSourceDataError?.(id, message);
  }

  private selectedIdentifyLayer(): string | undefined {
    if (this.model.currentMode !== 'identifying') return undefined;
    const selected = Object.keys(this.model.localState?.selected?.value ?? {});
    return selected.length === 1 ? selected[0] : undefined;
  }

  private async identifyAt(
    map: EmbeddedMap,
    x: number,
    y: number,
    mainViewId?: string,
  ): Promise<void> {
    this.identifyController?.abort();
    const id = this.selectedIdentifyLayer();
    const layer = id ? this.loaded.get(id) : undefined;
    if (!id || !layer) return;
    const request = ++this.identifyRequest;
    const isCurrent = () =>
      this.map === map &&
      this.identifyRequest === request &&
      this.selectedIdentifyLayer() === id &&
      this.loaded.get(id) === layer;
    if (layer.type === 'RasterLayer') {
      const controller = new AbortController();
      this.identifyController = controller;
      let values: readonly (number | null)[] | null | undefined;
      try {
        values = map.identifyRasterTile
          ? await map.identifyRasterTile(id, x, y, controller.signal)
          : map.sampleRasterTile?.(id, x, y)?.values;
      } catch (error) {
        if (controller.signal.aborted) return;
        throw error;
      } finally {
        if (this.identifyController === controller)
          this.identifyController = undefined;
      }
      if (!isCurrent()) return;
      this.clearIdentifyHighlight();
      this.identifiedLayer = id;
      this.model.syncIdentifiedFeatures(
        values
          ? [
              {
                feature: {
                  ...Object.fromEntries(
                    values.map((value, band) => [`Band ${band + 1}`, value]),
                  ),
                  _id: JSON.stringify([id, x, y]),
                  _mapPosition: map.screenToLonLat(x, y),
                },
                floaterOpen: this.model.isStoryPresentationActive(),
              },
            ]
          : [],
        mainViewId,
      );
      return;
    }
    if (layer.type === 'VectorTileLayer' && map.queryVectorTileFeatures) {
      const groups = await Promise.all(
        layer.groups.map(async (group) => ({
          group,
          hits: await map.queryVectorTileFeatures!(x, y, {
            layer: group.id,
            tolerance: 5,
          }),
        })),
      );
      if (!isCurrent()) return;
      this.clearIdentifyHighlight();
      this.identifiedLayer = id;
      const anchor = map.screenToLonLat(x, y);
      const entries = new Map<
        string,
        { feature: IIdentifiedFeature; floaterOpen: boolean }
      >();
      for (const { group, hits } of groups) {
        for (const [index, hit] of hits.entries()) {
          const selectionId = hit.selectionId ?? hit.id;
          const key =
            selectionId === undefined
              ? JSON.stringify([group.id, hit.tile, index])
              : JSON.stringify([id, hit.sourceLayer, String(selectionId)]);
          if (!entries.has(key))
            entries.set(key, {
              feature: { ...hit.properties, _id: key, _mapPosition: anchor },
              floaterOpen: this.model.isStoryPresentationActive(),
            });
          if (selectionId === undefined) continue;
          const matches = this.identifiedTiles.get(key) ?? [];
          matches.push({ layer: group.id, id: selectionId });
          this.identifiedTiles.set(key, matches);
        }
      }
      this.setTileIdentifyHighlight(
        layer,
        [...this.identifiedTiles.values()].flat(),
      );
      this.model.syncIdentifiedFeatures([...entries.values()], mainViewId);
      return;
    }
    if (layer.type !== 'VectorLayer' || !map.queryFeatures) return;
    const indices = new Set<number>();
    for (const group of layer.groups) {
      const hits = await map.queryFeatures(x, y, {
        layer: group.id,
        tolerance: 5,
      });
      for (const local of hits) {
        const index = group.sourceIndices[local];
        if (index !== undefined) indices.add(index);
      }
    }
    if (!isCurrent()) return;

    this.clearIdentifyHighlight();
    this.identifiedLayer = id;
    this.setIdentifyHighlight(layer, indices);
    const anchor = map.screenToLonLat(x, y);
    const entries = [...indices]
      .sort((a, b) => a - b)
      .flatMap((index) => {
        const feature = layer.features[index];
        if (!feature) return [];
        const featureId = JSON.stringify([id, index]);
        this.identifiedIndices.set(featureId, index);
        return [
          {
            feature: {
              ...feature.properties,
              _id: featureId,
              _geometry: feature.geometry,
              _mapPosition: anchor,
            },
            floaterOpen: this.model.isStoryPresentationActive(),
          },
        ];
      });
    this.model.syncIdentifiedFeatures(entries, mainViewId);
  }

  private clearIdentifyHighlight(): void {
    this.map?.setGeometryHighlight?.(null);
    const layer = this.identifiedLayer
      ? this.loaded.get(this.identifiedLayer)
      : undefined;
    if (layer?.type === 'VectorLayer')
      this.setIdentifyHighlight(layer, new Set());
    if (layer?.type === 'VectorTileLayer')
      this.setTileIdentifyHighlight(layer, []);
    this.identifiedLayer = undefined;
    this.identifiedIndices.clear();
    this.identifiedTiles.clear();
  }

  private setTileIdentifyHighlight(
    layer: Extract<LoadedLayer, { type: 'VectorTileLayer' }>,
    matches: readonly { layer: string; id: TileFeatureId }[],
  ): void {
    for (const group of layer.groups) {
      this.map?.setVectorTileSelection?.(
        group.id,
        matches.flatMap((entry) =>
          entry.layer === group.id ? [entry.id] : [],
        ),
      );
    }
  }

  private setIdentifyHighlight(
    layer: Extract<LoadedLayer, { type: 'VectorLayer' }>,
    indices: ReadonlySet<number>,
  ): void {
    for (const group of layer.groups) {
      const local = group.sourceIndices.flatMap((index, localIndex) =>
        indices.has(index) ? [localIndex] : [],
      );
      this.map?.setFeatureSelection?.(group.id, local);
    }
  }

  private applyVectorStyle(
    map: EmbeddedMap,
    group: RenderedGroup,
    renderInfo: Extract<
      ReturnType<typeof geometryStyle>,
      { renderInfo: unknown }
    >['renderInfo'],
    isSkip: boolean,
  ): void {
    const resolution =
      map.getResolution?.() ?? WORLD_METERS_PER_TILE_PIXEL / 2 ** this.zoom;
    const { opacity, fillOpacity, pointSize, polylinesWidth, ...style } =
      renderInfo;
    const usesNativePixels =
      'getResolution' in map &&
      'sizeUnits' in style &&
      style.sizeUnits === 'pixels';
    const sizeScale = usesNativePixels ? 1 : resolution;
    group.size = usesNativePixels ? undefined : (pointSize ?? polylinesWidth);
    map.updateRenderInfo(group.id, {
      ...style,
      ...('getResolution' in map
        ? { opacity, fillOpacity }
        : { opacity: (opacity ?? 1) * (fillOpacity ?? 1) }),
      isSkip,
      ...(pointSize === undefined ? {} : { pointSize: pointSize * sizeScale }),
      ...(polylinesWidth === undefined
        ? {}
        : { polylinesWidth: polylinesWidth * sizeScale }),
    });
  }

  private syncMapOrder(): void {
    this.map?.setLayerOrder(
      this.order.flatMap((id) => {
        const layer = this.loaded.get(id);
        if (layer?.type === 'VectorLayer' || layer?.type === 'VectorTileLayer')
          return layer.groups.map((group) => group.id);
        return layer && layer.type !== 'TerrainLayer' ? [id] : [];
      }),
    );
    if (this.comparison) this.setLayerComparison(this.comparison);
  }

  private syncTerrain(): void {
    const map = this.map;
    if (!map) return;
    const terrain = this.order.reduce<LoadedTerrain | undefined>(
      (selected, id) => {
        const layer = this.loaded.get(id);
        return layer?.type === 'TerrainLayer' &&
          layer.visible &&
          layer.verticalScale > 0
          ? layer
          : selected;
      },
      undefined,
    );
    if (terrain === this.activeTerrain) return;
    const comparisonAvailable = this.supportedFeatures.layerComparison;
    if (terrain) {
      map.loadTerrain({
        source: terrain.source,
        verticalScale: terrain.verticalScale,
      });
    } else {
      map.removeTerrain();
    }
    this.activeTerrain = terrain;
    if (comparisonAvailable !== this.supportedFeatures.layerComparison) {
      this.callbacks?.onFeaturesChanged?.();
    }
  }

  private replaceVectorTiles(
    map: EmbeddedMap,
    id: string,
    layer: IJGISLayer,
    sourceId: string,
    sourceLayer: string | undefined,
    source: Awaited<ReturnType<typeof autarkVectorTileSource>>,
  ): void {
    if (!map.loadVectorTiles)
      throw new Error('This Autark build does not support vector tiles.');
    const opacity = layer.parameters?.opacity ?? 1;
    const plans = autarkVectorTilePlans(
      { ...layer, parameters: { ...layer.parameters, opacity: 1 } },
      source,
      sourceLayer,
    );
    const groups: Extract<LoadedLayer, { type: 'VectorTileLayer' }>['groups'] =
      [];
    try {
      for (const plan of plans) {
        const mapId = `${this.groupPrefix}-${crypto.randomUUID()}`;
        const opacityFactor = plan.renderInfo.opacity ?? 1;
        map.loadVectorTiles({
          ...plan.options,
          id: mapId,
          opacity: opacity * opacityFactor,
        });
        groups.push({ id: mapId, opacityFactor });
        map.updateRenderInfo(mapId, {
          ...plan.renderInfo,
          opacity: opacity * opacityFactor,
          isSkip: layer.visible === false,
        });
      }
    } catch (error) {
      for (const group of groups) map.removeLayer(group.id);
      throw error;
    }
    this.removeRenderedLayer(id);
    this.loaded.set(id, {
      type: 'VectorTileLayer',
      sourceId,
      groups,
      styleKey: vectorStyleKey(layer),
    });
  }

  private replaceVectorLayer(
    map: EmbeddedMap,
    id: string,
    sourceId: string,
    layer: IJGISLayer,
    { features, groups }: ReturnType<typeof vectorCollection>,
    pointMarker?: AutarkPointMarker,
  ): void {
    const style = constantVectorStyle(layer);
    if ('reason' in style) throw new Error(style.reason);
    const descriptions = groups.map((group) => {
      const geometry = geometryStyle(group.family, style);
      if ('reason' in geometry) throw new Error(geometry.reason);
      const thematic = resolveVectorThematic(
        group.family,
        style,
        group.collection,
        features,
      );
      return { group, geometry, thematic };
    });
    let previous = this.loaded.get(id);
    if (previous?.type !== 'VectorLayer' || !map.updateCollection) {
      this.removeRenderedLayer(id);
      previous = undefined;
    }
    const previousGroups =
      previous?.type === 'VectorLayer' ? previous.groups : [];
    const retainSingle =
      descriptions.length === 1 && previousGroups.length <= 1;
    const rendered: RenderedGroup[] = [];
    const added: string[] = [];
    try {
      for (const { group, geometry, thematic } of descriptions) {
        const existing = retainSingle
          ? previousGroups.find((entry) => entry.family === group.family)
          : undefined;
        const mapId =
          existing?.id ??
          (retainSingle &&
          group.family === 'polygons' &&
          !previousGroups.some((entry) => entry.id === id)
            ? id
            : `${this.groupPrefix}-${crypto.randomUUID()}`);
        const collection = thematic?.collection ?? group.collection;
        if (existing) {
          map.updateCollection?.(mapId, collection, { property: null });
        } else {
          map.loadCollection(mapId, {
            collection,
            sourceCrs: 'EPSG:4326',
            type: group.family,
          });
          added.push(mapId);
        }
        if (thematic) {
          map.updateColorMap(mapId, { colorMap: thematic.colorMap });
          map.updateThematic(mapId, {
            collection,
            property: thematic.property,
          });
          map.updateRenderInfo(mapId, { isColorMap: true });
        } else if (existing) {
          map.updateColorMap(mapId, { colorMap: { explicitStops: null } });
          map.updateRenderInfo(mapId, { isColorMap: false });
        }
        const entry: RenderedGroup = {
          id: mapId,
          family: group.family,
          sourceIndices: group.sourceIndices,
        };
        this.applyVectorStyle(
          map,
          entry,
          geometry.renderInfo,
          layer.visible === false,
        );
        if (pointMarker || existing)
          map.updateRenderInfo(mapId, { pointMarker });
        let appliedZoomKey: string | undefined;
        const applyFeatureStyle = (zoom: number) => {
          const zoomKey = style.zoomKey(zoom);
          if (zoomKey === appliedZoomKey) return;
          appliedZoomKey = zoomKey;
          const featureStyle = resolveVectorFeatureStyle(
            group.family,
            style,
            group.collection,
            features,
            zoom,
          );
          if (featureStyle || existing)
            map.updateRenderInfo(mapId, { featureStyle });
          const labels = resolveVectorLabels(style, group.collection, zoom);
          if (labels || existing) {
            void map
              .setLayerLabels?.(
                mapId,
                labels ? { ...labels, sourceCrs: 'EPSG:4326' } : null,
              )
              .catch((error: unknown) =>
                console.warn('Autark could not update layer labels.', error),
              );
          }
          if (style.guard || layer.filters?.appliedFilters?.length) {
            const skipped = vectorSkippedFeatures(
              layer,
              style,
              group.collection,
              zoom,
            );
            map.setFeatureSkipped?.(mapId, skipped);
          }
        };
        const zoom = this.getZoom();
        applyFeatureStyle(zoom);
        if (style.zoomKey(zoom)) entry.updateZoomStyle = applyFeatureStyle;
        rendered.push(entry);
      }
    } catch (error) {
      for (const mapId of added) map.removeLayer(mapId);
      throw error;
    }
    if (this.identifiedLayer === id) {
      this.clearIdentifyHighlight();
      this.model.syncIdentifiedFeatures([]);
    }
    for (const entry of previousGroups) {
      if (!rendered.some((group) => group.id === entry.id))
        map.removeLayer(entry.id);
    }
    this.loaded.set(id, {
      sourceId,
      type: 'VectorLayer',
      documentType: layer.type,
      features,
      groups: rendered,
      styleKey: vectorStyleKey(layer),
    });
  }

  async addLayer(id: string, layer: IJGISLayer, index?: number): Promise<void> {
    if (this.loaded.has(id) || this.pending.has(id)) return;
    await this.replaceLayer(id, layer, index);
  }

  private async replaceLayer(
    id: string,
    layer: IJGISLayer,
    index?: number,
  ): Promise<void> {
    if (!this.order.includes(id))
      this.order.splice(index ?? this.order.length, 0, id);
    const map = this.map;
    if (!map || layer.type === 'StorySegmentLayer') return;
    const sourceId = layer.parameters?.source as string | undefined;
    const attempt = { sourceId, controller: new AbortController() };
    if (!this.pending.has(id)) this.callbacks?.onLayerAddStarted?.();
    this.pending.get(id)?.controller.abort();
    this.pending.set(id, attempt);
    try {
      const source =
        layer.type === 'StacLayer'
          ? stacRasterSource(layer, hasAutarkImage)
          : sourceId
            ? (this.sourceViews.get(sourceId) ?? this.model.getSource(sourceId))
            : undefined;
      const reason = getUnsupportedReason(
        this.supportedFeatures,
        layer,
        source,
      );
      if (reason || !source) {
        this.removeRenderedLayer(id);
        throw new Error(reason ?? 'The layer source is missing.');
      }
      const isSkip = layer.visible === false;
      if (isAutarkVectorSource(source.type) || source.type === 'MarkerSource') {
        if (!sourceId) throw new Error('The vector layer source is missing.');
        const [collection, marker] = await Promise.all([
          this.loadVectors(sourceId, source),
          source.type === 'MarkerSource'
            ? this.getPointMarker((source.parameters as IMarkerSource).color)
            : undefined,
        ]);
        if (this.pending.get(id) !== attempt) return;
        this.replaceVectorLayer(map, id, sourceId, layer, collection, marker);
      } else if (source.type === 'VectorTileSource') {
        if (!sourceId) throw new Error('The vector tile source is missing.');
        const vectorSource = await autarkVectorTileSource(
          source,
          (url, httpHeaders) => maybeProxied(url, this.model, httpHeaders),
        );
        if (this.pending.get(id) !== attempt) return;
        this.replaceVectorTiles(
          map,
          id,
          layer,
          sourceId,
          (source.parameters as IVectorTileSource).sourceLayer,
          vectorSource,
        );
      } else if (layer.type === 'TerrainLayer') {
        if (!sourceId) throw new Error('The terrain source is missing.');
        const verticalScale =
          (layer.parameters as ITerrainLayer).exaggeration ?? 1;
        if (!Number.isFinite(verticalScale) || verticalScale < 0)
          throw new Error(
            'Terrain exaggeration must be finite and nonnegative.',
          );
        const terrain = await autarkTerrainSource(source, (url, httpHeaders) =>
          maybeProxied(url, this.model, httpHeaders),
        );
        if (this.pending.get(id) !== attempt) return;
        const previous = this.loaded.get(id);
        this.loaded.set(id, {
          type: 'TerrainLayer',
          sourceId,
          source: terrain,
          verticalScale,
          visible: !isSkip,
        });
        try {
          this.syncTerrain();
        } catch (error) {
          if (previous) this.loaded.set(id, previous);
          else this.loaded.delete(id);
          throw error;
        }
      } else if (source.type === 'ImageSource') {
        const params = source.parameters as IImageSource;
        const url: unknown = /^(https?:\/\/|\/(?!\/))/i.test(params.path)
          ? await maybeProxied(params.path, this.model, params.httpHeaders)
          : await loadFile({
              filepath: params.path,
              type: 'ImageSource',
              model: this.model,
            });
        if (this.pending.get(id) !== attempt) return;
        if (!map.loadImage || typeof url !== 'string')
          throw new Error('The image overlay could not be loaded.');
        this.removeRenderedLayer(id);
        const loaded: LoadedLayer = {
          type: 'RasterLayer',
          documentType: layer.type,
          sourceId,
          styleKey: rasterStyleKey(layer),
        };
        const loading = map.loadImage(id, {
          url,
          coordinates: params.coordinates as unknown as ImageCorners,
          opacity: layer.parameters?.opacity ?? 1,
        });
        this.loaded.set(id, loaded);
        try {
          await loading;
        } catch (error) {
          if (this.loaded.get(id) === loaded) this.loaded.delete(id);
          throw error;
        }
        if (this.pending.get(id) !== attempt) return;
        map.updateRenderInfo(id, { isSkip });
      } else {
        const resolveUrl = (url: string, httpHeaders?: string) =>
          maybeProxied(url, this.model, httpHeaders);
        const isDataset =
          source.type === 'GeoTiffSource' || source.type === 'GeoZarrSource';
        const colorStyle = isDataset
          ? autarkRasterColorStyle(layer, source)
          : undefined;
        const tileSource = isDataset
          ? await autarkDatasetSource(source, attempt.controller.signal)
          : layer.type === 'HillshadeLayer'
            ? await autarkHillshadeSource(
                source,
                resolveUrl,
                (layer.parameters as IHillshadeLayer).shadowColor,
              )
            : await autarkTileSource(source, resolveUrl);
        if (this.pending.get(id) !== attempt) return;
        this.removeRenderedLayer(id);
        map.loadTiles(id, {
          source: tileSource,
          opacity: layer.parameters?.opacity ?? 1,
          colorStyle,
        });
        this.loaded.set(id, {
          sourceId,
          type: 'RasterLayer',
          documentType: layer.type,
          styleKey: rasterStyleKey(layer),
        });
        map.updateRenderInfo(id, { isSkip });
      }
      this.syncMapOrder();
      this.callbacks?.onLayerLoaded?.(id);
    } catch (error) {
      if (this.pending.get(id) === attempt) {
        this.callbacks?.onLayerError?.(
          id,
          error instanceof Error ? error.message : String(error),
        );
      }
    } finally {
      if (this.pending.get(id) === attempt) {
        this.pending.delete(id);
        this.settled.add(id);
        this.callbacks?.onLayerInserted?.(this.settled.size);
        this.callbacks?.onLayerAddSettled?.(id);
        if (!this.pending.size) this.callbacks?.onAllLayersSettled?.();
      }
    }
  }

  private loadVectors(id: string, source: IJGISSource) {
    const cached = this.vectorSources.get(id);
    if (cached) return cached;
    const pending = (async () => {
      if (source.type === 'MarkerSource') {
        return vectorCollection(
          markerCollection(source.parameters as IMarkerSource),
        );
      }
      const { type } = source;
      if (!isAutarkVectorSource(type))
        throw new Error(`Unsupported vector source ${type}.`);
      if (type === 'PolygonSource') {
        const { data, path, polygonField, useProxy, httpHeaders } =
          source.parameters ?? {};
        let records = data ?? [];
        if (path) {
          if (useProxy && /^https?:\/\//i.test(path)) {
            const url = await maybeProxied(path, this.model, httpHeaders);
            const response = await fetch(url);
            if (!response.ok)
              throw new Error(
                `Polygon source request failed (HTTP ${response.status}).`,
              );
            records = await response.json();
          } else {
            records = await loadFile({
              filepath: path,
              type,
              model: this.model,
            });
          }
        }
        return vectorCollection(polygonCollection(records, polygonField));
      }
      const loaded =
        source.parameters?.data ??
        (await loadFile({
          filepath: source.parameters?.path,
          type,
          model: this.model,
          vectorProjection:
            type === 'GeoPackageVectorSource' ? 'EPSG:4326' : undefined,
        }));
      if (type === 'GeoPackageVectorSource') {
        const table = source.parameters?.tables;
        const features = loaded?.[table]?.source?.getFeatures();
        if (!features)
          throw new Error(
            `GeoPackage vector table "${table ?? ''}" is missing.`,
          );
        return vectorCollection(new GeoJSON().writeFeaturesObject(features));
      }
      const data = Array.isArray(loaded) ? loaded[0] : loaded;
      const sourceCrs =
        type === 'GeoParquetSource' ? source.parameters?.projection : undefined;
      if (sourceCrs && sourceCrs !== 'EPSG:4326') {
        const projection = getProjection(sourceCrs);
        if (!projection)
          throw new Error(`Unrecognized GeoParquet projection ${sourceCrs}.`);
        const format = new GeoJSON();
        const features = format.readFeatures(data, {
          dataProjection: projection,
          featureProjection: 'EPSG:4326',
        });
        return vectorCollection(format.writeFeaturesObject(features));
      }
      return vectorCollection(data);
    })().then(
      (collection) => {
        if (this.vectorSources.get(id) === pending)
          this.publishSourceStatus(id, true);
        return collection;
      },
      (error: unknown) => {
        if (this.vectorSources.get(id) === pending) {
          this.vectorSources.delete(id);
          this.publishSourceStatus(
            id,
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      },
    );
    this.vectorSources.set(id, pending);
    return pending;
  }

  private removeRenderedLayer(id: string): void {
    if (this.identifiedLayer === id) {
      this.clearIdentifyHighlight();
      this.model.syncIdentifiedFeatures([]);
    }
    const loaded = this.loaded.get(id);
    this.loaded.delete(id);
    this.tileErrors.delete(id);
    if (loaded?.type === 'VectorLayer' || loaded?.type === 'VectorTileLayer') {
      for (const group of loaded.groups) {
        this.tileErrors.delete(group.id);
        this.map?.removeLayer(group.id);
      }
    } else if (loaded?.type === 'TerrainLayer') {
      this.syncTerrain();
    } else if (loaded) {
      this.map?.removeLayer(id);
    }
  }

  private clearLayer(id: string): void {
    this.removeRenderedLayer(id);
    this.settled.delete(id);
    this.pending.get(id)?.controller.abort();
    if (this.pending.delete(id)) {
      this.callbacks?.onLayerAddSettled?.(id);
      if (!this.pending.size) this.callbacks?.onAllLayersSettled?.();
    }
  }

  removeLayer(id: string): void {
    this.clearLayer(id);
    this.order = this.order.filter((key) => key !== id);
  }

  async updateLayer(id: string, layer: IJGISLayer): Promise<void> {
    if (layer.type === 'StorySegmentLayer') {
      this.clearLayer(id);
      return;
    }
    const loaded = this.loaded.get(id);
    if (
      loaded &&
      ('documentType' in loaded ? loaded.documentType : loaded.type) ===
        layer.type &&
      loaded.sourceId === layer.parameters?.source
    ) {
      const isSkip = layer.visible === false;
      if (
        loaded.type === 'RasterLayer' &&
        loaded.styleKey === rasterStyleKey(layer)
      ) {
        this.map?.updateRenderInfo(id, {
          opacity: layer.parameters?.opacity ?? 1,
          isSkip,
        });
        if (!this.pending.has(id)) return;
      } else if (
        loaded.type === 'VectorTileLayer' &&
        loaded.styleKey === vectorStyleKey(layer)
      ) {
        for (const group of loaded.groups) {
          this.map?.updateRenderInfo(group.id, {
            isSkip,
            opacity: (layer.parameters?.opacity ?? 1) * group.opacityFactor,
          });
        }
        if (!this.pending.has(id)) return;
      } else if (
        loaded.type === 'VectorLayer' &&
        this.map &&
        loaded.styleKey === vectorStyleKey(layer)
      ) {
        const style = constantVectorStyle(layer);
        if (!('reason' in style)) {
          const styles = loaded.groups.map((group) => ({
            group,
            geometry: geometryStyle(group.family, style),
          }));
          if (styles.every(({ geometry }) => 'renderInfo' in geometry)) {
            for (const { group, geometry } of styles) {
              if ('renderInfo' in geometry)
                this.applyVectorStyle(
                  this.map,
                  group,
                  geometry.renderInfo,
                  isSkip,
                );
            }
          } else {
            await this.replaceLayer(id, layer);
            return;
          }
          if (!this.pending.has(id)) return;
        }
      }
    } else if (loaded) {
      this.removeRenderedLayer(id);
    }
    await this.replaceLayer(id, layer);
  }

  async updateLayers(ids: string[]): Promise<void> {
    for (const id of this.order) if (!ids.includes(id)) this.clearLayer(id);
    this.order = [...ids];
    this.syncTerrain();
    this.syncMapOrder();
    await Promise.all(
      ids.map(async (id) => {
        const layer = this.model.getLayer(id);
        if (layer && !this.settled.has(id) && !this.pending.has(id))
          await this.addLayer(id, layer);
      }),
    );
  }

  async updateSource(id: string, source?: IJGISSource): Promise<void> {
    if (source) this.sourceViews.set(id, source);
    else this.sourceViews.delete(id);
    this.vectorSources.delete(id);
    this.sourceStatus.delete(id);
    if (this.drawing?.currentDrawSourceId === id)
      this.drawing.updateSnapTargets();
    await Promise.all(
      this.order.map(async (layerId) => {
        const layer = this.model.getLayer(layerId);
        if (layer?.parameters?.source !== id) return;
        await this.replaceLayer(layerId, layer);
      }),
    );
  }
  addSource(id: string, source: IJGISSource): Promise<void> {
    return this.updateSource(id, source);
  }
  removeSource(id: string): void {
    this.sourceViews.delete(id);
    this.vectorSources.delete(id);
    this.sourceStatus.delete(id);
    for (const layerId of this.order) {
      if (
        this.pending.get(layerId)?.sourceId === id ||
        this.model.getLayer(layerId)?.parameters?.source === id
      )
        this.clearLayer(layerId);
      else if (this.loaded.get(layerId)?.sourceId === id)
        this.removeRenderedLayer(layerId);
    }
  }

  getProjection() {
    return { code: this.projection, units: 'm' };
  }
  setProjection(code: string): undefined {
    if (code === this.projection || !autarkProjectionCodes.includes(code))
      return;
    const view = this.map?.getView?.();
    if (!view) return;
    const options = this.model.getOptions();
    const extent = this.map?.getBounds?.();
    getProj4Definition(code);
    const lower =
      extent && proj4(this.projection, code, [extent[0], extent[1]]);
    const upper =
      extent && proj4(this.projection, code, [extent[2], extent[3]]);
    this.model.setOptions({
      ...options,
      projection: code,
      longitude: view.center.longitude,
      latitude: view.center.latitude,
      zoom: view.zoom,
      bearing: view.bearing,
      pitch: view.pitch,
      ...(lower && upper ? { extent: [...lower, ...upper] } : {}),
    });
  }
  getZoom() {
    return this.map?.getView?.()?.zoom ?? this.zoom;
  }
  moveToPosition(
    center: JgisCoordinates,
    zoom: number,
    duration = 0,
    easing: 'ease' | 'linear' = 'ease',
  ): void {
    const view = this.map?.getView?.();
    this.setView(
      center,
      zoom,
      view?.bearing,
      view?.pitch,
      duration,
      easing === 'linear',
    );
  }
  private setView(
    center: JgisCoordinates,
    zoom: number,
    bearing = 0,
    pitch = 0,
    duration = 0,
    linear = false,
  ): void {
    const view = {
      center: { longitude: center.x, latitude: center.y },
      zoom,
      bearing,
      pitch,
      projection: 'orthographic' as const,
    };
    if (duration > 0 && this.map?.flyTo) {
      void this.map
        .flyTo(view, {
          duration,
          easing: linear ? (progress) => progress : undefined,
        })
        .catch((error: unknown) =>
          console.warn('Autark view animation failed.', error),
        );
    } else {
      this.map?.setView(view);
    }
    this.zoom = zoom;
  }
  flyToPosition(
    center: JgisCoordinates,
    zoom: number,
    duration = 300,
    transitionType?: 'linear' | 'immediate' | 'smooth',
    pitch?: number,
    bearing?: number,
  ): void {
    const view = this.map?.getView?.();
    this.setView(
      center,
      zoom,
      bearing ?? view?.bearing,
      pitch ?? view?.pitch,
      transitionType === 'immediate' ? 0 : duration,
      transitionType === 'linear',
    );
  }
  applyOptions(options: IJGISOptions) {
    if (options.longitude !== undefined && options.latitude !== undefined) {
      this.setView(
        { x: options.longitude, y: options.latitude },
        options.zoom ?? this.getZoom(),
        options.bearing,
        options.pitch,
      );
    }
    return this.getProjection();
  }
  getViewportId() {
    return this.target?.id ?? '';
  }
  toLonLat(coordinate: number[], projection?: { code: string }) {
    return projection
      ? proj4(projection.code, 'EPSG:4326', coordinate)
      : coordinate;
  }
  getPixelFromCoordinate(coordinate: number[]): [number, number] {
    return this.map?.lonLatToScreen(coordinate[0], coordinate[1]) ?? [NaN, NaN];
  }
  updateClientPointerPositions(pointers: Record<number, ClientPointer>) {
    const result: Record<number, ClientPointer> = {};
    for (const [id, pointer] of Object.entries(pointers)) {
      const xy = this.map?.lonLatToScreen(
        pointer.lonLat.longitude,
        pointer.lonLat.latitude,
      );
      if (xy)
        result[Number(id)] = {
          ...pointer,
          coordinates: { x: xy[0], y: xy[1] },
        };
    }
    return result;
  }
  registerMap(path?: string): void {
    if (!window.jupytergisMaps || !this.map || !this.target) return;
    this.unregisterMap();
    const base = path || 'unsaved';
    let key = base;
    for (let n = 2; window.jupytergisMaps[key]; n++) key = base + '#' + n;
    this.key = key;
    window.jupytergisMaps[key] = this.map;
    this.target.dataset.jgisMap = key;
  }
  unregisterMap(): void {
    if (!this.key) return;
    delete window.jupytergisMaps[this.key];
    this.target?.removeAttribute('data-jgis-map');
    this.key = undefined;
  }

  computeFeatureFloaterPosition(feature: IIdentifiedFeature) {
    const anchor = feature._mapPosition;
    if (!Array.isArray(anchor) || anchor.length !== 2) return undefined;
    const pixel = this.map?.lonLatToScreen(anchor[0], anchor[1]);
    return pixel ? { x: pixel[0], y: pixel[1] } : undefined;
  }
  onZoomToPosition(id: string): void {
    const annotation = this.model.annotationModel?.getAnnotation(id);
    if (annotation) {
      this.flyToPosition(annotation.position, annotation.zoom);
      return;
    }
    const documentLayer = this.model.getLayer(id);
    if (documentLayer?.type === 'StacLayer') {
      const extent = stacBounds(documentLayer);
      if (extent) {
        const lower = proj4('EPSG:4326', 'EPSG:3857', [
          extent.west,
          extent.south,
        ]);
        const upper = proj4('EPSG:4326', 'EPSG:3857', [
          extent.east,
          extent.north,
        ]);
        this.flyToBounds([...lower, ...upper]);
      }
      return;
    }
    if (documentLayer?.type === 'StorySegmentLayer') {
      const { extent, zoom, transition, pitch, bearing } =
        documentLayer.parameters as IStorySegmentLayer;
      if (extent?.length !== 4 || !extent.every(Number.isFinite)) return;
      const [x, y] = proj4('EPSG:3857', 'EPSG:4326', [
        (extent[0] + extent[2]) / 2,
        (extent[1] + extent[3]) / 2,
      ]);
      this.flyToPosition(
        { x, y },
        zoom,
        (transition?.time ?? 1) * 1000,
        transition?.type,
        pitch,
        bearing,
      );
      return;
    }
    const layer = this.loaded.get(id);
    if (layer?.type !== 'VectorLayer') return;
    const bounds = createEmpty();
    for (const { geometry } of layer.features) {
      const projected = geometry && geoJSON.readGeometry(geometry);
      if (projected) extend(bounds, projected.getExtent());
    }
    this.flyToBounds(bounds);
  }
  convertFeatureToMs() {}
  flyToGeometry(geometry: Geometry): void {
    const projected = geometry && geoJSON.readGeometry(geometry);
    if (projected) this.flyToBounds(projected.getExtent());
  }

  private flyToBounds([left, bottom, right, top]: number[]): void {
    const map = this.map;
    const canvas = map?.canvas;
    if (!canvas || ![left, bottom, right, top].every(Number.isFinite)) return;
    if (this.projection !== 'EPSG:3857') {
      [left, bottom] = proj4('EPSG:3857', this.projection, [left, bottom]);
      [right, top] = proj4('EPSG:3857', this.projection, [right, top]);
    }
    if (this.activeTerrain) {
      map.fitBounds([left, bottom, right, top]);
      return;
    }
    const bearing = ((map.getView?.()?.bearing ?? 0) * Math.PI) / 180;
    const cos = Math.abs(Math.cos(bearing));
    const sin = Math.abs(Math.sin(bearing));
    const width = right - left;
    const height = top - bottom;
    const resolution = Math.max(
      (width * cos + height * sin) / Math.max(1, canvas.clientWidth - 100),
      (width * sin + height * cos) / Math.max(1, canvas.clientHeight - 100),
    );
    const zoom = Math.max(
      0,
      Math.min(24, Math.log2(WORLD_METERS_PER_TILE_PIXEL / resolution)),
    );
    const [x, y] = proj4(this.projection, 'EPSG:4326', [
      (left + right) / 2,
      (bottom + top) / 2,
    ]);
    this.flyToPosition({ x, y }, zoom, 300, 'smooth');
  }
  highlightFeatureOnMap(
    feature:
      | Parameters<IMapAdapter['highlightFeatureOnMap']>[0]
      | IIdentifiedFeature,
  ) {
    const id =
      '_id' in feature && typeof feature._id === 'string'
        ? feature._id
        : undefined;
    const index = id === undefined ? undefined : this.identifiedIndices.get(id);
    const layer = this.identifiedLayer
      ? this.loaded.get(this.identifiedLayer)
      : undefined;
    if (layer?.type === 'VectorLayer' && index !== undefined) {
      this.map?.setGeometryHighlight?.(null);
      this.setIdentifyHighlight(layer, new Set([index]));
      return;
    }
    const tileHits =
      id === undefined ? undefined : this.identifiedTiles.get(id);
    if (layer?.type === 'VectorTileLayer' && tileHits) {
      this.map?.setGeometryHighlight?.(null);
      this.setTileIdentifyHighlight(layer, tileHits);
      return;
    }
    const geometry =
      ('_geometry' in feature ? feature._geometry : undefined) ??
      ('geometry' in feature ? feature.geometry : feature);
    if (
      geometry &&
      typeof geometry === 'object' &&
      'type' in geometry &&
      ('coordinates' in geometry || geometry.type === 'GeometryCollection')
    ) {
      this.map?.setGeometryHighlight?.(geometry as Geometry, {
        sourceCrs: 'EPSG:4326',
      });
    }
  }
  clearHighlightIfNotIdentifying() {
    if (this.model.currentMode !== 'identifying') {
      this.identifyController?.abort();
      this.identifyRequest++;
      this.clearIdentifyHighlight();
    }
  }
  setNavigationEnabled(enabled: boolean): void {
    this.navigationEnabled = enabled;
    this.map?.setNavigationEnabled?.(enabled && !this.presenting);
    this.updateZoomControls();
  }

  private async getPointMarker(color?: string): Promise<AutarkPointMarker> {
    const key = markerColor(color);
    let image = this.markerImages.get(key);
    if (!image) {
      image = loadMarkerImage(key).catch((error: unknown) => {
        if (this.markerImages.get(key) === image) this.markerImages.delete(key);
        throw error;
      });
      this.markerImages.set(key, image);
    }
    return { image: await image, size: [32, 32], anchor: [0.5, 1] };
  }
  setZoomButtonsEnabled(enabled?: boolean): void {
    this.zoomButtonsEnabled = Boolean(enabled);
    this.updateZoomControls();
  }
  enterPresentationMode(): void {
    this.presenting = true;
    this.map?.setNavigationEnabled?.(false);
    this.updateZoomControls();
  }
  exitPresentationMode(): void {
    this.presenting = false;
    this.map?.setNavigationEnabled?.(this.navigationEnabled);
    this.updateZoomControls();
  }

  private updateZoomControls(): void {
    if (!this.zoomButtonsEnabled || this.presenting) {
      this.zoomButtons?.remove();
      this.zoomButtons = undefined;
      return;
    }
    if (!this.controlsTarget) return;
    if (!this.zoomButtons) {
      const controls = document.createElement('div');
      controls.className = 'ol-zoom ol-control';
      for (const [label, glyph, delta] of [
        ['Zoom in', '+', 1],
        ['Zoom out', '−', -1],
      ] as const) {
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('aria-label', label);
        button.title = label;
        button.textContent = glyph;
        button.addEventListener('click', () => {
          const view = this.map?.getView?.();
          if (!view || !this.navigationEnabled) return;
          const zoom = Math.max(0, Math.min(30, view.zoom + delta));
          this.zoomFromControl = true;
          try {
            this.setView(
              { x: view.center.longitude, y: view.center.latitude },
              zoom,
              view.bearing,
              view.pitch,
            );
          } finally {
            this.zoomFromControl = false;
          }
        });
        controls.appendChild(button);
      }
      this.controlsTarget.appendChild(controls);
      this.zoomButtons = controls;
    }
    for (const button of this.zoomButtons.querySelectorAll('button')) {
      button.disabled = !this.navigationEnabled;
    }
  }
  setLayerComparison(comparison: IMapLayerComparison | null): void {
    this.comparison = comparison;
    const clips = new Map<string, readonly [number, number, number, number]>();
    if (comparison && this.supportedFeatures.layerComparison) {
      const split = Math.min(1, Math.max(0, comparison.position));
      const [left, right] = comparison.layers;
      for (const [id, clip] of [
        [left, [0, 0, split, 1]],
        [right, [split, 0, 1, 1]],
      ] as const) {
        const layer = this.loaded.get(id);
        const ids =
          layer?.type === 'VectorLayer' || layer?.type === 'VectorTileLayer'
            ? layer.groups.map((group) => group.id)
            : [id];
        for (const nativeId of ids) clips.set(nativeId, clip);
      }
    }
    this.map?.setLayerClips?.(clips);
  }
  handleDrawModeChanged() {}
  handleLocationIndicatorToggled(state: IJGISUIState): void {
    if (state.locationIndicatorActive) this.startLocationIndicator();
    else this.stopLocationIndicator();
  }

  handleGeolocationChanged(position: JgisCoordinates): void {
    if (!this.supportedFeatures.geolocation) return;
    const [x, y] = proj4('EPSG:3857', 'EPSG:4326', [position.x, position.y]);
    this.flyToPosition({ x, y }, this.getZoom());
  }

  startLocationIndicator(): void {
    if (
      !this.supportedFeatures.geolocation ||
      !this.map ||
      this.locationWatch !== undefined ||
      !window.navigator.geolocation
    )
      return;
    const watch = window.navigator.geolocation.watchPosition(({ coords }) => {
      void this.renderLocation(watch, coords.longitude, coords.latitude).catch(
        (error: unknown) =>
          console.warn(
            'Autark could not update the location indicator.',
            error,
          ),
      );
    });
    this.locationWatch = watch;
  }

  stopLocationIndicator(): void {
    if (this.locationWatch !== undefined)
      window.navigator.geolocation.clearWatch(this.locationWatch);
    this.locationWatch = undefined;
    if (this.hasLocationLayer) this.map?.removeLayer(this.locationLayer);
    this.hasLocationLayer = false;
  }

  private async renderLocation(
    watch: number,
    x: number,
    y: number,
  ): Promise<void> {
    const map = this.map;
    const pointMarker = await this.getPointMarker();
    if (!map || this.map !== map || this.locationWatch !== watch) return;
    const collection = markerCollection({ feature: { coords: [x, y] } });
    if (this.hasLocationLayer) {
      map.updateCollection?.(this.locationLayer, collection);
    } else {
      map.loadCollection(this.locationLayer, {
        collection,
        type: 'points',
        sourceCrs: 'EPSG:4326',
      });
      this.hasLocationLayer = true;
    }
    map.updateRenderInfo(this.locationLayer, { pointMarker });
  }
  onFeatureStoresChanged() {}
}
