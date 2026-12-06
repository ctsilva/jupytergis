import type {
  IJGISLayer,
  IJGISSource,
  IRasterDemSource,
  IRasterSource,
  IWmsTileSource,
} from '@jupytergis/schema';
import * as autark from '@urban-toolkit/autk-map';
import type { TerrainTileSource, TileSource } from '@urban-toolkit/autk-map';

type ResolveTileUrl = (url: string, httpHeaders?: string) => Promise<string>;
type TileSourceBounds = readonly [number, number, number, number];

interface IRasterTileCommon {
  minZoom?: number;
  maxZoom?: number;
  bounds?: TileSourceBounds;
  attribution: TileSource['attribution'];
}

interface ITileRequestOptions extends IRasterTileCommon {
  url: string;
  headers?: HeadersInit;
}

interface IWmsTileOptions extends ITileRequestOptions {
  layers: string;
  version: '1.1.1' | '1.3.0';
  crs: 'EPSG:3857' | 'EPSG:4326';
  params?: Readonly<Record<string, string | number | boolean>>;
  styles?: string;
  format?: string;
  transparent?: boolean;
  resolveUrl?: (urlTemplate: string) => Promise<string>;
}

export interface AutarkRawTileSamples {
  width: number;
  height: number;
  bands: readonly Float32Array[];
  crs: string;
  noData?: number;
}

export type CustomRasterSource = IRasterTileCommon & {
  tileSize?: number;
  sampling?: 'nearest' | 'linear';
  loadTile(
    z: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ): Promise<
    | ImageBitmap
    | {
        image: ImageBitmap;
        raw?: AutarkRawTileSamples;
      }
    | null
  >;
  loadRawTile?(
    z: number,
    x: number,
    y: number,
    signal: AbortSignal,
  ): Promise<AutarkRawTileSamples | null>;
};

export type AutarkRasterSource =
  | (TileSource & Omit<ITileRequestOptions, 'url'>)
  | CustomRasterSource;

// The adapter can also boot with Autark versions shipped before custom tile loaders.
const rasterFactories = autark as unknown as {
  createWmsTileSource?: (options: IWmsTileOptions) => CustomRasterSource;
  createPmtilesRasterSource?: (
    options: ITileRequestOptions,
  ) => Promise<CustomRasterSource>;
  createHillshadeTileSource?: (options: {
    source: TerrainTileSource;
    shadowColor?: string;
  }) => CustomRasterSource;
};

export const hasAutarkWmsSource =
  typeof rasterFactories.createWmsTileSource === 'function';
export const hasAutarkHillshadeSource =
  typeof rasterFactories.createHillshadeTileSource === 'function';

const HTTP_URL = /^(https?:\/\/|\/(?!\/))/i;
type XyzParameters = Pick<IRasterSource, 'url' | 'urlParameters'> &
  Partial<Pick<IRasterSource, 'minZoom' | 'maxZoom'>>;

function isPmtiles(url: string): boolean {
  return /\.pmtiles(?:$|[?#])/i.test(url);
}

/** Translate named JupyterGIS parameters before the map expands tile coordinates. */
export function xyzTemplate(source?: XyzParameters): string {
  if (typeof source?.url !== 'string') return '';
  const parameters = source.urlParameters ?? {};
  return source.url.replace(/\{([^{}]+)\}/g, (token, key: string) => {
    if (key === 'min_zoom' && source.minZoom !== undefined)
      return String(source.minZoom);
    if (key === 'max_zoom' && source.maxZoom !== undefined)
      return String(source.maxZoom);
    return Object.prototype.hasOwnProperty.call(parameters, key)
      ? parameters[key]
      : token;
  });
}

/** Documents use the Terrarium encoding for their elevation sources. */
export async function autarkTerrainSource(
  source: IJGISSource,
  resolveUrl: ResolveTileUrl,
): Promise<TerrainTileSource> {
  if (source.type !== 'RasterDemSource') {
    throw new Error(
      'Autark requires a Terrarium raster DEM source for elevation.',
    );
  }
  const params = source.parameters as IRasterDemSource;
  const template = xyzTemplate(params);
  if (
    !template ||
    !HTTP_URL.test(template) ||
    !['{z}', '{x}', '{y}'].every((token) => template.includes(token))
  ) {
    throw new Error(
      'Autark requires an XYZ URL with tile coordinates for elevation.',
    );
  }
  const urlTemplate = await resolveUrl(template, params.httpHeaders);
  const isAwsTerrarium =
    /^(https:\/\/)?(?:s3\.amazonaws\.com\/elevation-tiles-prod|elevation-tiles-prod\.s3\.amazonaws\.com)\/terrarium\//i.test(
      template,
    );
  return {
    urlTemplate,
    encoding: 'terrarium',
    attribution:
      params.attribution?.trim() || source.name?.trim() || 'Elevation provider',
    maxZoom: isAwsTerrarium ? 15 : 19,
    ...(urlTemplate === template
      ? { headers: browserHeaders(params.httpHeaders) }
      : {}),
  };
}

export async function autarkHillshadeSource(
  source: IJGISSource,
  resolveUrl: ResolveTileUrl,
  shadowColor?: string,
): Promise<AutarkRasterSource> {
  const { createHillshadeTileSource } = rasterFactories;
  if (!createHillshadeTileSource)
    throw new Error('This Autark version cannot load hillshade tiles.');
  return createHillshadeTileSource({
    source: await autarkTerrainSource(source, resolveUrl),
    shadowColor,
  });
}

export function unsupportedAutarkRaster(
  layer: IJGISLayer,
  source?: IJGISSource,
): string | undefined {
  if (source?.type === 'WmsTileSource') {
    if (!hasAutarkWmsSource)
      return 'This Autark version requires an XYZ URL for raster layers.';
    const params = source.parameters as IWmsTileSource;
    if (
      (layer.type === 'RasterLayer' || layer.type === 'GeoTiffLayer') &&
      HTTP_URL.test(params?.url) &&
      params.params?.layers?.trim()
    )
      return;
    return 'Autark requires an HTTP WMS URL and a layer name.';
  }
  if (layer.type !== 'RasterLayer' || source?.type !== 'RasterSource') {
    return 'Autark requires an XYZ, WMS, or PMTiles raster source for this layer.';
  }
  const params = source.parameters as IRasterSource;
  const url = xyzTemplate(params);
  const archive = isPmtiles(url);
  if (
    !HTTP_URL.test(url) ||
    (archive && !rasterFactories.createPmtilesRasterSource) ||
    (!archive &&
      (!url.includes('{z}') ||
        !url.includes('{x}') ||
        (!url.includes('{y}') && !url.includes('{reverseY}')) ||
        /\{(?!(?:z|x|y|reverseY)\})[^}]*\}/.test(url)))
  ) {
    return 'Autark requires an XYZ URL with tile coordinates or a supported PMTiles archive.';
  }
  try {
    rasterBounds(params.bounds);
  } catch (error) {
    return (error as Error).message;
  }
  return undefined;
}

