import type { IMarkerSource } from '@jupytergis/schema';
import * as autark from '@urban-toolkit/autk-map';

import type { Collection } from './vectorLayer';

export interface AutarkPointMarker {
  image: ImageBitmap;
  size: readonly [number, number];
  anchor: readonly [number, number];
}

const pointMarkerApi = autark as {
  DEFAULT_POINT_MARKER_SIZE?: readonly number[];
};
export const hasAutarkPointMarkers = Array.isArray(
  pointMarkerApi.DEFAULT_POINT_MARKER_SIZE,
);

/** Resolves a marker source to the point and attributes used for drawing and Identify. */
export function markerCollection(source: IMarkerSource): Collection {
  const coordinates = source?.feature?.coords;
  if (
    !coordinates ||
    coordinates.length !== 2 ||
    !coordinates.every(Number.isFinite)
  ) {
    throw new Error('Autark requires a marker with a longitude and latitude.');
  }
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates },
        properties: source.feature.properties ?? {},
      },
    ],
  };
}

export function markerColor(color?: string): string {
  return color && CSS.supports('color', color) ? color : '#3463a0';
}

export async function loadMarkerImage(color: string): Promise<ImageBitmap> {
  const { markerIcon } = await import('@/src/shared/icons');
  const image = new Image(128, 128);
  const svg = markerIcon.svgstr
    .replace(/\{\{COLOR\}\}/g, color)
    .replace('<svg', '<svg width="128" height="128"');
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  return (
    window.createImageBitmap as (
      source: ImageBitmapSource | HTMLImageElement,
    ) => Promise<ImageBitmap>
  )(image);
}
