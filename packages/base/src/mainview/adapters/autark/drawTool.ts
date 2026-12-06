import type {
  IDict,
  IFeatureStoreFeature,
  IFeatureStoreGeometry,
  IFeatureStoreSource,
  IJGISSource,
  IJupyterGISModel,
} from '@jupytergis/schema';
import { showErrorMessage } from '@jupyterlab/apputils';
import * as autark from '@urban-toolkit/autk-map';
import type { AutkMap } from '@urban-toolkit/autk-map';
import type {
  Feature,
  FeatureCollection,
  LineString,
  Point,
  Polygon,
} from 'geojson';
import GeoJSON from 'ol/format/GeoJSON';
import proj4 from 'proj4';

import type { IDrawToolAdapter } from '@/src/features/draw-tool/drawToolAdapter';
import { applyDrawCustomAttributesToFeature } from '@/src/features/labels/drawCustomAttributes';

import type { IMapAdapterOptions } from '../../mapAdapter';
import { storeOverlay } from './featureStore';

type Geometry = Point | LineString | Polygon;
type DrawMode = Geometry['type'] | 'none' | 'delete';
type Coordinate = [number, number];
type FeatureRef = { feature: Feature; index: number };
type BaselineRef = { id: string; storeId: string };
interface NativeEditor {
  events: {
    on(
      event: 'draw' | 'edit',
      listener: (event: { geometry: Geometry }) => void,
    ): void;
  };
  setTool(tool: Geometry['type'] | 'none'): void;
  edit(geometry: Geometry): void;
  setSnapTargets(positions: Coordinate[]): void;
  destroy(): void;
}

// The published renderer used for compatibility testing predates the editor.
export const AutarkGeometryEditor = (
  autark as unknown as {
    GeometryEditor?: new (map: AutkMap, target: HTMLElement) => NativeEditor;
  }
).GeometryEditor;

const format = new GeoJSON();
const identity = (feature: Feature) => feature.properties?._id ?? feature.id;
const isEditable = (
  geometry: Feature['geometry'] | null,
): geometry is Geometry =>
  geometry?.type === 'Point' ||
  geometry?.type === 'LineString' ||
  geometry?.type === 'Polygon';

function storeProperties(
  attributes: Record<string, unknown>,
): IFeatureStoreFeature['props'] {
  return Object.fromEntries(
    Object.entries(attributes).filter(
      (entry): entry is [string, string | boolean | number | null] =>
        entry[1] === null ||
        typeof entry[1] === 'string' ||
        typeof entry[1] === 'boolean' ||
        (typeof entry[1] === 'number' && Number.isFinite(entry[1])),
    ),
  );
}

export class AutarkDrawTool implements IDrawToolAdapter {
  currentDrawLayerId: string | undefined;
  currentDrawSourceId: string | undefined;
  private mode: DrawMode = 'none';
  private selected?: FeatureRef;
  private selectedBaseline?: BaselineRef;
  private contextFeature?: { position: number[]; feature: BaselineRef };
  private modeRevision = 0;

  constructor(
    private readonly editor: NativeEditor,
    private readonly map: AutkMap,
    private readonly model: IJupyterGISModel,
    private readonly callbacks: IMapAdapterOptions['callbacks'],
    private readonly pickBaseline: (
      layerId: string,
      position: number[],
    ) => Promise<string | undefined>,
  ) {
    editor.events.on('draw', ({ geometry }) => this.add(geometry));
    editor.events.on('edit', ({ geometry }) => this.modify(geometry));
  }

  setDrawLayerId(layerId: string): void {
    const id = this.model.getLayer(layerId)?.parameters?.source;
    const source = id && this.model.getSource(id);
    const editable =
      source?.type === 'FeatureStoreSource'
        ? Boolean((source.parameters as IFeatureStoreSource)?.storeId)
        : source?.type === 'GeoJSONSource' &&
          source.parameters?.data?.type === 'FeatureCollection';
    const nextLayer = editable ? layerId : undefined;
    const nextSource = editable ? id : undefined;
    if (
      nextLayer !== this.currentDrawLayerId ||
      nextSource !== this.currentDrawSourceId
    ) {
      this.currentDrawLayerId = nextLayer;
      this.currentDrawSourceId = nextSource;
      this.callbacks?.onDrawLayerIdChange?.(nextLayer);
      this.setMode('none');
    }
    this.updateSnapTargets();
  }

