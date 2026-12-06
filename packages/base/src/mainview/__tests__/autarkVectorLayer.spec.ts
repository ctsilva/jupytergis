import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import type { IGrammarSymbologyState, IJGISLayer } from '@jupytergis/schema';
import { asArray } from 'ol/color';
import { buildExpression, newEvaluationContext } from 'ol/expr/cpu';
import { ColorType, newParsingContext } from 'ol/expr/expression';
import Feature from 'ol/Feature';
import type Geometry from 'ol/geom/Geometry';
import LineString from 'ol/geom/LineString';
import Point from 'ol/geom/Point';
import Polygon from 'ol/geom/Polygon';
import { flatStylesToStyleFunction } from 'ol/render/canvas/style';
import CircleStyle from 'ol/style/Circle';
import type { FlatStyle } from 'ol/style/flat';

import { DEFAULT_FLAT_STYLE } from '@/src/features/layers/symbology/styleBuilder';

import {
  type Collection,
  constantVectorStyle,
  geometryStyle,
  resolveVectorFeatureStyle,
  resolveVectorLabels,
  resolveVectorThematic,
  vectorCollection,
  vectorSkippedFeatures,
} from '../adapters/autark/vectorLayer';
import {
  extractEncodingFieldValues,
  grammarToOLStyle,
} from '../adapters/openlayers/grammarToOLStyle';

jest.mock('geotiff', () => ({}));
jest.mock('@/src/tools', () => ({ objectEntries: Object.entries }));

function stylesAt(
  flat: FlatStyle,
  geometry: Geometry,
  properties: Record<string, unknown> = {},
) {
  const style = flatStylesToStyleFunction([flat])(
    new Feature({ ...properties, geometry }),
    1,
  );
  return Array.isArray(style) ? style : style ? [style] : [];
}

const polygonRing = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 0],
];

function channels(color?: { r: number; g: number; b: number }, alpha?: number) {
  return color && [color.r, color.g, color.b, alpha];
}

