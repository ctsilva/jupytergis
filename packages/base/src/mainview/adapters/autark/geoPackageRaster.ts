import type {
  IGeoPackageRasterSource,
  IJupyterGISModel,
} from '@jupytergis/schema';

import { loadFile, type IGeoPackageRasterTable } from '@/src/tools';

import type { CustomRasterSource } from './rasterSource';

const WEB_MERCATOR_WORLD_WIDTH = 2 * Math.PI * 6378137;

export async function autarkGeoPackageRasterSource(
  params: IGeoPackageRasterSource,
  name: string,
  model: IJupyterGISModel,
): Promise<CustomRasterSource> {
  const tableMap: Record<string, IGeoPackageRasterTable> = await loadFile({
    filepath: params.path,
    type: 'GeoPackageRasterSource',
    model,
  });
  const tables = Object.entries(tableMap ?? {})
    .filter(([table]) => !params.tables || table === params.tables)
    .map(([, { gpr, tileDao }]) => {
      const { minLongitude, maxLongitude } = gpr.getWebMercatorBoundingBox();
      const extentWidth = maxLongitude - minLongitude;
      const zooms = tileDao.tileMatrices.map(({ matrix_width }) => {
        // Choose an XYZ tile at least as wide as a matrix tile. The
        // retriever can reject finer requests even for a full world matrix.
        const worldRatio =
          (WEB_MERCATOR_WORLD_WIDTH * matrix_width) / extentWidth;
        return Math.min(
          24,
          Math.max(0, Math.floor(Math.log2(worldRatio) + 1e-9)),
        );
      });
      return { gpr, minZoom: Math.min(...zooms), maxZoom: Math.max(...zooms) };
    });
  if (!tables.length) {
    throw new Error(
      params.tables
        ? `No tiles found in GeoPackage table "${params.tables}".`
        : 'The GeoPackage has no raster tile tables.',
    );
  }

  const archiveMax = Math.max(...tables.map(({ maxZoom }) => maxZoom));
  const minZoom =
    params.minZoom ?? Math.min(...tables.map(({ minZoom }) => minZoom));
  const maxZoom = Math.min(params.maxZoom ?? 24, Math.max(minZoom, archiveMax));
  const { width, height } = tables[0].gpr;
  return {
    attribution: params.attribution?.trim() || name?.trim() || 'GeoPackage',
    minZoom,
    maxZoom,
    tileSize: width === height ? width : 256,
    sampling: params.interpolate ? 'linear' : 'nearest',
    async loadTile(z, x, y, signal) {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext('2d')!;
      context.imageSmoothingEnabled = Boolean(params.interpolate);
      let hasImage = false;
      for (const table of tables) {
        signal.throwIfAborted();
        if (z < table.minZoom) continue;
        // Use a parent tile when a coarser table shares the source with finer ones.
        const sourceZoom = Math.min(z, table.maxZoom);
        const scale = 2 ** (z - sourceZoom);
        const uri: string | null = await table.gpr.getTile(
          Math.floor(x / scale),
          Math.floor(y / scale),
          sourceZoom,
        );
        signal.throwIfAborted();
        if (!uri) continue;
        const response = await fetch(uri, { signal });
        const image = await createImageBitmap(await response.blob());
        try {
          signal.throwIfAborted();
          const cropWidth = image.width / scale;
          const cropHeight = image.height / scale;
          context.drawImage(
            image,
            (x % scale) * cropWidth,
            (y % scale) * cropHeight,
            cropWidth,
            cropHeight,
            0,
            0,
            width,
            height,
          );
          hasImage = true;
        } finally {
          image.close();
        }
      }
      return hasImage ? canvas.transferToImageBitmap() : null;
    },
  };
}
