import type { IImageSource, IRasterDemSource } from '@jupytergis/schema';
import { AutkMap } from '@urban-toolkit/autk-map';

import {
  AUTARK_FEATURES,
  type IMapAdapterFeatures,
} from '../../mapAdapterFeatures';
import { AutarkGeometryEditor } from './drawTool';
import { hasAutarkPointMarkers } from './markerSource';
import {
  hasAutarkCog,
  hasAutarkGeoZarr,
  unsupportedAutarkDataset,
} from './rasterDataset';
import {
  hasAutarkHillshadeSource,
  hasAutarkWmsSource,
  unsupportedAutarkRaster,
  xyzTemplate,
} from './rasterSource';
import { stacRasterSource } from './stacSource';
import { constantVectorStyle } from './vectorLayer';
import { unsupportedAutarkVectorTiles } from './vectorTileSource';

export function isAutarkVectorSource(
  type: string | undefined,
): type is
  | 'GeoJSONSource'
  | 'ShapefileSource'
  | 'GeoParquetSource'
  | 'PolygonSource'
  | 'GeoPackageVectorSource' {
  return (
    type === 'GeoJSONSource' ||
    type === 'ShapefileSource' ||
    type === 'GeoParquetSource' ||
    type === 'PolygonSource' ||
    type === 'GeoPackageVectorSource'
  );
}

export const hasAutarkImage = 'loadImage' in AutkMap.prototype;
const hasTerrain =
  'removeTerrain' in AutkMap.prototype && 'getResolution' in AutkMap.prototype;
const hasVectorTiles = 'loadVectorTiles' in AutkMap.prototype;
const hasFeatureStyles = 'setLayerLabels' in AutkMap.prototype;
export const autarkProjectionCodes: readonly string[] = [
  'EPSG:3857',
  'EPSG:3395',
];

export const autarkFeatures: IMapAdapterFeatures = {
  ...AUTARK_FEATURES,
  sources: {
    ...AUTARK_FEATURES.sources,
    ShapefileSource: true,
    GeoParquetSource: true,
    GeoPackageVectorSource: true,
    PolygonSource: hasFeatureStyles,
    WmsTileSource: hasAutarkWmsSource,
    ImageSource: hasAutarkImage,
    RasterDemSource: hasTerrain || hasAutarkHillshadeSource,
    VectorTileSource: hasVectorTiles,
    MarkerSource: hasAutarkPointMarkers,
    GeoTiffSource: hasAutarkCog,
    GeoZarrSource: hasAutarkGeoZarr,
  },
  layers: {
    ...AUTARK_FEATURES.layers,
    // Older JupyterGIS projects store WMS layers under this layer type.
    GeoTiffLayer: hasAutarkWmsSource || hasAutarkCog,
    GeoZarrLayer: hasAutarkGeoZarr,
    PolygonLayer: hasFeatureStyles,
    ImageLayer: hasAutarkImage,
    StacLayer: hasAutarkImage || hasAutarkCog,
    HillshadeLayer: hasAutarkHillshadeSource,
    TerrainLayer: hasTerrain,
    VectorTileLayer: hasVectorTiles,
    StorySegmentLayer: hasAutarkPointMarkers,
  },
  geolocation: hasAutarkPointMarkers,
  drawTool: Boolean(AutarkGeometryEditor),
  storyMaps: hasAutarkPointMarkers,
  layerComparison: 'setLayerClips' in AutkMap.prototype,
  zoomRangeSymbology: 'setFeatureSkipped' in AutkMap.prototype,
  customProjections: 'getView' in AutkMap.prototype,
  projectionCodes: autarkProjectionCodes,
  unsupportedReason(layer, source) {
    if (layer.type === 'StacLayer') {
      if (!stacRasterSource(layer, hasAutarkImage))
        return 'Autark requires a STAC GeoTIFF asset or a display image with geographic bounds.';
      return;
    }
    if (layer.type === 'PolygonLayer' && source?.type !== 'PolygonSource')
      return 'Autark requires a polygon record source for a polygon layer.';
    if (layer.type === 'PolygonLayer' && layer.parameters?.extruded)
      return 'Autark supports flat polygon record layers.';
    if (layer.type === 'VectorTileLayer')
      return unsupportedAutarkVectorTiles(layer, source);
    if (
      layer.type === 'StorySegmentLayer' ||
      (layer.type === 'VectorLayer' && source?.type === 'MarkerSource')
    )
      return;
    if (layer.type === 'TerrainLayer' || layer.type === 'HillshadeLayer') {
      if (source?.type !== 'RasterDemSource')
        return 'Autark requires a raster DEM source for terrain and hillshade.';
      const url = xyzTemplate(source.parameters as IRasterDemSource);
      if (
        !/^(https?:\/\/|\/(?!\/))/i.test(url) ||
        !['{z}', '{x}', '{y}'].every((token) => url.includes(token))
      )
        return 'Autark requires an XYZ URL for a raster DEM source.';
      return;
    }
    if (layer.type === 'ImageLayer') {
      if (source?.type !== 'ImageSource')
        return 'Autark requires an image source for an image layer.';
      const parameters = source.parameters as IImageSource;
      if (!parameters?.path || parameters.coordinates?.length !== 4)
        return 'Autark requires an image path and four longitude and latitude corners.';
      return;
    }
    if (source?.type === 'GeoTiffSource' || source?.type === 'GeoZarrSource')
      return unsupportedAutarkDataset(layer, source);
    if (layer.type === 'RasterLayer' || layer.type === 'GeoTiffLayer')
      return unsupportedAutarkRaster(layer, source);
    if (!isAutarkVectorSource(source?.type)) {
      return 'Autark requires a GeoJSON, shapefile, GeoParquet, vector GeoPackage, or polygon record source.';
    }
    const style = constantVectorStyle(layer);
    if ('reason' in style) return style.reason;
    if (
      !hasFeatureStyles &&
      (style.guard ||
        style.minZoom !== undefined ||
        style.maxZoom !== undefined ||
        [...style.mappings].some(
          ([channel, entries]) =>
            channel.startsWith('text-') ||
            entries.some(
              ({ guard, scale }) =>
                guard ||
                (scale.scheme !== 'constant_rgba' &&
                  scale.scheme !== 'constant_num'),
            ),
        ))
    ) {
      return 'This Autark version requires constant vector styles.';
    }
  },
};
