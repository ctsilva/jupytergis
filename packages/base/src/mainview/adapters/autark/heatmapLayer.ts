import type { IGrammarSymbologyState, IJGISLayer } from '@jupytergis/schema';
import { AutkMap } from '@urban-toolkit/autk-map';
import type { FeatureCollection, Point } from 'geojson';
import { asArray } from 'ol/color';

import {
  DEFAULT_HEATMAP_GRADIENT,
  extractHeatmapGradient,
} from '../../../features/layers/symbology/heatmapGradient';
import { constantVectorStyle } from './vectorLayer';
import { splitLayerGuard } from './vectorPredicates';

export interface AutarkHeatmapOptions {
  collection: FeatureCollection<Point>;
  radius: number;
  blur: number;
  weightProperty?: string;
  gradient: Array<[number, number, number, number]>;
  opacity: number;
}

export const hasAutarkHeatmap = 'loadHeatmap' in AutkMap.prototype;

export function heatmapPlan(layer: IJGISLayer) {
  const grammar = layer.parameters?.symbologyState as
    | IGrammarSymbologyState
    | undefined;
  const layers = grammar?.layers ?? [];
  const transforms = layers.flatMap(({ preprocess }) => preprocess ?? []);
  const heatmap = transforms.find((transform) => transform.type === 'kde');
  if (!heatmap) return;
  if (!hasAutarkHeatmap) {
    return { reason: 'This Autark version does not support heatmaps.' };
  }
  const { radius, blur, weightField } = heatmap;
  if (
    layer.type !== 'VectorLayer' ||
    layers.length > 2 ||
    transforms.length !== 1 ||
    !Number.isFinite(radius) ||
    radius < 1 ||
    !Number.isFinite(blur) ||
    blur < 0
  ) {
    return {
      reason:
        'Autark requires one KDE transform with a positive radius and allows one companion point style.',
    };
  }
  const index = layers.findIndex(({ preprocess }) =>
    preprocess?.includes(heatmap),
  );
  const { rules } = layers[index];
  const { guard, minZoom, maxZoom } = splitLayerGuard(layers[index]);
  if (
    guard?.usesZoom ||
    rules.some(
      (rule) =>
        rule.when?.length ||
        rule.mappings.some(({ encodings, scale }) =>
          encodings.some((encoding) =>
            encoding === 'pixel-alpha'
              ? scale.scheme !== 'constant_num'
              : !encoding.startsWith('pixel-') || scale.scheme !== 'colorMap',
          ),
        ),
    )
  ) {
    return {
      reason: 'Autark heatmaps support an unconditional density color ramp.',
    };
  }
  const mappings = rules.flatMap((rule) => rule.mappings);
  const alpha = mappings.find(({ encodings }) =>
    encodings.includes('pixel-alpha'),
  )?.scale;
  const opacityFactor =
    alpha?.scheme === 'constant_num' ? alpha.params.value : 1;
  if (
    !Number.isFinite(opacityFactor) ||
    opacityFactor < 0 ||
    opacityFactor > 1
  ) {
    return {
      reason: 'Autark requires a heatmap style opacity between zero and one.',
    };
  }
  const colors = extractHeatmapGradient(rules) ?? DEFAULT_HEATMAP_GRADIENT;
  const companion =
    layers.length === 2
      ? {
          ...layer,
          parameters: {
            ...layer.parameters,
            symbologyState: { layers: [layers[1 - index]] },
          },
        }
      : undefined;
  if (companion && 'reason' in constantVectorStyle(companion)) {
    return { reason: 'The companion point style is not supported by Autark.' };
  }
  try {
    const gradient = colors.map((color): [number, number, number, number] => {
      const [red, green, blue, alpha] = asArray(color);
      return [red / 255, green / 255, blue / 255, alpha];
    });
    return {
      type: 'heatmap' as const,
      index,
      companion,
      radius,
      blur,
      weightProperty: weightField,
      gradient,
      opacityFactor,
      opacity: (layer.parameters?.opacity ?? 1) * opacityFactor,
      guard,
      minZoom,
      maxZoom,
    };
  } catch {
    return { reason: 'Autark requires valid heatmap gradient colors.' };
  }
}