describe('Autark and OpenLayers style parity', () => {
  it.each([
    'equal interval',
    'quantile',
    'jenks',
    'pretty',
    'logarithmic',
    'categorical',
  ])('resolves %s colors from the same document and feature values', (mode) => {
    const documentLayer = layer(
      mode === 'categorical'
        ? {
            scheme: 'categorical',
            params: { colorRamp: 'viridis', fallback: [32, 0, 64, 0.5] },
          }
        : {
            scheme: 'colorMap',
            params: {
              mode,
              name: 'viridis',
              nShades: 3,
              fallback: [32, 0, 64, 0.5],
            },
          },
    );
    const grammar = documentLayer.parameters!
      .symbologyState as IGrammarSymbologyState;
    const rule = grammar.layers[0].rules[0];
    if (rule.mappings[0].scale.scheme !== 'categorical') {
      // OL takes breaks from the first rule field and reads the mapping field to draw each color.
      rule.mappings[0].fields = ['paint'];
    }
    rule.when = [{ type: 'hasField', field: 'value' }];
    const fixture = points([
      1,
      3,
      4,
      6,
      10,
      20,
      53,
      120,
      '75',
      null,
      undefined,
    ]);
    fixture.features.forEach((feature, index) => {
      feature.properties!.paint =
        feature.properties?.value === null ? null : index * 12 + 2;
    });
    const values = extractEncodingFieldValues(
      grammar,
      fixture.features.map((feature) => feature.properties!),
    );
    const encoding = grammarToOLStyle(grammar, values)['circle-fill-color'];
    const evaluate = buildExpression(encoding, ColorType, newParsingContext());
    const style = constantVectorStyle(documentLayer);
    if ('reason' in style) throw new Error(style.reason);
    const colors = resolveVectorFeatureStyle('points', style, fixture)!.color!;
    fixture.features.forEach((feature, index) => {
      const context = newEvaluationContext();
      context.properties = feature.properties!;
      const expected = evaluate(context) as number[];
      const { r, g, b, alpha } = colors[index];
      [r, g, b].forEach((channel, rgb) =>
        expect(Math.abs(channel - expected[rgb])).toBeLessThan(1),
      );
      expect(alpha).toBeCloseTo(expected[3], 2);
    });
  });

  it('matches actual OpenLayers defaults for point, polygon, and line symbols', () => {
    const plain = layer({
      scheme: 'constant_rgba',
      params: { value: [50, 60, 70, 1] },
    });
    delete plain.parameters!.symbologyState;
    const style = constantVectorStyle(plain);
    if ('reason' in style) throw new Error(style.reason);
    const circle = stylesAt(
      DEFAULT_FLAT_STYLE,
      new Point([0, 0]),
    )[0].getImage() as CircleStyle;
    const flatPolygon = stylesAt(
      DEFAULT_FLAT_STYLE,
      new Polygon([polygonRing]),
    )[0];
    const flatLine = stylesAt(
      DEFAULT_FLAT_STYLE,
      new LineString(polygonRing),
    )[0];
    const point = geometryStyle('points', style);
    const polygon = geometryStyle('polygons', style);
    const line = geometryStyle('polylines', style);
    if ('reason' in point || 'reason' in polygon || 'reason' in line)
      throw new Error('Default symbols must be supported.');
    expect(point.renderInfo.pointSize).toBe(circle.getRadius());
    expect(point.renderInfo.pointStrokeWidth).toBe(
      circle.getStroke()?.getWidth(),
    );
    expect(
      channels(point.renderInfo.color, point.renderInfo.fillOpacity),
    ).toEqual(asArray(circle.getFill()?.getColor() as string));
    expect(
      channels(point.renderInfo.strokeColor, point.renderInfo.strokeOpacity),
    ).toEqual(asArray(circle.getStroke()?.getColor() as string));
    expect(polygon.renderInfo.borderWidth).toBe(
      flatPolygon.getStroke()?.getWidth(),
    );
    expect(
      channels(polygon.renderInfo.color, polygon.renderInfo.fillOpacity),
    ).toEqual(asArray(flatPolygon.getFill()?.getColor() as string));
    expect(
      channels(
        polygon.renderInfo.strokeColor,
        polygon.renderInfo.strokeOpacity,
      ),
    ).toEqual(asArray(flatPolygon.getStroke()?.getColor() as string));
    expect(line.renderInfo.polylinesWidth).toBe(
      flatLine.getStroke()?.getWidth(),
    );
    expect(
      channels(line.renderInfo.color, line.renderInfo.fillOpacity),
    ).toEqual(asArray(flatLine.getStroke()?.getColor() as string));
  });

  it('omits a circle without an authored radius and preserves transparency with only a radius', () => {
    const plain = layer({
      scheme: 'constant_rgba',
      params: { value: [50, 60, 70, 1] },
    });
    const grammar = plain.parameters!.symbologyState as IGrammarSymbologyState;
    const style = constantVectorStyle(plain);
    if ('reason' in style) throw new Error(style.reason);
    expect(() =>
      stylesAt(grammarToOLStyle(grammar), new Point([0, 0])),
    ).toThrow(/no fill, stroke, point, or text symbolizer/i);
    grammar.layers[0].rules[0].mappings[0].encodings.push('fill-color');
    expect(
      stylesAt(grammarToOLStyle(grammar), new Point([0, 0]))[0].getImage(),
    ).toBeNull();
    expect(geometryStyle('points', style)).toMatchObject({
      renderInfo: { fillOpacity: 0, pointStrokeWidth: 0, pointSize: undefined },
    });
    grammar.layers[0].rules = [
      {
        id: 'size',
        mappings: [
          {
            encodings: ['circle-radius'],
            scale: { scheme: 'constant_num', params: { value: 9 } },
          },
        ],
      },
    ];
    const sizeOnly = constantVectorStyle(plain);
    if ('reason' in sizeOnly) throw new Error(sizeOnly.reason);
    const circle = stylesAt(
      grammarToOLStyle(grammar),
      new Point([0, 0]),
    )[0].getImage() as CircleStyle;
    expect(circle.getFill()).toBeNull();
    expect(circle.getStroke()).toBeNull();
    expect(geometryStyle('points', sizeOnly)).toMatchObject({
      renderInfo: { fillOpacity: 0, pointStrokeWidth: 0 },
    });
    expect(geometryStyle('polylines', sizeOnly)).toMatchObject({
      renderInfo: { fillOpacity: 0 },
    });
  });

  it('emits GPU stops and values matching OpenLayers for a present null, a missing value, and numbers', () => {
    const documentLayer = layer({
      scheme: 'colorMap',
      params: {
        colorStops: [
          { stop: -2, color: [255, 0, 0, 1] },
          { stop: 2, color: [0, 0, 255, 1] },
        ],
        fallback: [0, 255, 0, 1],
      },
    });
    const grammar = documentLayer.parameters!
      .symbologyState as IGrammarSymbologyState;
    grammar.layers[0].rules[0].mappings.push({
      encodings: ['circle-radius'],
      scale: { scheme: 'constant_num', params: { value: 8 } },
    });
    const style = constantVectorStyle(documentLayer);
    if ('reason' in style) throw new Error(style.reason);
    const fixture = points([-2, null, undefined, '1.0', 2]);
    expect(resolveVectorFeatureStyle('points', style, fixture)).toBeUndefined();
    const thematic = resolveVectorThematic(
      'points',
      style,
      fixture,
      fixture.features,
    )!;
    const packedKey = thematic.property.slice('properties.'.length);
    const { stops, interpolation, fallback } = thematic.colorMap.explicitStops;
    expect(interpolation).toBe('linear');
    expect(
      thematic.collection.features.map(
        (feature) => feature.properties?.[packedKey],
      ),
    ).toEqual([-2, 0, null, 1, 2]);
    const authored = flatStylesToStyleFunction([grammarToOLStyle(grammar)]);
    const translated = buildExpression(
      [
        'interpolate',
        ['linear'],
        ['get', packedKey],
        ...stops.flatMap(({ value, color }) => [value, asArray(color)]),
      ],
      ColorType,
      newParsingContext(),
    );
    for (const [index, feature] of fixture.features.entries()) {
      const styled = authored(
        new Feature({ ...feature.properties, geometry: new Point([0, 0]) }),
        1,
      );
      const circle = (
        Array.isArray(styled) ? styled[0] : styled
      )?.getImage() as CircleStyle;
      const expected = circle.getFill()?.getColor();
      const context = newEvaluationContext();
      context.properties = thematic.collection.features[index].properties!;
      expect(
        context.properties[packedKey] === null
          ? asArray(fallback)
          : translated(context),
      ).toEqual(expected);
    }
  });

  it('matches OpenLayers per-feature polygon outline widths and scalar fallback', () => {
    const documentLayer = layer({
      scheme: 'constant_rgba',
      params: { value: [40, 80, 120, 1] },
    });
    const grammar = documentLayer.parameters!
      .symbologyState as IGrammarSymbologyState;
    const rule = grammar.layers[0].rules[0];
    rule.mappings[0].encodings = ['stroke-color'];
    rule.mappings.push({
      encodings: ['stroke-width'],
      scale: {
        scheme: 'scalar',
        params: { domain: [0, 10], range: [1, 9], fallback: 2 },
      },
    });
    const style = constantVectorStyle(documentLayer);
    if ('reason' in style) throw new Error(style.reason);
    const fixture = points([0, 5, 10, undefined]);
    const rendered = resolveVectorFeatureStyle('polygons', style, fixture)!;
    const compiled = grammarToOLStyle(grammar);
    expect(Array.from(rendered.borderWidth!)).toEqual(
      fixture.features.map((feature) =>
        stylesAt(compiled, new Polygon([polygonRing]), feature.properties!)[0]
          .getStroke()
          ?.getWidth(),
      ),
    );
    expect(rendered.polylinesWidth).toBeUndefined();
  });

  it('uses fallback for an incomplete authored gradient and reuses break results for the source snapshot', () => {
    const recipe = layer({
      scheme: 'colorMap',
      params: {
        colorStops: [{ stop: 5, color: [0, 255, 0, 1] }],
        fallback: [255, 0, 0, 1],
      },
    });
    const style = constantVectorStyle(recipe);
    if ('reason' in style) throw new Error(style.reason);
    const mapping = style.thematic.get('circle-fill-color')!;
    const data = points(['5', '10', undefined]);
    const initial = style.classify(mapping, data.features);
    expect(style.classify(mapping, data.features)).toBe(initial);
    expect(initial.stops).toEqual([]);
    expect(initial.fallback).toBe('#ff0000ff');
    expect(initial.read(data.features[0])).toBeNull();
    const edited = points([1, 10, 20]);
    expect(style.classify(mapping, edited.features)).not.toBe(initial);
    expect(
      style.classify(mapping, edited.features).stops.length,
    ).toBeGreaterThan(1);
  });

  it('assembles fill alpha as black and coerces numeric strings for relational predicates', () => {
    const documentLayer = layer({
      scheme: 'constant_rgba',
      params: { value: [22, 44, 55, 1] },
    });
    const grammar = documentLayer.parameters!
      .symbologyState as IGrammarSymbologyState;
    const rule = grammar.layers[0].rules[0];
    rule.mappings[0].encodings = ['fill-color'];
    grammar.layers[0].rules.push({
      id: 'alpha',
      when: [{ type: 'between', field: 'value', min: 3, max: 9 }],
      mappings: [
        {
          encodings: ['fill-alpha'],
          scale: { scheme: 'constant_num', params: { value: 0.5 } },
        },
      ],
    });
    const fixture = points(['5', '12']);
    const style = constantVectorStyle(documentLayer);
    if ('reason' in style) throw new Error(style.reason);
    const result = resolveVectorFeatureStyle(
      'polygons',
      style,
      fixture,
    )!.color!;
    const evaluate = buildExpression(
      grammarToOLStyle(grammar)['fill-color'],
      ColorType,
      newParsingContext(),
    );
    fixture.features.forEach((feature, index) => {
      const context = newEvaluationContext();
      context.properties = feature.properties!;
      const { r, g, b, alpha } = result[index];
      expect([r, g, b, alpha]).toEqual(evaluate(context));
    });
  });
});

