import {
  buildFeatureStoreTileUrlTemplate,
  type IFeatureStoreFeature,
  type IFeatureStoreSource,
} from '@jupytergis/schema';
import { ServerConnection } from '@jupyterlab/services';
import type { FeatureCollection, Geometry } from 'geojson';

import type { AutarkVectorTileSource } from './vectorTileSource';

export function storeOverlay(
  features: readonly IFeatureStoreFeature[],
): FeatureCollection {
  return {
    type: 'FeatureCollection',
    features: features.flatMap(({ id, geometry, props, deleted }) =>
      !deleted && geometry
        ? [
            {
              type: 'Feature',
              id,
              geometry: geometry as Geometry,
              properties: { ...props, _id: id },
            },
          ]
        : [],
    ),
  };
}

export function storeBaseline(
  params: IFeatureStoreSource,
): (AutarkVectorTileSource & { urlTemplate: string }) | undefined {
  const { storeId, baselineVersion = 0, tileUrlTemplate, attribution } = params;
  if (!storeId?.trim()) throw new Error('The feature store needs a store ID.');
  if (baselineVersion === 0) return;
  if (!Number.isSafeInteger(baselineVersion) || baselineVersion < 0) {
    throw new Error(
      'The feature store baseline version must be a nonnegative integer.',
    );
  }
  const settings = ServerConnection.makeSettings();
  const base = new URL(settings.baseUrl, window.location.href);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const template =
    tileUrlTemplate?.trim() ||
    buildFeatureStoreTileUrlTemplate(storeId, baselineVersion);
  const url = new URL(template.replace(/^\//, ''), base);
  if (
    url.origin !== base.origin ||
    !url.pathname.startsWith(base.pathname) ||
    url.username ||
    url.password
  ) {
    throw new Error(
      'Feature store tiles must be served by the Jupyter server.',
    );
  }
  url.searchParams.set('v', String(baselineVersion));
  const urlTemplate = url.href.replace(/%7B([xyz])%7D/gi, '{$1}');
  if (!['{x}', '{y}', '{z}'].every((axis) => urlTemplate.includes(axis))) {
    throw new Error(
      'The feature store tile URL requires x, y, and z placeholders.',
    );
  }
  return {
    urlTemplate,
    attribution: attribution?.trim() || 'JupyterGIS feature store',
    minZoom: 0,
    maxZoom: 24,
    credentials: 'same-origin',
    headers: settings.token
      ? { Authorization: `token ${settings.token}` }
      : undefined,
  };
}

/** Baseline operations use the PostGIS ID retained in MVT properties. */
export function storeFeatureId(
  properties: Readonly<Record<string, unknown>>,
): string | undefined {
  const id = properties.id;
  return typeof id === 'string' && id
    ? id
    : typeof id === 'number'
      ? String(id)
      : undefined;
}
