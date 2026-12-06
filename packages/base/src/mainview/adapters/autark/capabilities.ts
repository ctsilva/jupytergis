import type {
  IFeatureStoreSource,
  IGeoPackageRasterSource,
  IImageSource,
  IJGISLayer,
  IOpenEOTileSource,
  IRasterDemSource,
} from '@jupytergis/schema';
import { AutkMap } from '@urban-toolkit/autk-map';

import {
  AUTARK_FEATURES,
  type IMapAdapterFeatures,
} from '../../mapAdapterFeatures';
import { AutarkPointClusterLayer, clusterPlan } from './clusterLayer';
import { AutarkGeometryEditor } from './drawTool';
import { storeBaseline } from './featureStore';
import { hasAutarkHeatmap, heatmapPlan } from './heatmapLayer';
import { hasAutarkPointMarkers } from './markerSource';
import { hasOpenEOCoordinates } from './openEO';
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
import {
  autarkVectorTilePlans,
  unsupportedAutarkVectorTiles,
} from './vectorTileSource';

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

/**
 * GeoJSON layers and extruded polygon layers follow Deck.gl, which raises
 * polygons by the elevation encoding and outlines them only with a wireframe.
 */
export function usesDeckGeoJson(layer: IJGISLayer): boolean {
  return (
    layer.type === 'GeoJsonLayer' ||
    (layer.type === 'PolygonLayer' && Boolean(layer.parameters?.extruded))
  );
}

export const hasAutarkImage = 'loadImage' in AutkMap.prototype;
const hasTerrain =
  'removeTerrain' in AutkMap.prototype && 'getResolution' in AutkMap.prototype;
const hasVectorTiles = 'loadVectorTiles' in AutkMap.prototype;
const hasFeatureStores =
  hasVectorTiles &&
  Boolean(AutarkGeometryEditor) &&
  'setVectorTileFeatureOverrides' in AutkMap.prototype;
const hasFeatureStyles = 'setLayerLabels' in AutkMap.prototype;
const hasOpenEO =
  hasAutarkWmsSource && 'identifyRasterTile' in AutkMap.prototype;
const hasGeoPackageRaster =
  'supportsRasterTileSampling' in AutkMap &&
  AutkMap.supportsRasterTileSampling === true;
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
    GeoPackageRasterSource: hasGeoPackageRaster,
    PolygonSource: hasFeatureStyles,
    WmsTileSource: hasAutarkWmsSource,
    ImageSource: hasAutarkImage,
    RasterDemSource: hasTerrain || hasAutarkHillshadeSource,
    VectorTileSource: hasVectorTiles,
    FeatureStoreSource: hasFeatureStores,
    MarkerSource: hasAutarkPointMarkers,
    GeoTiffSource: hasAutarkCog,
    GeoZarrSource: hasAutarkGeoZarr,
    OpenEOTileSource: hasOpenEO,
  },
  layers: {
    ...AUTARK_FEATURES.layers,
    // Older JupyterGIS projects store WMS layers under this layer type.
    GeoTiffLayer: hasAutarkWmsSource || hasAutarkCog,
    GeoZarrLayer: hasAutarkGeoZarr,
    OpenEOTileLayer: hasOpenEO,
    PolygonLayer: hasFeatureStyles,
    GeoJsonLayer: hasFeatureStyles,
    ImageLayer: hasAutarkImage,
    StacLayer: hasAutarkImage || hasAutarkCog,
    HillshadeLayer: hasAutarkHillshadeSource,
    TerrainLayer: hasTerrain,
    VectorTileLayer: hasVectorTiles,
    StorySegmentLayer: hasAutarkPointMarkers,
  },
  geolocation: hasAutarkPointMarkers,
  drawTool: Boolean(AutarkGeometryEditor),
  heatmapSymbology: hasAutarkHeatmap,
  clusterSymbology: Boolean(AutarkPointClusterLayer),
  identifyDeckGeoJson: hasFeatureStyles && 'queryFeatures' in AutkMap.prototype,
  identifyOpenEO: hasOpenEO,
  storyMaps: hasAutarkPointMarkers,
  layerComparison: 'setLayerClips' in AutkMap.prototype,
  zoomRangeSymbology: 'setFeatureSkipped' in AutkMap.prototype,
  customProjections: 'getView' in AutkMap.prototype,
  projectionCodes: autarkProjectionCodes,
  unsupportedReason(layer, source) {
    if (usesDeckGeoJson(layer)) {
      if (
        source?.type !==
        (layer.type === 'GeoJsonLayer' ? 'GeoJSONSource' : 'PolygonSource')
      )
        return layer.type === 'GeoJsonLayer'
          ? 'Autark requires a GeoJSON source for this layer.'
          : 'Autark requires a polygon record source for a polygon layer.';
      if (
        layer.parameters?.extruded &&
        !(
          'supportsBuildingFeatureStyle' in AutkMap &&
          AutkMap.supportsBuildingFeatureStyle
        )
      )
        return 'Extruded polygons require an Autark SDK with styled extrusions.';
      return;
    }
    if (source?.type === 'FeatureStoreSource') {
      if (
        layer.type !== 'VectorLayer' ||
        clusterPlan(layer) ||
        heatmapPlan(layer)
      )
        return 'Autark supports feature stores on ordinary vector layers.';
      const style = constantVectorStyle(layer);
      if ('reason' in style) return style.reason;
      try {
        const baseline = storeBaseline(
          source.parameters as IFeatureStoreSource,
        );
        if (baseline) autarkVectorTilePlans(layer, baseline);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      return;
    }
    const aggregation = clusterPlan(layer) ?? heatmapPlan(layer);
    if (aggregation) {
      if ('reason' in aggregation) return aggregation.reason;
      if (
        !isAutarkVectorSource(source?.type) ||
        source?.type === 'PolygonSource'
      )
        return 'Autark point aggregation requires a point vector source.';
      return;
    }
    if (layer.type === 'StacLayer') {
      if (!stacRasterSource(layer, hasAutarkImage))
        return 'Autark requires a STAC GeoTIFF asset or a display image with geographic bounds.';
      return;
    }
    if (layer.type === 'PolygonLayer' && source?.type !== 'PolygonSource')
      return 'Autark requires a polygon record source for a polygon layer.';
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
    if (
      layer.type === 'OpenEOTileLayer' ||
      source?.type === 'OpenEOTileSource'
    ) {
      if (
        layer.type !== 'OpenEOTileLayer' ||
        source?.type !== 'OpenEOTileSource'
      )
        return 'Autark requires an OpenEO source for an OpenEO layer.';
      const params = source.parameters as IOpenEOTileSource;
      if (params?.tileServiceURL) {
        if (!hasOpenEOCoordinates(params.tileServiceURL))
          return 'Autark requires an XYZ URL for an OpenEO tile service.';
      } else if (!params?.serverUrl?.trim() || !params.processGraph) {
        return 'Autark requires an OpenEO backend and process graph.';
      }
      return;
    }
    if (source?.type === 'GeoPackageRasterSource') {
      const params = source.parameters as IGeoPackageRasterSource;
      if (layer.type !== 'RasterLayer' || !params?.path?.trim())
        return 'Autark requires a GeoPackage file path for a raster layer.';
      return;
    }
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
