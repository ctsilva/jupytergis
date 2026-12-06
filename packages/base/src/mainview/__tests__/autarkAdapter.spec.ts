import type { IJupyterGISModel } from '@jupytergis/schema';

import { AutarkAdapter } from '../adapters/autark/autarkAdapter';
import type { IMapAdapter } from '../mapAdapter';

jest.mock('@urban-toolkit/autk-map', () => ({
  AutkMap: jest.fn(),
  DEFAULT_POINT_MARKER_SIZE: [24, 24],
}));
jest.mock('@jupytergis/schema', () => ({}));
jest.mock('@jupyterlab/apputils', () => ({}));
jest.mock('@jupyterlab/services', () => ({}));
jest.mock('@/src/features/layers/openeo/connection', () => ({}));
jest.mock('../adapters/maplibre/cogColorFunction', () => ({}));
jest.mock('../adapters/deckgl/grammarToDeckAccessors', () => ({}));
jest.mock('geotiff', () => ({}));
jest.mock('ol/extent', () => ({}));
jest.mock('ol/format/GeoJSON', () => jest.fn());
jest.mock('@/src/shared/proxy', () => ({}));
jest.mock('@/src/tools', () => ({ objectEntries: Object.entries }));

function adapter(): IMapAdapter {
  return new AutarkAdapter({} as IJupyterGISModel);
}

test('tools disabled by Autark return synchronously without changing the map', () => {
  const map = adapter();
  expect(map.supportedFeatures).toMatchObject({
    layerComparison: false,
    drawTool: false,
  });
  expect(map.setLayerComparison(null)).toBeUndefined();
  expect(map.handleDrawModeChanged(true)).toBeUndefined();
  expect(map.onFeatureStoresChanged()).toBeUndefined();
  expect(map.convertFeatureToMs('')).toBeUndefined();
});

test('exposes geolocation and story maps when Autark provides point markers', () => {
  expect(adapter().supportedFeatures).toMatchObject({
    geolocation: true,
    storyMaps: true,
  });
});

test('disabled drawing reports no layer, source, mutations or feature hits', () => {
  const { drawTool } = adapter();
  expect(drawTool.currentDrawLayerId).toBeUndefined();
  expect(drawTool.currentDrawSourceId).toBeUndefined();
  expect(drawTool.handleGeometryTypeChange('polygon')).toBeUndefined();
  expect(drawTool.enterLayer()).toBeUndefined();
  expect(drawTool.leaveDrawMode()).toBeUndefined();
  expect(drawTool.deleteAtCoordinate([0, 0])).toBe(false);
  expect(drawTool.deleteSelectedFeatures()).toBe(false);
  expect(drawTool.toggleDeleteMode()).toBeUndefined();
  expect(drawTool.getFeatureAtCoordinate([0, 0])).toBeUndefined();
  expect(drawTool.updateFeatureAttributes('feature', {})).toBe(false);
  expect(drawTool.hasFeatureAtCoordinate([0, 0])).toBe(false);
  expect(drawTool.setDrawLayerId('vector')).toBeUndefined();
  expect(drawTool.handleViewProjectionChanged()).toBeUndefined();
});

test('highlights a geometry with no identified feature and clears it when leaving Identify', () => {
  const map = adapter();
  const setGeometryHighlight = jest.fn();
  Object.assign(map, { map: { setGeometryHighlight } });
  const geometry = { type: 'Point' as const, coordinates: [2, 48] };
  map.highlightFeatureOnMap(geometry);
  expect(setGeometryHighlight).toHaveBeenCalledWith(geometry, {
    sourceCrs: 'EPSG:4326',
  });
  map.clearHighlightIfNotIdentifying();
  expect(setGeometryHighlight).toHaveBeenLastCalledWith(null);
});
