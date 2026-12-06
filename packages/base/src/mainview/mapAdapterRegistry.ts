import type { MapChange } from '@jupyter/ydoc';
import type { IJupyterGISModel } from '@jupytergis/schema';
import { Token } from '@lumino/coreutils';

import type { IMapAdapter } from './mapAdapter';
import {
  type IMapAdapterFeatures,
  MAPLIBRE_FEATURES,
  OPENLAYERS_FEATURES,
} from './mapAdapterFeatures';

export interface IMapAdapterRegistration {
  features: IMapAdapterFeatures;
  /** Resolve capabilities that depend on the installed renderer when requested. */
  prepareFeatures?(): Promise<IMapAdapterFeatures>;
  create(model: IJupyterGISModel): IMapAdapter | Promise<IMapAdapter>;
  experimental?: boolean;
  /** Add this offset to a renderer's zoom to get the 256-pixel tile reference zoom. */
  zoomOffset?: number;
}

export interface IMapAdapterRegistry {
  register(id: string, registration: IMapAdapterRegistration): void;
  get(id: string): IMapAdapterRegistration | undefined;
  entries(): IterableIterator<[string, IMapAdapterRegistration]>;
}

export const IMapAdapterRegistry = new Token<IMapAdapterRegistry>(
  '@jupytergis/base:IMapAdapterRegistry',
);

const registrations = new Map<string, IMapAdapterRegistration>();

export const mapAdapterRegistry: IMapAdapterRegistry = {
  register(id, registration) {
    if (!id.trim()) throw new Error('A map renderer id is required.');
    if (registrations.has(id))
      throw new Error(`Map renderer "${id}" is already registered.`);
    registrations.set(id, registration);
  },
  get: (id) => registrations.get(id),
  entries: () => registrations.entries(),
};

/** Converts a saved zoom between renderers that use different reference sizes. */
export function convertRendererZoom(
  zoom: number,
  from: string,
  to: string,
): number {
  return (
    zoom +
    (mapAdapterRegistry.get(from)?.zoomOffset ?? 0) -
    (mapAdapterRegistry.get(to)?.zoomOffset ?? 0)
  );
}

const normalizedRendererChanges = new WeakSet<MapChange>();

/** Applies a renderer-only shared change once, even if multiple views receive it. */
export function normalizeSharedRendererZoom(
  model: Pick<IJupyterGISModel, 'getOptions' | 'setOptions'>,
  changes?: MapChange,
): void {
  const adapterChange = changes?.get('mapAdapter');
  if (
    !changes ||
    !adapterChange ||
    changes.has('zoom') ||
    normalizedRendererChanges.has(changes)
  )
    return;
  normalizedRendererChanges.add(changes);
  const options = model.getOptions();
  const previous =
    typeof adapterChange.oldValue === 'string'
      ? adapterChange.oldValue
      : 'openlayers';
  const zoom = convertRendererZoom(
    options.zoom ?? 1,
    previous,
    options.mapAdapter ?? 'openlayers',
  );
  if (zoom !== (options.zoom ?? 1)) model.setOptions({ zoom });
}

mapAdapterRegistry.register('openlayers', {
  features: OPENLAYERS_FEATURES,
  async create(model) {
    const { OpenLayersAdapter } =
      await import('./adapters/openlayers/openlayersAdapter');
    return new OpenLayersAdapter(model);
  },
});

mapAdapterRegistry.register('maplibre', {
  features: MAPLIBRE_FEATURES,
  experimental: true,
  zoomOffset: 1,
  async create(model) {
    const { MapLibreAdapter } =
      await import('./adapters/maplibre/maplibreAdapter');
    return new MapLibreAdapter(model);
  },
});
