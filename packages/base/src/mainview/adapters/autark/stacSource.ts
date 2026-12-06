import type { IJGISLayer, IJGISSource } from '@jupytergis/schema';

import { hasAutarkCog } from './rasterDataset';

interface StacAsset {
  href?: string;
  type?: string;
  roles?: string[];
}

interface StacItem {
  assets?: Record<string, StacAsset>;
  bbox?: number[];
  links?: { rel: string; href: string }[];
}

const httpUrl = /^https?:\/\//i;

export function stacBounds(layer: IJGISLayer) {
  const bounds = (layer.parameters?.data as StacItem | undefined)?.bbox;
  if (
    !Array.isArray(bounds) ||
    (bounds.length !== 4 && bounds.length !== 6) ||
    !bounds.every(Number.isFinite)
  )
    return;
  const [west, south] = bounds;
  const [east, north] = bounds.slice(bounds.length / 2);
  if (
    west < -180 ||
    east > 180 ||
    south < -90 ||
    north > 90 ||
    west >= east ||
    south >= north
  )
    return;
  return { west, south, east, north };
}

/** Converts one display or data asset using the existing raster source loaders. */
export function stacRasterSource(
  layer: IJGISLayer,
  hasImage: boolean,
): IJGISSource | undefined {
  const item = layer.parameters?.data as StacItem | undefined;
  const base = Array.isArray(item?.links)
    ? item.links.find((link) => link?.rel === 'self' && httpUrl.test(link.href))
        ?.href
    : undefined;
  const extent = stacBounds(layer);
  const candidates = Object.values(item?.assets ?? {}).flatMap((asset) => {
    if (typeof asset?.href !== 'string' || !asset.href.trim()) return [];
    const roles = Array.isArray(asset.roles) ? asset.roles : [];
    if (roles.includes('thumbnail') || roles.includes('overview')) return [];
    let url: URL;
    try {
      url = base
        ? new URL(asset.href, base)
        : httpUrl.test(asset.href)
          ? new URL(asset.href)
          : new URL(asset.href, window.location.origin);
    } catch {
      return [];
    }
    if (
      !httpUrl.test(url.href) ||
      (!base && !httpUrl.test(asset.href) && !/^\/(?!\/)/.test(asset.href))
    )
      return [];
    const type =
      typeof asset.type === 'string'
        ? asset.type.split(';')[0].trim().toLowerCase()
        : undefined;
    const tiff =
      type === 'image/tiff' ||
      type === 'image/geotiff' ||
      type === 'application/geotiff' ||
      (!type && /\.tiff?$/i.test(url.pathname));
    const image =
      type === 'image/png' ||
      type === 'image/jpeg' ||
      type === 'image/webp' ||
      (!type && /\.(png|jpe?g|webp)$/i.test(url.pathname));
    if ((!tiff || !hasAutarkCog) && (!image || !hasImage || !extent)) return [];
    return [
      {
        url: url.href,
        tiff,
        priority: roles.includes('visual') ? 0 : tiff ? 1 : 2,
      },
    ];
  });
  const asset = candidates.sort((a, b) => a.priority - b.priority)[0];
  if (!asset) return;
  if (asset.tiff) {
    return {
      type: 'GeoTiffSource',
      name: layer.name,
      parameters: { urls: [{ url: asset.url }], normalize: false },
    };
  }
  const { west, south, east, north } = extent!;
  return {
    type: 'ImageSource',
    name: layer.name,
    parameters: {
      path: asset.url,
      coordinates: [
        [west, north],
        [east, north],
        [east, south],
        [west, south],
      ],
    },
  };
}