  enterLayer(): void {
    const selected =
      this.model.sharedModel.awareness.getLocalState()?.selected?.value;
    const layerId = Object.keys(selected ?? {})[0];
    if (layerId) this.setDrawLayerId(layerId);
  }

  leaveDrawMode(): void {
    this.currentDrawLayerId = undefined;
    this.currentDrawSourceId = undefined;
    this.setMode('none');
    this.callbacks?.onDrawLayerIdChange?.(undefined);
    this.updateSnapTargets();
  }

  handleGeometryTypeChange(label: string): void {
    this.setMode(
      label !== this.mode &&
        (label === 'Point' || label === 'LineString' || label === 'Polygon')
        ? label
        : 'none',
    );
  }

  toggleDeleteMode(): void {
    this.setMode(this.mode === 'delete' ? 'none' : 'delete');
  }

  handleViewProjectionChanged(): void {
    this.setMode('none');
  }

  handleClick(coordinate: number[]): void {
    if (this.mode === 'delete') {
      const hit = this.hit(coordinate);
      if (hit) this.remove(hit);
      else
        void this.findBaseline(coordinate).then((feature) => {
          if (feature) this.toggleStoreDelete(feature);
        });
      return;
    }
    if (this.mode !== 'none') return;
    const hit = this.hit(coordinate);
    if (hit && isEditable(hit.feature.geometry)) {
      this.modeRevision++;
      this.selectedBaseline = undefined;
      this.selected = hit;
      this.editor.edit(hit.feature.geometry);
      this.updateSnapTargets();
    } else {
      this.setMode('none');
      void this.findBaseline(coordinate).then((feature) => {
        if (feature) this.selectedBaseline = feature;
      });
    }
  }

  deleteAtCoordinate(coordinate: number[]): boolean {
    const position = this.geographic(coordinate);
    const target = this.hit(position);
    if (target) return this.remove(target);
    const feature = this.contextBaseline(position);
    return feature ? this.toggleStoreDelete(feature) : false;
  }

  deleteSelectedFeatures(): boolean {
    if (this.selected) return this.remove(this.selected);
    return this.selectedBaseline
      ? this.toggleStoreDelete(this.selectedBaseline)
      : false;
  }

  hasFeatureAtCoordinate(coordinate: number[]): boolean {
    const position = this.geographic(coordinate);
    return Boolean(this.hit(position) || this.contextBaseline(position));
  }

  prepareContextMenu(position: number[]): Promise<void> | undefined {
    this.contextFeature = undefined;
    if (!this.storeId() || this.hit(position)) return;
    return this.findBaseline(position).then((feature) => {
      if (feature) this.contextFeature = { position, feature };
    });
  }

  resetBaselineSelection(): void {
    this.modeRevision++;
    this.selectedBaseline = undefined;
    this.contextFeature = undefined;
  }

  getFeatureAtCoordinate(coordinate: number[]) {
    const feature = this.hit(this.geographic(coordinate))?.feature;
    const id = feature && identity(feature);
    return feature && typeof id === 'string'
      ? { featureId: id, attributes: { ...feature.properties } }
      : undefined;
  }

