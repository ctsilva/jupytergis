import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { IJGISLayer, IJGISSource } from '@jupytergis/schema';
import { buildExpression, newEvaluationContext } from 'ol/expr/cpu';
import { ColorType, newParsingContext } from 'ol/expr/expression';

import { autarkFeatures } from '../adapters/autark/capabilities';
import { deckGeoJsonGroups } from '../adapters/autark/deckGeoJson';
import { polygonCollection } from '../adapters/autark/polygonSource';
import {
  type AutarkRasterColorStyle,
  autarkDatasetSource,
  autarkRasterColorStyle,
} from '../adapters/autark/rasterDataset';
import { vectorCollection } from '../adapters/autark/vectorLayer';
import { grammarToOLStyle } from '../adapters/openlayers/grammarToOLStyle';
import { getUnsupportedReason } from '../mapAdapterFeatures';

const createCogTileSource = jest.fn(async () => ({}));

jest.mock('@urban-toolkit/autk-map', () => {
  class AutkMap {
    static supportsBuildingFeatureStyle = true;
    setLayerLabels() {}
    queryFeatures() {}
  }
  return {
    AutkMap,
    DEFAULT_POINT_MARKER_SIZE: [24, 24],
    createCogTileSource: (...args: unknown[]) =>
      (createCogTileSource as jest.Mock)(...args),
  };
});
jest.mock('geotiff', () => ({}));
jest.mock('@jupyterlab/apputils', () => ({}));
jest.mock('@jupyterlab/services', () => ({}));
jest.mock('@/src/features/layers/openeo/connection', () => ({}));
jest.mock('@/src/shared/proxy', () => ({}));
jest.mock('@/src/tools', () => ({ objectEntries: Object.entries }));

interface Document {
  layers: Record<string, IJGISLayer>;
  sources: Record<string, IJGISSource>;
}

function example(name: string, type: string) {
  const document: Document = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../../examples', name), 'utf8'),
  );
  const layer = Object.values(document.layers).find(
    (candidate) => candidate.type === type,
  )!;
  return { layer, source: document.sources[layer.parameters!.source] };
}

type Expression = AutarkRasterColorStyle['expression'];

/** Evaluates the style as Autark's raster fragment shader does, in float32. */
function autarkColor(style: AutarkRasterColorStyle, band: number): number[] {
  const f = Math.fround;
  const evaluate = (node: Expression): number => {
    if (typeof node === 'number') return f(node);
    if (node[0] === 'band') return f(band);
    const [operator, left, right] = node;
    const a = evaluate(left);
    const b = evaluate(right);
    switch (operator) {
      case '+':
        return f(a + b);
      case '-':
        return f(a - b);
      case '*':
        return f(a * b);
      case '/':
        return b === 0 ? NaN : f(a / b);
      case 'min':
        return Math.min(a, b);
      case 'max':
        return Math.max(a, b);
    }
  };
  const rgba = (hex: string) =>
    [1, 3, 5, 7].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
  const value = evaluate(style.expression);
  const { stops, fallback, interpolation } = style.colorMap;
  if (!Number.isFinite(value)) return rgba(fallback);
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (value <= f(first.value)) return rgba(first.color);
  if (value >= f(last.value)) return rgba(last.color);
  const span = f(f(last.value) - f(first.value));
  const adjusted = f(
    f(first.value) + f(f(value - f(first.value)) / span) * span,
  );
  if (adjusted >= f(last.value)) return rgba(last.color);
  let low = 0;
  while (f(stops[low + 1].value) <= adjusted) low++;
  const start = rgba(stops[low].color);
  if (interpolation === 'step') return start;
  const end = rgba(stops[low + 1].color);
  const t =
    (adjusted - f(stops[low].value)) /
    (f(stops[low + 1].value) - f(stops[low].value));
  return start.map((channel, i) => channel + (end[i] - channel) * t);
}

/** Evaluates an OpenLayers color expression with the band read as a property. */
function openLayersColor(expression: unknown, band: number): number[] {
  const read = (node: unknown): unknown =>
    Array.isArray(node)
      ? node[0] === 'band'
        ? ['get', 'band']
        : node.map(read)
      : node;
  const evaluator = buildExpression(
    read(expression) as never,
    ColorType,
    newParsingContext(),
  );
  const context = newEvaluationContext();
  context.properties = { band };
  const [r, g, b, alpha] = evaluator(context) as number[];
  return [r, g, b, alpha * 255];
}

function expectClose(actual: number[], expected: number[], tolerance: number) {
  actual.forEach((channel, i) =>
    expect(Math.abs(channel - expected[i])).toBeLessThanOrEqual(tolerance),
  );
}