function classify(layer: IJGISLayer, data: unknown) {
  const style = constantVectorStyle(layer);
  if ('reason' in style) throw new Error(style.reason);
  const { features, groups } = vectorCollection(data);
  const group = groups[0];
  return {
    features,
    render: geometryStyle(group.family, style),
    thematic: resolveVectorThematic(
      group.family,
      style,
      group.collection,
      features,
    )!,
  };
}

const points = (values: unknown[]): Collection => ({
  type: 'FeatureCollection',
  features: values.map((value) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [10, 20] },
    properties: value === undefined ? {} : { value },
  })),
});

describe('Autark feature styling and filters', () => {
  it('resolves radius with scalar stops, clamping and a fallback', () => {
    const styleLayer = layer({
      scheme: 'constant_rgba',
      params: { value: [0, 0, 0, 1] },
    });
    const rule = styleLayer.parameters!.symbologyState.layers[0].rules[0];
    rule.mappings.push({
      encodings: ['circle-radius'],
      scale: {
        scheme: 'scalar',
        params: {
          domain: [0, 100],
          range: [2, 20],
          fallback: 7,
          scalarStops: [
            { stop: 0, output: 2 },
            { stop: 10, output: 12 },
            { stop: 100, output: 20 },
          ],
        },
      },
    });
    const style = constantVectorStyle(styleLayer);
    if ('reason' in style) throw new Error(style.reason);
    const symbols = resolveVectorFeatureStyle(
      'points',
      style,
      points([-1, 5, 10, 100, 200, null]),
    );
    expect(Array.from(symbols!.pointSize!)).toEqual([2, 7, 12, 20, 20, 7]);
  });

  it('composes each guarded encoding and applies the document and grammar-layer filters together', () => {
    const styleLayer = layer({
      scheme: 'constant_rgba',
      params: { value: [0, 0, 0, 1] },
    });
    styleLayer.filters = {
      logicalOp: 'all',
      appliedFilters: [{ operator: '>=', feature: 'value', value: 2 }],
    };
    styleLayer.parameters!.symbologyState = {
      layers: [
        {
          id: 'layer',
          when: [
            { type: 'hasField', field: 'kind' },
            { type: 'zoomRange', minZoom: 5, maxZoom: 10 },
          ],
          rules: [
            {
              id: 'park',
              when: [{ type: 'fieldEquals', field: 'kind', value: 'park' }],
              mappings: [
                {
                  encodings: ['fill-color'],
                  scale: {
                    scheme: 'constant_rgba',
                    params: { value: [0, 128, 0, 0.5] },
                  },
                },
              ],
            },
            {
              id: 'stroke',
              when: [
                { type: 'fieldCompare', field: 'value', op: '>=', value: 3 },
                { type: 'zoomRange', minZoom: 8 },
              ],
              mappings: [
                {
                  encodings: ['stroke-color'],
                  scale: {
                    scheme: 'constant_rgba',
                    params: { value: [255, 255, 255, 1] },
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const style = constantVectorStyle(styleLayer);
    if ('reason' in style) throw new Error(style.reason);
    const collection: Collection = {
      type: 'FeatureCollection',
      features: [
        { kind: 'park', value: 1 },
        { kind: 'park', value: 3 },
        { kind: 'shop', value: 4 },
        { value: 5 },
      ].map((properties) => ({
        type: 'Feature',
        properties,
        geometry: { type: 'Polygon', coordinates: [] },
      })),
    };
    expect(geometryStyle('polygons', style)).toMatchObject({
      renderInfo: { minZoom: 5, maxZoom: 10, showBorders: true },
    });
    expect(vectorSkippedFeatures(styleLayer, style, collection, 8)).toEqual([
      0, 3,
    ]);
    expect(style.zoomKey(6)).toBe(style.zoomKey(7.9));
    expect(style.zoomKey(8)).not.toBe(style.zoomKey(7.9));
    const below = resolveVectorFeatureStyle(
      'polygons',
      style,
      collection,
      collection.features,
      7,
    );
    const above = resolveVectorFeatureStyle(
      'polygons',
      style,
      collection,
      collection.features,
      8,
    );
    expect(above?.color?.map((color) => color?.alpha)).toEqual([
      0.5, 0.5, 0, 0,
    ]);
    expect(below?.strokeColor?.map((color) => color?.alpha)).toEqual([
      0, 0, 0, 0,
    ]);
    expect(above?.strokeColor?.map((color) => color?.alpha)).toEqual([
      0, 1, 1, 1,
    ]);
  });
});

it('translates JupyterGIS text rules without changing source features', () => {
  const styleLayer = layer({
    scheme: 'constant_rgba',
    params: { value: [0, 0, 0, 1] },
  });
  const rules = styleLayer.parameters!.symbologyState.layers[0].rules;
  rules.push(
    {
      id: 'labels',
      fields: ['value'],
      when: [{ type: 'zoomRange', minZoom: 6 }],
      mappings: [{ encodings: ['text-value'], scale: { scheme: 'identity' } }],
    },
    {
      id: 'appearance',
      mappings: [
        {
          encodings: ['text-font-size'],
          scale: { scheme: 'constant_num', params: { value: 18 } },
        },
        {
          encodings: ['text-fill-color'],
          scale: {
            scheme: 'constant_rgba',
            params: { value: [30, 60, 90, 1] },
          },
        },
        {
          encodings: ['text-placement'],
          scale: { scheme: 'constant_str', params: { value: 'line' } },
        },
      ],
    },
  );
  const style = constantVectorStyle(styleLayer);
  if ('reason' in style) throw new Error(style.reason);
  const data = points(['School', 123, null]);
  const hidden = resolveVectorLabels(style, data, 5)!;
  const shown = resolveVectorLabels(style, data, 6)!;
  const property = shown.style.property;
  expect(shown.style).toMatchObject({
    fontSize: 18,
    fillColor: '#1e3c5aff',
    placement: 'line',
  });
  expect(
    shown.collection.features.map((feature) => feature.properties?.[property]),
  ).toEqual(['School', 123, undefined]);
  expect(
    hidden.collection.features.every(
      (feature) => feature.properties?.[property] === undefined,
    ),
  ).toBe(true);
  expect(
    data.features.every(
      (feature) => feature.properties?.[property] === undefined,
    ),
  ).toBe(true);
});

function layer(scale: unknown): IJGISLayer {
  return {
    name: 'Test style',
    type: 'VectorLayer',
    visible: true,
    parameters: {
      symbologyState: {
        layers: [
          {
            id: 'main',
            rules: [
              {
                id: 'classified',
                fields: ['value'],
                mappings: [{ encodings: ['circle-fill-color'], scale }],
              },
            ],
          },
        ],
      },
    },
  } as IJGISLayer;
}

describe('Autark vector classification', () => {
  it('recomputes an equal interval recipe from source values and uses its missing-value fallback', () => {
    const recipe = layer({
      scheme: 'colorMap',
      params: {
        mode: 'equal interval',
        nShades: 2,
        name: 'viridis',
        fallback: [128, 0, 0, 0.5],
      },
    });
    const original = classify(recipe, points([0, 5, 10, null, undefined, '']));
    const edited = classify(recipe, points([0, 5, 20]));
    const scale = original.thematic.colorMap.explicitStops;
    expect(scale.interpolation).toBe('linear');
    expect(scale.stops.map((stop) => stop.value)).toEqual([0, 5, 10]);
    expect(
      edited.thematic.colorMap.explicitStops.stops.map((stop) => stop.value),
    ).toEqual([0, 10, 20]);
    expect(scale.fallback).toBe('#80000080');
    const property = original.thematic.property.slice('properties.'.length);
    expect(
      original.thematic.collection.features.map(
        (feature) => feature.properties?.[property],
      ),
    ).toEqual([0, 5, 10, 0, null, null]);
    expect(
      original.features.every(
        (feature) => feature.properties?.[property] === undefined,
      ),
    ).toBe(true);
  });

  it('labels categories and maps unmatched values to the fallback', () => {
    const style = layer({
      scheme: 'categorical',
      params: {
        colorRamp: 'viridis',
        fallback: [0, 0, 255, 1],
        colorStops: [
          { stop: 'forest', color: [0, 128, 0, 1] },
          { stop: 2, color: [255, 0, 0, 1] },
        ],
      },
    });
    const { thematic } = classify(
      style,
      points(['forest', 2, '2', null, undefined]),
    );
    expect(thematic.colorMap.explicitStops).toEqual({
      interpolation: 'step',
      fallback: '#0000ffff',
      stops: [
        { value: 0, color: '#008000ff', label: 'forest' },
        { value: 1, color: '#ff0000ff', label: '2' },
      ],
    });
    const property = thematic.property.slice('properties.'.length);
    expect(
      thematic.collection.features.map(
        (feature) => feature.properties?.[property],
      ),
    ).toEqual([0, 1, null, null, null]);
  });

  it('classifies the original France example and preserves its white outline', () => {
    const examples = resolve(__dirname, '../../../../../examples');
    const document = JSON.parse(
      readFileSync(resolve(examples, 'maplibre/geojson.jGIS'), 'utf8'),
    ) as {
      layers: Record<string, IJGISLayer>;
    };
    const france = Object.values(document.layers).find(
      (layer) => layer.name === 'france_regions',
    )!;
    const data = readFileSync(
      resolve(examples, 'data/france_regions.geojson'),
      'utf8',
    );
    const { render, thematic } = classify(france, data);
    expect(render).toMatchObject({
      renderInfo: {
        showBorders: true,
        strokeColor: { r: 255, g: 255, b: 255 },
      },
    });
    expect(thematic.colorMap.explicitStops.stops[0]).toMatchObject({
      value: 0,
      color: '#4269d0ff',
    });
    const property = thematic.property.slice('properties.'.length);
    expect(
      thematic.collection.features
        .slice(0, 3)
        .map((feature) => feature.properties?.[property]),
    ).toEqual([11, 24, 27]);
  });
});