export async function autarkTileSource(
  source: IJGISSource,
  resolveUrl: ResolveTileUrl,
): Promise<AutarkRasterSource> {
  if (source.type === 'WmsTileSource') {
    const { createWmsTileSource } = rasterFactories;
    if (!createWmsTileSource)
      throw new Error('This Autark version cannot load WMS sources.');
    const params = source.parameters as IWmsTileSource;
    return createWmsTileSource(wmsOptions(params, source.name, resolveUrl));
  }

  const params = source.parameters as IRasterSource;
  const url = xyzTemplate(params);
  const attribution =
    params.attribution?.trim() ||
    params.provider?.trim() ||
    source.name?.trim() ||
    'Custom tile source';
  const sourceOptions = {
    minZoom: params.minZoom,
    maxZoom: params.maxZoom,
    bounds: rasterBounds(params.bounds),
    attribution,
  };
  if (isPmtiles(url)) {
    const { createPmtilesRasterSource } = rasterFactories;
    if (!createPmtilesRasterSource)
      throw new Error(
        'This Autark version cannot load PMTiles raster archives.',
      );
    return createPmtilesRasterSource({
      ...sourceOptions,
      url,
      headers: browserHeaders(params.httpHeaders),
    });
  }

  const urlTemplate = await resolveUrl(url, params.httpHeaders);
  return {
    ...sourceOptions,
    urlTemplate,
    ...(urlTemplate === url
      ? { headers: browserHeaders(params.httpHeaders) }
      : {}),
  };
}

/** Raster provider bounds use Leaflet's southwest / northeast latitude-longitude pairs. */
function rasterBounds(bounds?: number[][]): TileSourceBounds | undefined {
  if (!bounds?.length) return;
  if (
    bounds.length !== 2 ||
    !bounds.every((point) => point.length === 2 && point.every(Number.isFinite))
  ) {
    throw new Error(
      'Raster source bounds must contain southwest and northeast coordinate pairs.',
    );
  }
  const [[south, west], [north, east]] = bounds;
  if (
    south < -90 ||
    north > 90 ||
    south >= north ||
    Math.abs(west) > 180 ||
    Math.abs(east) > 180 ||
    west === east ||
    (west === 180 && east === -180)
  ) {
    throw new Error(
      'Raster source bounds must define a nonempty geographic extent.',
    );
  }
  return [west, south, east, north];
}

function wmsOptions(
  source: IWmsTileSource,
  name: string,
  resolveUrl: ResolveTileUrl,
): IWmsTileOptions {
  const params: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(source.params)) {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      params[key.toUpperCase()] = value;
    }
  }
  const urlParams = new URLSearchParams(
    source.url.split('?')[1]?.split('#')[0],
  );
  for (const [key, value] of urlParams) params[key.toUpperCase()] ??= value;
  const version = String(params.VERSION ?? '1.3.0');
  const crs = String(params.CRS ?? params.SRS ?? 'EPSG:3857').toUpperCase();
  if (version !== '1.1.1' && version !== '1.3.0') {
    throw new Error('Autark supports WMS versions 1.1.1 and 1.3.0.');
  }
  if (crs !== 'EPSG:4326' && crs !== 'EPSG:3857') {
    throw new Error('Autark supports EPSG:3857 and EPSG:4326 WMS sources.');
  }
  return {
    url: source.url,
    layers: source.params.layers,
    version,
    crs,
    params,
    styles: typeof params.STYLES === 'string' ? params.STYLES : undefined,
    format: typeof params.FORMAT === 'string' ? params.FORMAT : undefined,
    transparent:
      params.TRANSPARENT === undefined
        ? undefined
        : String(params.TRANSPARENT).toLowerCase() === 'true',
    attribution: source.attribution?.trim() || name?.trim() || 'WMS provider',
    resolveUrl: (url) => resolveUrl(url, source.httpHeaders),
  };
}

export function browserHeaders(headers: unknown): Headers | undefined {
  if (!headers) return;
  let values: unknown;
  try {
    values = typeof headers === 'string' ? JSON.parse(headers) : headers;
  } catch {
    throw new Error(
      'Raster HTTP headers must be a JSON object of header names and values.',
    );
  }
  if (
    !values ||
    typeof values !== 'object' ||
    Array.isArray(values) ||
    Object.values(values).some((value) => typeof value !== 'string')
  ) {
    throw new Error('Raster HTTP headers must contain string values.');
  }
  return new Headers(values as Record<string, string>);
}
