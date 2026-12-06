import type {
  IGeoTiffLayer,
  IGeoTiffSource,
  IGeoZarrLayer,
  IGeoZarrSource,
  IJGISLayer,
  IJGISSource,
} from '@jupytergis/schema';
import * as autark from '@urban-toolkit/autk-map';

import { browserHeaders, type AutarkRasterSource } from './rasterSource';
import { hexColor } from './vectorLayer';

interface DatasetOptions {
  attribution: string;
  signal: AbortSignal;
}

interface DatasetFile {
  url: string;
  crs?: string;
  headers?: HeadersInit;
}

const factories = autark as unknown as {
  createCogTileSource?: (
    options: DatasetOptions & {
      files: DatasetFile[];
    },
  ) => Promise<AutarkRasterSource>;
  createGeoZarrTileSource?: (
    options: DatasetOptions &
      DatasetFile & {
        bands: string[];
      },
  ) => Promise<AutarkRasterSource>;
};
export const hasAutarkCog = typeof factories.createCogTileSource === 'function';
export const hasAutarkGeoZarr =
  typeof factories.createGeoZarrTileSource === 'function';

const HTTP_URL = /^(https?:\/\/|\/(?!\/))/i;

/** Translate single-band classified JupyterGIS rasters to native band sampling and color stops. */
export function autarkRasterColorStyle(layer: IJGISLayer, source: IJGISSource) {
  const parameters = layer.parameters as IGeoTiffLayer | IGeoZarrLayer;
  if (parameters?.color !== undefined)
    throw new Error(
      'Autark requires a grammar color ramp for styled raster datasets.',
    );
  const gamma = (parameters as IGeoZarrLayer)?.gamma ?? 1;
  const layers = parameters?.symbologyState?.layers ?? [];
  if (!layers.length) {
    if (gamma !== 1)
      throw new Error(
        'Autark requires a single-band color ramp to apply raster gamma.',
      );
    return;
  }
  const rules = layers[0].rules;
  const rule = rules?.[0];
  const mapping = rule?.mappings?.[0];
  const scale = mapping?.scale;
  const field = mapping?.fields?.[0] ?? rule?.fields?.[0] ?? '';
  if (
    layers.length !== 1 ||
    rules?.length !== 1 ||
    rule?.mappings.length !== 1 ||
    rule.when?.length ||
    layers[0].when?.length ||
    layers[0].preprocess?.length ||
    !mapping?.encodings.some(
      (value) => value === 'pixel-color' || value === 'pixel-rgb',
    ) ||
    scale?.scheme !== 'colorMap' ||
    !scale.params.colorStops?.length
  )
    throw new Error(
      'Autark supports one numeric raster band with explicit color stops.',
    );

  const match = /^band_(\d+)$/.exec(field);
  const band = match
    ? Number(match[1]) - 1
    : (source.parameters as IGeoZarrSource).bands?.indexOf(field);
  if (band === undefined || !Number.isSafeInteger(band) || band < 0)
    throw new Error(
      'Autark requires a band name or a band number for the raster color ramp.',
    );
  const tiff =
    source.type === 'GeoTiffSource'
      ? (source.parameters as IGeoTiffSource)
      : undefined;
  if (tiff && tiff.normalize !== false)
    throw new Error(
      'Autark expects original GeoTIFF band values for explicit raster stops.',
    );
  return {
    expression: ['band', band] as const,
    gamma,
    sampling: tiff?.interpolate ? ('linear' as const) : ('nearest' as const),
    colorMap: {
      interpolation: 'linear' as const,
      stops: scale.params.colorStops
        .map(({ stop, color }) => ({ value: stop, color: hexColor(color) }))
        .sort((a, b) => a.value - b.value),
      fallback: hexColor(scale.params.fallback ?? [0, 0, 0, 0]),
    },
  };
}

export function unsupportedAutarkDataset(
  layer: IJGISLayer,
  source: IJGISSource,
): string | undefined {
  if (source.type === 'GeoTiffSource') {
    const { urls } = source.parameters as IGeoTiffSource;
    if (
      !hasAutarkCog ||
      layer.type !== 'GeoTiffLayer' ||
      !urls?.length ||
      urls.some(({ url }) => !url || !HTTP_URL.test(url))
    ) {
      return 'Autark requires HTTP URLs for cloud-optimized GeoTIFF files.';
    }
  } else {
    const { url, bands } = source.parameters as IGeoZarrSource;
    if (
      !hasAutarkGeoZarr ||
      layer.type !== 'GeoZarrLayer' ||
      !HTTP_URL.test(url) ||
      !bands?.length
    ) {
      return 'Autark requires an HTTP GeoZarr URL and named bands.';
    }
  }
  try {
    autarkRasterColorStyle(layer, source);
  } catch (error) {
    return (error as Error).message;
  }
}

export async function autarkDatasetSource(
  source: IJGISSource,
  signal: AbortSignal,
): Promise<AutarkRasterSource> {
  const attribution = source.name?.trim() || 'Raster dataset';
  if (source.type === 'GeoTiffSource' && factories.createCogTileSource) {
    const parameters = source.parameters as IGeoTiffSource;
    return factories.createCogTileSource({
      attribution,
      files: parameters.urls.map(({ url }) => ({
        url: url!,
        crs: parameters.projection?.trim() || undefined,
        headers: browserHeaders(parameters.httpHeaders),
      })),
      signal,
    });
  }
  if (source.type === 'GeoZarrSource' && factories.createGeoZarrTileSource) {
    const parameters = source.parameters as IGeoZarrSource;
    return factories.createGeoZarrTileSource({
      attribution,
      url: parameters.url,
      bands: parameters.bands!,
      headers: browserHeaders(parameters.httpHeaders),
      signal,
    });
  }
  throw new Error('This Autark version cannot load the raster dataset.');
}