  updateFeatureAttributes(id: string, attributes: IDict<unknown>): boolean {
    const features = this.collection()?.data.features;
    const index =
      features?.findIndex((feature) => identity(feature) === id) ?? -1;
    if (!features || index < 0) return false;
    const properties = { ...features[index].properties };
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) delete properties[key];
      else properties[key] = value;
    }
    const storeId = this.storeId();
    if (storeId) {
      const existing = this.model.getFeatureStoreFeatures(storeId)[id];
      if (!existing || existing.deleted) return false;
      delete properties._id;
      return this.saveStoreFeature(storeId, {
        ...existing,
        props: storeProperties(properties),
      });
    }
    return this.save(
      features.map((feature, current) =>
        current === index ? { ...feature, properties } : feature,
      ),
    );
  }

  updateSnapTargets(): void {
    const features = this.collection()?.data.features ?? [];
    const selected = this.selected && this.findCurrent(features, this.selected);
    const targets = features.flatMap(({ geometry }, index): Coordinate[] => {
      if (index === selected || !isEditable(geometry)) return [];
      const positions =
        geometry.type === 'Point'
          ? [geometry.coordinates]
          : geometry.type === 'Polygon'
            ? geometry.coordinates.flat()
            : geometry.coordinates;
      return positions.map(([x, y]) => [x, y]);
    });
    this.editor.setSnapTargets(targets);
  }

  destroy(): void {
    this.editor.destroy();
  }

  private setMode(mode: DrawMode): void {
    this.selected = undefined;
    this.resetBaselineSelection();
    this.mode = this.currentDrawSourceId ? mode : 'none';
    this.editor.setTool(this.mode === 'delete' ? 'none' : this.mode);
    this.callbacks?.onDrawGeometryLabelChange?.(
      this.mode === 'none' ? '' : this.mode,
    );
    this.updateSnapTargets();
  }

  private collection():
    | { source: IJGISSource; data: FeatureCollection }
    | undefined {
    if (!this.currentDrawSourceId) return;
    const source = this.model.getSource(this.currentDrawSourceId);
    if (source?.type === 'FeatureStoreSource') {
      const storeId = (source.parameters as IFeatureStoreSource).storeId;
      return {
        source,
        data: storeOverlay(
          Object.values(this.model.getFeatureStoreFeatures(storeId)),
        ),
      };
    }
    const data = source?.parameters?.data as FeatureCollection | undefined;
    if (
      source?.type === 'GeoJSONSource' &&
      data?.type === 'FeatureCollection' &&
      Array.isArray(data.features)
    )
      return { source, data };
  }

  private save(features: Feature[]): boolean {
    const collection = this.collection();
    if (
      !collection ||
      collection.source.type !== 'GeoJSONSource' ||
      !this.currentDrawSourceId ||
      !this.model.sharedModel.editable
    )
      return false;
    const { source, data } = collection;
    this.model.sharedModel.updateSource(this.currentDrawSourceId, {
      ...source,
      parameters: { ...source.parameters, data: { ...data, features } },
    });
    this.updateSnapTargets();
    return true;
  }

  private add(geometry: Geometry): void {
    const collection = this.collection();
    if (!collection || !this.currentDrawLayerId) return;
    const id = crypto.randomUUID();
    const storeId = this.storeId();
    const attributes = this.model.getDrawCustomAttributes(
      this.currentDrawLayerId,
    );
    if (storeId) {
      if (!this.model.sharedModel.editable) return;
      const result = this.model.addFeatureStoreFeature({
        storeId,
        id,
        geometry: geometry as IFeatureStoreGeometry,
        props: storeProperties(
          Object.fromEntries(attributes.map(({ key, value }) => [key, value])),
        ),
      });
      if (!result.ok) {
        const messages = {
          compacting: 'Cannot add features while folding into the baseline.',
          missingStore: 'The feature store overlay is missing.',
          hardLimit:
            'The overlay is full. Fold edits into the baseline before adding more.',
        };
        void showErrorMessage('Feature store', messages[result.reason]);
      } else if (result.nearSoftLimit) {
        console.warn('The feature store overlay is near its soft limit.');
      }
      return;
    }
    const properties: Record<string, unknown> = {
      _id: id,
      _createdAt: new Date().toISOString(),
      _creatorClientId: this.model.getClientId().toString(),
      _fromDrawTool: true,
    };
    applyDrawCustomAttributesToFeature(
      {
        set: (key, value) => {
          properties[key] = value;
        },
      },
      attributes,
    );
    this.save([
      ...collection.data.features,
      { type: 'Feature', id, geometry, properties },
    ]);
  }

  private findCurrent(
    features: Feature[],
    { feature, index }: FeatureRef,
  ): number {
    const id = identity(feature);
    return id === undefined
      ? JSON.stringify(features[index]) === JSON.stringify(feature)
        ? index
        : -1
      : features.findIndex((candidate) => identity(candidate) === id);
  }

  private modify(geometry: Geometry): void {
    const features = this.collection()?.data.features;
    if (!features || !this.selected) return;
    const index = this.findCurrent(features, this.selected);
    if (
      index < 0 ||
      JSON.stringify(features[index].geometry) !==
        JSON.stringify(this.selected.feature.geometry)
    ) {
      this.setMode('none');
      return;
    }
    const feature = { ...features[index], geometry };
    this.selected = { feature, index };
    const storeId = this.storeId();
    if (storeId) {
      const existing =
        this.model.getFeatureStoreFeatures(storeId)[String(feature.id)];
      if (
        !existing ||
        existing.deleted ||
        !this.saveStoreFeature(storeId, {
          ...existing,
          geometry: geometry as IFeatureStoreGeometry,
        })
      ) {
        this.setMode('none');
      }
      return;
    }
    this.save(
      features.map((item, current) => (current === index ? feature : item)),
    );
  }

  private remove(target: FeatureRef): boolean {
    const features = this.collection()?.data.features;
    if (!features) return false;
    const index = this.findCurrent(features, target);
    const storeId = this.storeId();
    if (storeId && index >= 0) {
      return this.toggleStoreDelete({
        storeId,
        id: String(features[index].id),
      });
    }
    if (
      index < 0 ||
      !this.save(features.filter((_, current) => current !== index))
    )
      return false;
    this.setMode(this.mode);
    return true;
  }

  private storeId(): string | undefined {
    const source =
      this.currentDrawSourceId &&
      this.model.getSource(this.currentDrawSourceId);
    return source && source.type === 'FeatureStoreSource'
      ? (source.parameters as IFeatureStoreSource).storeId
      : undefined;
  }

  private saveStoreFeature(
    storeId: string,
    feature: IFeatureStoreFeature,
  ): boolean {
    if (
      !this.model.sharedModel.editable ||
      this.model.getFeatureStore(storeId)?.meta.compacting
    )
      return false;
    return this.model.setFeatureStoreFeature(storeId, {
      ...feature,
      updatedAt: new Date().toISOString(),
      updatedBy: this.model.getClientId().toString(),
    }).ok;
  }

  private toggleStoreDelete({ storeId, id }: BaselineRef): boolean {
    if (storeId !== this.storeId() || !this.model.sharedModel.editable)
      return false;
    const store = this.model.getFeatureStore(storeId);
    if (!store || store.meta.compacting) return false;
    const entry = store.features[id];
    if (entry?.deleted && entry.geometry) {
      if (!this.saveStoreFeature(storeId, { ...entry, deleted: false }))
        return false;
    } else {
      this.model.removeFeatureStoreFeature(storeId, id, {
        tombstone: !entry?.deleted,
      });
    }
    this.setMode(this.mode);
    return true;
  }

  private contextBaseline(position: number[]): BaselineRef | undefined {
    const cached = this.contextFeature;
    if (
      cached &&
      cached.feature.storeId === this.storeId() &&
      cached.position.every(
        (component, index) => Math.abs(component - position[index]) < 1e-7,
      )
    )
      return cached.feature;
  }

  private async findBaseline(
    position: number[],
  ): Promise<BaselineRef | undefined> {
    const storeId = this.storeId();
    const layerId = this.currentDrawLayerId;
    const revision = this.modeRevision;
    if (!storeId || !layerId) return;
    try {
      const id = await this.pickBaseline(layerId, position);
      if (id && revision === this.modeRevision && this.storeId() === storeId)
        return { id, storeId };
    } catch (error) {
      if (revision === this.modeRevision)
        console.warn('Autark could not query a feature store tile.', error);
    }
  }

  private geographic(coordinate: number[]): number[] {
    return proj4(this.map.workspaceCrs, 'EPSG:4326', coordinate);
  }

  private hit([longitude, latitude]: number[]): FeatureRef | undefined {
    const origin = this.map.lonLatToScreen(longitude, latitude);
    const features = this.collection()?.data.features;
    if (!origin || !features) return;
    const projected = proj4('EPSG:4326', 'EPSG:3857', [longitude, latitude]);
    for (let index = features.length - 1; index >= 0; index--) {
      const feature = features[index];
      if (!isEditable(feature.geometry)) continue;
      const geometry = format.readGeometry(feature.geometry, {
        featureProjection: 'EPSG:3857',
      });
      if (!geometry) continue;
      if (geometry.intersectsCoordinate(projected)) return { feature, index };
      const [x, y] = proj4(
        'EPSG:3857',
        'EPSG:4326',
        geometry.getClosestPoint(projected),
      );
      const pixel = this.map.lonLatToScreen(x, y);
      if (pixel && Math.hypot(origin[0] - pixel[0], origin[1] - pixel[1]) <= 8)
        return { feature, index };
    }
  }
}