describe('Autark raster styles match OpenLayers', () => {
  it('interpolates a normalized band with an OpenLayers color expression', () => {
    const { layer, source } = example('europe_demo.jGIS', 'GeoTiffLayer');
    expect(getUnsupportedReason(autarkFeatures, layer, source)).toBeUndefined();
    const style = autarkRasterColorStyle(layer, source)!;
    expect(style.expression).toEqual([
      'min',
      ['max', ['/', ['band', 0], 240], 0],
      1,
    ]);
    expect(style.colorMap.fallback).toBe('#00000000');
    // 0 is no data in both renderers, so raw values start at 1.
    for (let raw = 1; raw <= 300; raw++) {
      // OpenLayers normalizes a GeoTIFF into bytes before styling it.
      const normalized = Math.min(255, Math.floor((raw / 240) * 255)) / 255;
      expectClose(
        autarkColor(style, raw),
        openLayersColor(layer.parameters!.color, normalized),
        4,
      );
    }
  });

  it('keeps equal OpenLayers stops apart and rejects other expressions', () => {
    const { layer, source } = example('europe_demo.jGIS', 'GeoTiffLayer');
    const stops = autarkRasterColorStyle(layer, source)!.colorMap.stops;
    expect(stops[0].value).toBeLessThan(0);
    expect(stops[0].color).toBe('#00000000');
    expect(stops[1]).toEqual({ value: 0, color: '#440154ff' });
    const exponential = {
      ...layer,
      parameters: {
        ...layer.parameters,
        color: [
          'interpolate',
          ['exponential', 2],
          ['band', 1],
          0,
          'red',
          1,
          'blue',
        ],
      },
    };
    expect(getUnsupportedReason(autarkFeatures, exponential, source)).toBe(
      'Autark supports raster colors that interpolate linearly over band arithmetic.',
    );
    const unscaled = {
      ...source,
      parameters: { ...source.parameters, urls: [{ url: 'https://a/b.tif' }] },
    };
    expect(getUnsupportedReason(autarkFeatures, layer, unscaled)).toBe(
      'Autark requires one numeric min and max on the GeoTIFF URLs to normalize band values.',
    );
  });

  it('colors exact categories and leaves other values to the fallback', () => {
    const { layer, source } = example('geotiff_palette.jGIS', 'GeoTiffLayer');
    expect(getUnsupportedReason(autarkFeatures, layer, source)).toBeUndefined();
    const style = autarkRasterColorStyle(layer, source)!;
    expect(style.expression).toEqual(['band', 0]);
    const color = grammarToOLStyle(layer.parameters!.symbologyState, [0, 1])[
      'pixel-color'
    ];
    for (const value of [
      -3,
      ...Array.from({ length: 258 }, (_, i) => i),
      0.5,
    ]) {
      expectClose(autarkColor(style, value), openLayersColor(color, value), 0);
    }
  });

  it('reads 0 as no data in a styled GeoTIFF, as OpenLayers does, and resolves its CRS', async () => {
    const { source } = example('geotiff_palette.jGIS', 'GeoTiffLayer');
    const signal = new AbortController().signal;
    await autarkDatasetSource(source, signal, true);
    await autarkDatasetSource(source, signal);
    const files = createCogTileSource.mock.calls.map(
      ([options]: any) => options.files[0],
    );
    expect(files[0].noData).toBe(0);
    expect(files[1]).not.toHaveProperty('noData');
    // The crop map is in EPSG:3035, which Autark's Proj4js lacks.
    const [[{ resolveCrs }]] = createCogTileSource.mock.calls as any;
    expect(resolveCrs('EPSG:3035')).toMatch(/\+proj=laea/);
  });
});

describe('Autark extruded polygon records', () => {
  it('raises records by their elevation and colors them as Deck.gl does', () => {
    const { layer, source } = example('deckgl-integrated.jGIS', 'PolygonLayer');
    expect(getUnsupportedReason(autarkFeatures, layer, source)).toBeUndefined();
    const ring = [
      [-74, 40.7],
      [-73.999, 40.7],
      [-73.999, 40.701],
    ];
    const records = [
      { polygon: ring, height: 5 },
      { polygon: ring, height: 0 },
    ];
    const groups = deckGeoJsonGroups(
      layer,
      vectorCollection(polygonCollection(records, 'polygon')),
      1,
      () => 2,
    );
    const buildings = groups.find((group) => group.type === 'buildings')!;
    expect(buildings.collection.features[0].properties).toEqual({
      __jgisDeckHeight: 10,
      __jgisDeckBase: 0,
    });
    // schemeCategory10 orange for height 5.
    expect(buildings.featureStyle.color).toEqual([
      { r: 255, g: 127, b: 14, alpha: 1 },
    ]);
    // A zero elevation stays flat, and an extruded layer has no outline
    // unless it asks for a wireframe.
    const ground = groups.find((group) => group.type === 'polygons')!;
    expect(ground.collection.features).toHaveLength(1);
    expect(ground.renderInfo.showBorders).toBe(false);
  });

  it('still requires a polygon record source', () => {
    const { layer } = example('deckgl-integrated.jGIS', 'PolygonLayer');
    expect(
      getUnsupportedReason(autarkFeatures, layer, {
        type: 'GeoJSONSource',
        name: 'x',
        parameters: { path: 'x.json' },
      }),
    ).toBe('Autark requires a polygon record source for a polygon layer.');
  });
});
