import type {
  IGeoTiffLayer,
  IGeoTiffSource,
  IGeoZarrLayer,
  IGeoZarrSource,
  IJGISLayer,
  IJGISSource,
  RGBA,
} from '@jupytergis/schema';
import * as autark from '@urban-toolkit/autk-map';
import { asArray } from 'ol/color';

import { getProj4Definition } from '@/src/features/metadata/utils/crs';

import { browserHeaders, type AutarkRasterSource } from './rasterSource';
import { type HexColor, hexColor } from './vectorLayer';

interface DatasetOptions {
  attribution: string;
  signal: AbortSignal;
}

interface DatasetFile {
  url: string;
  crs?: string;
  headers?: HeadersInit;
  noData?: number | null;
}

const factories = autark as unknown as {
  createCogTileSource?: (
    options: DatasetOptions & {
      files: DatasetFile[];
      resolveCrs?: (code: string) => string | undefined;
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

type BandExpression =
  | number
  | readonly ['band', number]
  | readonly [
      '+' | '-' | '*' | '/' | 'min' | 'max',
      BandExpression,
      BandExpression,
    ];

export interface ColorStop {
  value: number;
  color: HexColor;
}

/** Native GPU coloring for a raster layer, as Autark's \`RasterColorStyle\`. */
export interface AutarkRasterColorStyle {
  expression: BandExpression;
  gamma: number;
  sampling: 'nearest' | 'linear';
  colorMap: {
    interpolation: 'step' | 'linear';
    stops: ColorStop[];
    fallback: HexColor;
  };
}

const transparent = '#00000000' as const;

/** The largest float32 below a float32 value. */
function float32Below(value: number): number {
  const bits = new Float32Array([value]);
  const word = new Int32Array(bits.buffer);
  if (bits[0] === 0) return -1.401298464324817e-45;
  word[0] += bits[0] > 0 ? -1 : 1;
  return bits[0];
}

/**
 * The value OpenLayers samples for a zero-based band. A normalized GeoTIFF
 * source scales each band from its URL's min and max to 0-1 and clamps it.
 */
function bandValue(band: number, source: IJGISSource): BandExpression {
  const value = ['band', band] as const;
  if (source.type !== 'GeoTiffSource') return value;
  const { normalize, urls } = source.parameters as IGeoTiffSource;
  if (normalize === false) return value;
  const ranges = urls.map((url) => url as { min?: unknown; max?: unknown });
  const [{ min, max }] = ranges;
  if (
    typeof min !== 'number' ||
    typeof max !== 'number' ||
    !(max > min) ||
    ranges.some((range) => range.min !== min || range.max !== max)
  )
    throw new Error(
      'Autark requires one numeric min and max on the GeoTIFF URLs to normalize band values.',
    );
  const scaled: BandExpression = [
    '/',
    min === 0 ? value : ['-', value, min],
    max - min,
  ];
  return ['min', ['max', scaled, 0], 1];
}

/** Translate the arithmetic part of an OpenLayers raster expression. */
function olBandExpression(
  expression: unknown,
  source: IJGISSource,
): BandExpression {
  if (typeof expression === 'number' && Number.isFinite(expression))
    return expression;
  if (!Array.isArray(expression)) throw new Error();
  const [operator, ...args] = expression as [unknown, ...unknown[]];
  if (operator === 'band') {
    const band = args[0];
    if (
      args.length !== 1 ||
      !Number.isSafeInteger(band) ||
      (band as number) < 1
    )
      throw new Error();
    return bandValue((band as number) - 1, source);
  }
  const operands = args.map((arg) => olBandExpression(arg, source));
  if ((operator === '+' || operator === '*') && operands.length >= 2)
    return operands.reduce((left, right) => [operator, left, right]);
  if ((operator === '-' || operator === '/') && operands.length === 2)
    return [operator, operands[0], operands[1]];
  if (operator === 'clamp' && operands.length === 3)
    return ['min', ['max', operands[0], operands[1]], operands[2]];
  throw new Error();
}

/**
 * Translate an OpenLayers WebGL tile \`color\` of the form
 * \`['interpolate', ['linear'], input, stop, color, ...]\`. OpenLayers blends
 * nested segments, so of two equal stops the later one colors larger values;
 * the earlier one moves just below it.
 */
function olColorStyle(color: unknown, source: IJGISSource) {
  try {
    if (
      !Array.isArray(color) ||
      color[0] !== 'interpolate' ||
      JSON.stringify(color[1]) !== '["linear"]' ||
      color.length < 7 ||
      color.length % 2 !== 1
    )
      throw new Error();
    const expression = olBandExpression(color[2], source);
    const stops: ColorStop[] = [];
    for (let i = 3; i < color.length; i += 2) {
      const value = color[i];
      const output = color[i + 1];
      if (typeof value !== 'number' || !Number.isFinite(value))
        throw new Error();
      const rgba = (
        typeof output === 'string' ? asArray(output) : output
      ) as number[];
      if (
        !Array.isArray(rgba) ||
        (rgba.length !== 3 && rgba.length !== 4) ||
        !rgba.every(Number.isFinite)
      )
        throw new Error();
      const previous = stops[stops.length - 1];
      if (previous && value < previous.value) throw new Error();
      if (previous && Math.fround(value) <= Math.fround(previous.value))
        previous.value = float32Below(value);
      if (stops.length > 1 && previous.value <= stops[stops.length - 2].value)
        throw new Error();
      const [r, g, b, alpha = 1] = rgba;
      stops.push({ value, color: hexColor([r, g, b, alpha]) });
    }
    return {
      expression,
      colorMap: {
        interpolation: 'linear' as const,
        stops,
        fallback: transparent,
      },
    };
  } catch (error) {
    if (error instanceof Error && error.message) throw error;
    throw new Error(
      'Autark supports raster colors that interpolate linearly over band arithmetic.',
    );
  }
}

/**
 * Categories match exact values, as OpenLayers compares them. Each category
 * becomes a narrow step window, and the gaps between them take the fallback.
 */
function categoricalStops(
  colorStops: readonly { stop: unknown; color: RGBA }[],
  fallback: HexColor,
): ColorStop[] {
  const categories = colorStops
    .map(({ stop, color }) => ({ value: stop, color: hexColor(color) }))
    .sort((a, b) => Number(a.value) - Number(b.value));
  if (
    categories.some(
      ({ value }) => typeof value !== 'number' || !Number.isFinite(value),
    )
  )
    throw new Error('Autark requires numeric raster categories.');
  const width =
    1e-4 *
    Math.max(1, ...categories.map(({ value }) => Math.abs(value as number)));
  const stops: ColorStop[] = [];
  for (const { value, color } of categories as ColorStop[]) {
    const previous = stops[stops.length - 1];
    if (previous && value - width <= previous.value)
      throw new Error('Autark requires distinct raster categories.');
    if (!previous) stops.push({ value: value - 2 * width, color: fallback });
    stops.push({ value: value - width, color });
    stops.push({ value: value + width, color: fallback });
  }
  return stops;
}

/**
 * Translate a JupyterGIS raster style to native band sampling and color stops,
 * as OpenLayers draws it: one grammar layer that colors one band with a color
 * ramp or with categories, or, without grammar layers, a WebGL tile \`color\`.
 * Pixels without data are transparent.
 */
export function autarkRasterColorStyle(
  layer: IJGISLayer,
  source: IJGISSource,
): AutarkRasterColorStyle | undefined {
  const parameters = layer.parameters as IGeoTiffLayer | IGeoZarrLayer;
  const gamma = (parameters as IGeoZarrLayer)?.gamma ?? 1;
  const tiff =
    source.type === 'GeoTiffSource'
      ? (source.parameters as IGeoTiffSource)
      : undefined;
  const sampling = tiff?.interpolate
    ? ('linear' as const)
    : ('nearest' as const);
  const layers = parameters?.symbologyState?.layers;
  if (!Array.isArray(layers) && parameters?.color !== undefined) {
    if (gamma !== 1)
      throw new Error(
        'Autark requires a grammar color ramp to apply raster gamma.',
      );
    return { ...olColorStyle(parameters.color, source), gamma, sampling };
  }
  if (!layers?.length) {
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
    (scale?.scheme !== 'colorMap' && scale?.scheme !== 'categorical') ||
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
  if (scale.scheme === 'categorical') {
    if (tiff && tiff.normalize !== false)
      throw new Error(
        'Autark expects original GeoTIFF band values for raster categories.',
      );
    return {
      expression: ['band', band] as const,
      gamma: 1,
      sampling,
      colorMap: {
        interpolation: 'step' as const,
        stops: categoricalStops(
          scale.params.colorStops,
          hexColor(scale.params.fallback ?? [0, 0, 0, 0]),
        ),
        fallback: transparent,
      },
    };
  }
  return {
    expression: bandValue(band, source),
    gamma,
    sampling,
    colorMap: {
      interpolation: 'linear' as const,
      stops: scale.params.colorStops
        .map(({ stop, color }) => ({ value: stop, color: hexColor(color) }))
        .sort((a, b) => a.value - b.value),
      fallback: transparent,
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

/**
 * Open a raster dataset. OpenLayers reads every GeoTIFF with 0 as no data,
 * which hides the pixels whose bands are all 0; with \`styled\`, a GeoTIFF
 * colored by band values reads 0 as no data too.
 */
export async function autarkDatasetSource(
  source: IJGISSource,
  signal: AbortSignal,
  styled = false,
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
        ...(styled ? { noData: 0 } : {}),
      })),
      // Autark asks for codes its Proj4js lacks, such as EPSG:3035.
      resolveCrs: getProj4Definition,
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
