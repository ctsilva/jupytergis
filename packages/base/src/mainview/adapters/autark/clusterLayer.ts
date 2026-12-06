import type { IGrammarSymbologyState, IJGISLayer } from '@jupytergis/schema';
import * as autark from '@urban-toolkit/autk-map';
import type { AutkMap } from '@urban-toolkit/autk-map';
import type { FeatureCollection, Point } from 'geojson';

import {
  constantVectorStyle,
  geometryStyle,
  type Collection,
} from './vectorLayer';

interface ClusterLayer {
  getMemberIndices(featureIndex: number): readonly number[];
  setSelection(sourceIndices: readonly number[]): void;
  destroy(): void;
}

// The published SDK used by older installations does not export the cluster layer.
export const AutarkPointClusterLayer = (
  autark as unknown as {
    PointClusterLayer?: new (
      map: AutkMap,
      id: string,
      collection: FeatureCollection<Point>,
      options: { radius: number; pointSize: number; clusterSize: number },
    ) => ClusterLayer;
  }
).PointClusterLayer;

export function clusterPlan(layer: IJGISLayer) {
  const grammar = layer.parameters?.symbologyState as
    | IGrammarSymbologyState
    | undefined;
  const layers = grammar?.layers ?? [];
  const transforms = layers.flatMap(({ preprocess }) => preprocess ?? []);
  const cluster = transforms.find((transform) => transform.type === 'cluster');
  if (!cluster) return;
  if (!AutarkPointClusterLayer)
    return { reason: 'This Autark version does not support point clustering.' };
  if (
    layer.type !== 'VectorLayer' ||
    layers.length !== 1 ||
    transforms.length !== 1 ||
    !Number.isFinite(cluster.radius) ||
    cluster.radius < 1
  ) {
    return {
      reason:
        'Autark requires one cluster transform with a positive radius on a point vector layer.',
    };
  }
  const [pipeline] = layers;
  const style = constantVectorStyle({
    ...layer,
    parameters: {
      ...layer.parameters,
      symbologyState: { layers: [{ ...pipeline, preprocess: [] }] },
    },
  });
  if ('reason' in style) return style;
  if (
    style.guard ||
    [...style.mappings].some(
      ([channel, mappings]) =>
        ![
          'circle-fill-color',
          'circle-stroke-color',
          'circle-radius',
          'circle-stroke-width',
        ].includes(channel) ||
        mappings.some(
          ({ guard, scale }) =>
            guard ||
            (scale.scheme !== 'constant_rgba' &&
              scale.scheme !== 'constant_num'),
        ),
    )
  ) {
    return {
      reason:
        'Autark clustering supports unconditional point symbol styles and cluster count labels.',
    };
  }
  const pointSize = style.sizes.get('circle-radius') ?? 12;
  style.sizes.set('circle-radius', pointSize);
  const geometry = geometryStyle('points', style);
  if ('reason' in geometry) return geometry;
  return {
    type: 'cluster' as const,
    radius: cluster.radius,
    pointSize,
    clusterSize: Math.max(pointSize, 27),
    renderInfo: {
      ...geometry.renderInfo,
      ...(!style.hasRule
        ? { color: { r: 37, g: 93, b: 168, alpha: 1 }, fillOpacity: 1 }
        : {}),
    },
  };
}

export function pointCollection(
  collection: Collection,
  sourceIndices: readonly number[],
  skipped: ReadonlySet<number>,
) {
  const features: FeatureCollection<Point>['features'] = [];
  const indices: number[] = [];
  for (const [local, feature] of collection.features.entries()) {
    if (skipped.has(local)) continue;
    const geometry = feature.geometry;
    if (geometry?.type !== 'Point' && geometry?.type !== 'MultiPoint') {
      throw new Error('Autark requires point or multipoint features.');
    }
    const points =
      geometry.type === 'Point' ? [geometry.coordinates] : geometry.coordinates;
    for (const coordinates of points) {
      features.push({ ...feature, geometry: { type: 'Point', coordinates } });
      indices.push(sourceIndices[local]);
    }
  }
  return {
    collection: {
      type: 'FeatureCollection',
      features,
    } as FeatureCollection<Point>,
    sourceIndices: indices,
  };
}
