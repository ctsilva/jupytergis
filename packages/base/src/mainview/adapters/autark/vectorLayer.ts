import type {
  ICategoricalScale,
  IColorMapScale,
  IGrammarSymbologyState,
  IJGISLayer,
  IScalarScale,
  IScale,
  RGBA,
} from '@jupytergis/schema';
import type {
  LayerRenderInfo,
  LoadCollectionParams,
} from '@urban-toolkit/autk-map';

import {
  DEFAULT_STROKE_WIDTH,
  STOP_NULL,
  STOP_UNDEFINED,
  computeCategorizedColorStops,
  computeGraduatedColorStops,
  type SymbologyState,
} from '@/src/features/layers/symbology/styleBuilder';

import {
  compileVectorGuard,
  splitLayerGuard,
  type VectorGuard,
} from './vectorPredicates';
export { vectorSkippedFeatures } from './vectorPredicates';

export type Collection = LoadCollectionParams['collection'];
type Feature = Collection['features'][number];
type Geometry = NonNullable<Feature['geometry']>;
export const GEOMETRY_FAMILIES = ['polygons', 'polylines', 'points'] as const;
export type GeometryFamily = (typeof GEOMETRY_FAMILIES)[number];

interface GeometryGroup {
  family: GeometryFamily;
  collection: Collection;
  sourceIndices: number[];
}

type RenderInfo = Pick<
  LayerRenderInfo,
  | 'color'
  | 'strokeColor'
  | 'opacity'
  | 'showBorders'
  | 'pointSize'
  | 'polylinesWidth'
> & {
  sizeUnits?: 'pixels';
  borderWidth?: number;
  fillOpacity?: number;
  strokeOpacity?: number;
  pointStrokeWidth?: number;
  minZoom?: number;
  maxZoom?: number;
};

function rgba([r, g, b, alpha]: RGBA) {
  return { r, g, b, alpha };
}

interface ThematicColor {
  field: string;
  scale: IColorMapScale | ICategoricalScale;
}

interface VectorMapping {
  scale: IScale;
  field?: string;
  guard?: VectorGuard;
}

const thematicEncoding = {
  points: 'circle-fill-color',
  polylines: 'stroke-color',
  polygons: 'fill-color',
} satisfies Record<GeometryFamily, string>;

const transparent: RGBA = [0, 0, 0, 0];
const defaultFill: RGBA = [255, 255, 255, 0.4];
const defaultStroke: RGBA = [51, 153, 204, 1];
const defaultExplicitStroke: RGBA = [0, 0, 0, 1];

export function constantVectorStyle(layer: IJGISLayer) {
  const parameters = layer.parameters;
  const grammar = parameters?.symbologyState as
    | IGrammarSymbologyState
    | undefined;
  const layers = grammar?.layers ?? [];
  const rules = layers[0]?.rules ?? [];
  const unsupported = {
    reason: 'Autark does not support one or more vector style encodings.',
  };
  if (layers.length > 1 || layers[0]?.preprocess?.length) return unsupported;

  const colors = new Map<string, RGBA>();
  const sizes = new Map<string, number>();
  const thematic = new Map<string, ThematicColor>();
  const mappings = new Map<string, VectorMapping[]>();
  const zoomGuards = new Set<VectorGuard>();
  const inputs = rules.flatMap((rule) => {
    const guard = compileVectorGuard(rule);
    if (guard?.usesZoom) zoomGuards.add(guard);
    return rule.mappings.map((mapping) => ({
      mapping,
      field: mapping.fields?.[0] ?? rule.fields?.[0],
      guard,
    }));
  });
  for (const { mapping, field, guard } of inputs) {
    for (const encoding of mapping.encodings) {
      const entries = mappings.get(encoding) ?? [];
      if (entries.length > 0 && !entries[entries.length - 1].guard) continue;
      const scale = mapping.scale;
      switch (encoding) {
        case 'fill-color':
        case 'stroke-color':
        case 'circle-fill-color':
        case 'circle-stroke-color':
          if (scale.scheme === 'constant_rgba') {
            if (!guard) colors.set(encoding, scale.params.value);
          } else if (
            (scale.scheme === 'colorMap' || scale.scheme === 'categorical') &&
            field !== undefined
          ) {
            if (!guard) thematic.set(encoding, { field, scale });
          } else {
            return unsupported;
          }
          break;
        case 'stroke-width':
        case 'circle-radius':
        case 'circle-stroke-width':
        case 'fill-alpha':
          if (
            scale.scheme === 'constant_num' &&
            Number.isFinite(scale.params.value) &&
            scale.params.value >= 0
          ) {
            if (!guard) sizes.set(encoding, scale.params.value);
          } else if (
            (scale.scheme !== 'scalar' && scale.scheme !== 'identity') ||
            field === undefined
          ) {
            return unsupported;
          }
          break;
        case 'text-value':
          if (
            scale.scheme !== 'constant_str' &&
            (scale.scheme !== 'identity' || field === undefined)
          )
            return unsupported;
          break;
        case 'text-font':
        case 'text-font-family':
        case 'text-placement':
        case 'text-align':
        case 'text-baseline':
          if (guard || scale.scheme !== 'constant_str') return unsupported;
          break;
        case 'text-fill-color':
        case 'text-stroke-color':
          if (guard || scale.scheme !== 'constant_rgba') return unsupported;
          break;
        case 'text-font-size':
        case 'text-stroke-width':
          if (
            guard ||
            scale.scheme !== 'constant_num' ||
            !Number.isFinite(scale.params.value) ||
            scale.params.value < 0
          )
            return unsupported;
          break;
        default:
          return unsupported;
      }
      entries.push({ scale, field, guard });
      mappings.set(encoding, entries);
    }
  }

  const layerGuard = splitLayerGuard(layers[0]);
  if (layerGuard.guard?.usesZoom) zoomGuards.add(layerGuard.guard);
  const breaksField = rules
    .map((rule) => rule.fields?.[0])
    .find((field) => field && !field.startsWith('$'));
  return {
    colors,
    sizes,
    thematic,
    mappings,
    classify: classificationCache(breaksField),
    ...layerGuard,
    zoomKey: (zoom: number) =>
      [...zoomGuards].map((guard) => guard.zoomKey(zoom)).join(''),
    opacity: parameters?.opacity ?? 1,
    filled: layer.type !== 'PolygonLayer' || parameters?.filled !== false,
    stroked: layer.type !== 'PolygonLayer' || parameters?.stroked !== false,
    hasRule: mappings.size > 0,
  };
}

type ConstantStyle = Exclude<
  ReturnType<typeof constantVectorStyle>,
  { reason: string }
>;

export function geometryStyle(
  family: GeometryFamily,
  {
    colors,
    sizes,
    thematic,
    mappings,
    opacity,
    filled,
    stroked,
    hasRule,
    minZoom,
    maxZoom,
  }: ConstantStyle,
): { renderInfo: RenderInfo } | { reason: string } {
  const colorChannel = thematicEncoding[family];
  const hasThematicColor =
    thematic.has(colorChannel) ||
    mappings.get(colorChannel)?.some(({ guard }) => guard);
  const variableSize = (channel: string) =>
    mappings
      .get(channel)
      ?.some(({ guard, scale }) => guard || scale.scheme !== 'constant_num');
  if (family === 'points') {
    const fill =
      colors.get('circle-fill-color') ?? (hasRule ? transparent : defaultFill);
    const radius = sizes.get('circle-radius') ?? (hasRule ? undefined : 5);
    const hasCircle =
      variableSize('circle-radius') || (radius !== undefined && radius > 0);
    const hasOutline =
      !hasRule ||
      mappings.has('circle-stroke-color') ||
      mappings.has('circle-stroke-width');
    const outline =
      colors.get('circle-stroke-color') ??
      (hasRule ? defaultExplicitStroke : defaultStroke);
    const dynamicStroke =
      thematic.has('circle-stroke-color') ||
      mappings.get('circle-stroke-color')?.some(({ guard }) => guard);
    return {
      renderInfo: {
        color: rgba(fill),
        opacity,
        fillOpacity: !hasCircle ? 0 : hasThematicColor ? 1 : fill[3],
        strokeColor: { ...rgba(outline), alpha: 1 },
        strokeOpacity: dynamicStroke ? 1 : outline[3],
        pointSize: radius,
        pointStrokeWidth:
          hasCircle && hasOutline
            ? (sizes.get('circle-stroke-width') ??
              (hasRule ? 1 : DEFAULT_STROKE_WIDTH))
            : 0,
        sizeUnits: 'pixels',
        minZoom,
        maxZoom,
      },
    };
  }

  const width = sizes.get('stroke-width');
  if (family === 'polylines') {
    const hasStroke =
      !hasRule || mappings.has('stroke-color') || mappings.has('stroke-width');
    const color =
      colors.get('stroke-color') ??
      (hasRule ? defaultExplicitStroke : defaultStroke);
    return {
      renderInfo: {
        color: rgba(color),
        opacity,
        fillOpacity:
          !hasStroke || (width === 0 && !variableSize('stroke-width'))
            ? 0
            : hasThematicColor
              ? 1
              : color[3],
        polylinesWidth: width ?? (hasRule ? 1 : DEFAULT_STROKE_WIDTH),
        sizeUnits: 'pixels',
        minZoom,
        maxZoom,
      },
    };
  }

  const fill =
    colors.get('fill-color') ?? (hasRule ? transparent : defaultFill);
  const stroke = colors.get('stroke-color');
  const fillOpacity =
    hasThematicColor || mappings.has('fill-alpha') ? 1 : fill[3];
  const outline = stroke ?? (hasRule ? defaultExplicitStroke : defaultStroke);
  const dynamicStroke =
    thematic.has('stroke-color') ||
    mappings.get('stroke-color')?.some(({ guard }) => guard);
  const dynamicWidth = variableSize('stroke-width');
  const showBorders =
    (width !== 0 || dynamicWidth) &&
    (outline[3] > 0 || dynamicStroke) &&
    (!hasRule || mappings.has('stroke-color') || mappings.has('stroke-width'));
  return {
    renderInfo: {
      color: rgba(fill),
      strokeColor: { ...rgba(outline), alpha: 1 },
      opacity,
      fillOpacity: filled ? fillOpacity : 0,
      strokeOpacity: dynamicStroke ? 1 : outline[3],
      showBorders: stroked && showBorders,
      borderWidth: dynamicWidth
        ? 1
        : (width ?? (hasRule ? 1 : DEFAULT_STROKE_WIDTH)),
      minZoom,
      maxZoom,
    },
  };
}

export type HexColor = `#${string}`;
type ColorStop = { value: number; color: HexColor; label?: string };

export function hexColor([r, g, b, alpha]: RGBA): HexColor {
  const byte = (value: number) =>
    Math.round(Math.max(0, Math.min(255, value)))
      .toString(16)
      .padStart(2, '0');
  return `#${byte(r)}${byte(g)}${byte(b)}${byte(alpha * 255)}`;
}

const thematicKey = '__autarkThematicColor';
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

function numericValue(value: unknown): number | null {
  if (isFiniteNumber(value)) return value;
  // GeoJSON can store a numerical field as a string, such as France region codes.
  if (
    typeof value !== 'string' ||
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
  ) {
    return null;
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function graduatedStops(scale: IColorMapScale, values: unknown[]): ColorStop[] {
  const { colorStops, nShades, mode, name, reverse, domain } = scale.params;
  const authored = colorStops && colorStops.length >= 2;
  const stops = authored
    ? colorStops.map(({ stop, color }) => ({ value: stop, color }))
    : computeGraduatedColorStops(
        {
          nClasses: nShades,
          mode,
          colorRamp: name,
          reverseRamp: reverse,
          vmin: domain?.[0],
          vmax: domain?.[1],
        } as unknown as SymbologyState,
        values.filter(isFiniteNumber),
      );
  // Quantile and equal interval can return repeated values for constant data.
  // Keep the final class at each boundary, matching a step at an exact stop.
  const unique = new Map<number, HexColor>();
  for (const { value, color } of stops) {
    if (isFiniteNumber(value)) unique.set(value, hexColor(color as RGBA));
  }
  return [...unique.entries()]
    .sort(([a], [b]) => a - b)
    .map(([value, color]) => ({ value, color }));
}

function categoryKey(value: unknown) {
  return value === null
    ? STOP_NULL
    : value === undefined
      ? STOP_UNDEFINED
      : value;
}

function prepareThematic(mapping: ThematicColor, values: unknown[]) {
  const { field, scale } = mapping;
  const read = (feature: Feature): unknown => feature.properties?.[field];
  const fallback = hexColor(scale.params.fallback ?? [0, 0, 0, 0]);
  let stops: ColorStop[];
  let interpolation: 'step' | 'linear';
  let encode: (value: unknown) => number | null;

  if (scale.scheme === 'colorMap') {
    stops = graduatedStops(scale, values);
    interpolation = 'linear';
    // OpenLayers' interpolate evaluates a present null as zero. An absent
    // property bypasses interpolation and uses the fallback instead.
    if (stops.length === 1) stops = [];
    encode = (value) =>
      stops.length ? numericValue(value === null ? 0 : value) : null;
  } else {
    const { colorStops, colorRamp, reverse } = scale.params;
    const categories = colorStops?.length
      ? colorStops.map(({ stop, color }) => ({ value: stop, color }))
      : computeCategorizedColorStops(
          { colorRamp, reverseRamp: reverse } as unknown as SymbologyState,
          values.filter((value) =>
            ['string', 'number', 'boolean'].includes(typeof value),
          ),
        );
    const ordinal = new Map<unknown, number>();
    stops = [];
    for (const { value, color } of categories) {
      if (ordinal.has(value)) continue;
      const index = stops.length;
      ordinal.set(value, index);
      const label =
        value === STOP_NULL
          ? 'Null'
          : value === STOP_UNDEFINED
            ? 'Missing'
            : String(value);
      stops.push({ value: index, color: hexColor(color as RGBA), label });
    }
    interpolation = 'step';
    encode = (value) => ordinal.get(categoryKey(value)) ?? null;
  }

  return {
    read: (feature: Feature) => encode(read(feature)),
    stops,
    interpolation,
    fallback,
  };
}

function classificationCache(breaksField?: string) {
  type Prepared = ReturnType<typeof prepareThematic>;
  const cache = new WeakMap<
    Feature[],
    {
      values: unknown[];
      scales: Map<ThematicColor['scale'], Map<string, Prepared>>;
    }
  >();
  return (mapping: ThematicColor, features: Feature[]) => {
    let source = cache.get(features);
    if (!source) {
      const values =
        breaksField === undefined
          ? []
          : features.map((feature) => feature.properties?.[breaksField]);
      source = { values, scales: new Map() };
      cache.set(features, source);
    }
    let scales = source.scales.get(mapping.scale);
    if (!scales) {
      scales = new Map();
      source.scales.set(mapping.scale, scales);
    }
    let prepared = scales.get(mapping.field);
    if (!prepared) {
      prepared = prepareThematic(mapping, source.values);
      scales.set(mapping.field, prepared);
    }
    return prepared;
  };
}

/** Resolve once per document layer, so each geometry family shares the same classes. */
export function resolveVectorThematic(
  family: GeometryFamily,
  style: ConstantStyle,
  collection: Collection,
  sourceFeatures: Feature[],
) {
  const mapping = style.thematic.get(thematicEncoding[family]);
  if (!mapping || (family === 'polygons' && style.mappings.has('fill-alpha')))
    return undefined;

  const { read, stops, interpolation, fallback } = style.classify(
    mapping,
    sourceFeatures,
  );
  const rendered: Collection = {
    ...collection,
    features: collection.features.map((feature) => ({
      ...feature,
      // A GeometryCollection can produce several render features with the same ID.
      // Match thematic values by index and retain original IDs for Identify.
      id: undefined,
      properties: { ...feature.properties, [thematicKey]: read(feature) },
    })),
  };
  return {
    collection: rendered,
    colorMap: {
      explicitStops: {
        stops: stops.length ? stops : [{ value: 0, color: fallback }],
        interpolation,
        fallback,
      },
    },
    property: `properties.${thematicKey}`,
  };
}

function colorFromHex(hex: HexColor): RGBA {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
    Number.parseInt(hex.slice(7, 9), 16) / 255,
  ];
}

function interpolateNumbers<T>(
  stops: readonly { value: number; output: T }[],
  value: number,
  mix: (a: T, b: T, t: number) => T,
): T {
  if (value <= stops[0].value) return stops[0].output;
  let left = 0;
  let right = stops.length - 1;
  if (value >= stops[right].value) return stops[right].output;
  while (right - left > 1) {
    const midpoint = left + Math.floor((right - left) / 2);
    if (value < stops[midpoint].value) right = midpoint;
    else left = midpoint;
  }
  const lower = stops[left],
    upper = stops[right];
  return mix(
    lower.output,
    upper.output,
    (value - lower.value) / (upper.value - lower.value),
  );
}

function prepareColor(
  { scale, field }: VectorMapping,
  sourceFeatures: Feature[],
  classify: ConstantStyle['classify'],
): (feature: Feature) => RGBA {
  if (scale.scheme === 'constant_rgba') return () => scale.params.value;
  if (
    (scale.scheme !== 'colorMap' && scale.scheme !== 'categorical') ||
    field === undefined
  )
    return () => [0, 0, 0, 0];
  const thematic = classify({ scale, field }, sourceFeatures);
  const fallback = colorFromHex(thematic.fallback);
  const stops = thematic.stops.map(({ value, color }) => ({
    value,
    output: colorFromHex(color),
  }));
  return (feature) => {
    const value = thematic.read(feature);
    if (value === null || stops.length === 0) return fallback;
    if (thematic.interpolation === 'step')
      return stops[value]?.output ?? fallback;
    return interpolateNumbers(
      stops,
      value,
      (from, to, t) =>
        from.map(
          (channel, index) => channel + (to[index] - channel) * t,
        ) as RGBA,
    );
  };
}

function prepareNumber({
  scale,
  field,
}: VectorMapping): (feature: Feature) => number {
  if (scale.scheme === 'constant_num') return () => scale.params.value;
  if (field === undefined) return () => 0;
  if (scale.scheme === 'identity')
    return (feature) => numericValue(feature.properties?.[field]) ?? 0;
  if (scale.scheme !== 'scalar') return () => 0;
  const { scalarStops, domain, range, fallback }: IScalarScale['params'] =
    scale.params;
  const authored = scalarStops?.length
    ? scalarStops.map(({ stop, output }) => ({ value: stop, output }))
    : [
        { value: domain[0], output: range[0] },
        { value: domain[1], output: range[1] },
      ];
  const unique = new Map<number, number>();
  for (const { value, output } of authored) {
    if (Number.isFinite(value) && Number.isFinite(output))
      unique.set(value, output);
  }
  const stops = [...unique.entries()]
    .sort(([a], [b]) => a - b)
    .map(([value, output]) => ({ value, output }));
  return (feature) => {
    const value = numericValue(feature.properties?.[field]);
    return value === null || stops.length === 0
      ? fallback
      : interpolateNumbers(stops, value, (a, b, t) => a + (b - a) * t);
  };
}

function compileChannel<T>(
  mappings: VectorMapping[],
  prepare: (mapping: VectorMapping) => (feature: Feature) => T,
  fallback: T,
  zoom?: number,
) {
  const entries = mappings.map((mapping) => ({
    evaluate: prepare(mapping),
    guard: mapping.guard,
  }));
  return (feature: Feature): T =>
    entries
      .find(({ guard }) => !guard || guard.matches(feature, zoom))
      ?.evaluate(feature) ?? fallback;
}

/** Evaluate guarded channels independently. An unguarded entry ends that channel's rule list. */
export function resolveVectorFeatureStyle(
  family: GeometryFamily,
  style: ConstantStyle,
  collection: Collection,
  sourceFeatures: Feature[] = collection.features,
  zoom?: number,
) {
  const { features } = collection;
  const variable = (
    channel: string,
    scheme: 'constant_rgba' | 'constant_num',
  ) =>
    style.mappings
      .get(channel)
      ?.some((mapping) => mapping.guard || mapping.scale.scheme !== scheme);
  const range = (channel: string) => {
    if (!variable(channel, 'constant_num')) return undefined;
    const evaluate = compileChannel(
      style.mappings.get(channel)!,
      prepareNumber,
      0,
      zoom,
    );
    return Float32Array.from(features, (feature) =>
      Math.max(0, evaluate(feature)),
    );
  };

  const colorChannel = thematicEncoding[family];
  const colorRules = style.mappings.get(colorChannel) ?? [];
  const alphaRules =
    family === 'polygons' ? (style.mappings.get('fill-alpha') ?? []) : [];
  const colorOverride =
    colorRules.some((rule) => rule.guard) || alphaRules.length > 0;
  const evaluateColor = (mappings: VectorMapping[]) =>
    compileChannel(
      mappings,
      (mapping) => prepareColor(mapping, sourceFeatures, style.classify),
      transparent,
      zoom,
    );
  const colors =
    colorOverride && !alphaRules.length ? evaluateColor(colorRules) : undefined;
  const alpha =
    alphaRules.length > 0
      ? compileChannel(alphaRules, prepareNumber, 0, zoom)
      : undefined;
  const strokeChannel =
    family === 'points' ? 'circle-stroke-color' : 'stroke-color';
  const stroke =
    family !== 'polylines' && variable(strokeChannel, 'constant_rgba')
      ? evaluateColor(style.mappings.get(strokeChannel)!)
      : undefined;
  const color = alpha
    ? features.map((feature) =>
        rgba([0, 0, 0, Math.max(0, Math.min(1, alpha(feature)))]),
      )
    : colors && features.map((feature) => rgba(colors(feature)));
  const strokeColor =
    stroke && features.map((feature) => rgba(stroke(feature)));
  const pointSize = family === 'points' ? range('circle-radius') : undefined;
  const pointStrokeWidth =
    family === 'points' ? range('circle-stroke-width') : undefined;
  const polylinesWidth =
    family === 'polylines' ? range('stroke-width') : undefined;
  const borderWidth = family === 'polygons' ? range('stroke-width') : undefined;
  return color ||
    strokeColor ||
    pointSize ||
    pointStrokeWidth ||
    polylinesWidth ||
    borderWidth
    ? {
        color,
        strokeColor,
        pointSize,
        pointStrokeWidth,
        polylinesWidth,
        borderWidth,
      }
    : undefined;
}

function choice<T extends string>(
  value: string | undefined,
  accepted: readonly T[],
): T | undefined {
  return accepted.find((candidate) => candidate === value);
}

export function resolveVectorLabels(
  style: ConstantStyle,
  collection: Collection,
  zoom?: number,
) {
  const text = style.mappings.get('text-value');
  if (!text) return undefined;
  const evaluate = compileChannel<string | number | undefined>(
    text,
    ({ field, scale }) => {
      if (scale.scheme === 'constant_str') return () => scale.params.value;
      return (feature) => {
        const value: unknown =
          field !== undefined ? feature.properties?.[field] : undefined;
        return typeof value === 'string' || typeof value === 'number'
          ? value
          : undefined;
      };
    },
    undefined,
    zoom,
  );

  const getString = (channel: string) => {
    const scale = style.mappings.get(channel)?.[0].scale;
    return scale?.scheme === 'constant_str' ? scale.params.value : undefined;
  };
  const getNumber = (channel: string) => {
    const scale = style.mappings.get(channel)?.[0].scale;
    return scale?.scheme === 'constant_num' ? scale.params.value : undefined;
  };
  const getColor = (channel: string) => {
    const scale = style.mappings.get(channel)?.[0].scale;
    return scale?.scheme === 'constant_rgba'
      ? hexColor(scale.params.value)
      : undefined;
  };

  const property = '__autarkLabelText';
  const font = getString('text-font');
  const fontFamily = getString('text-font-family');
  const explicitSize = getNumber('text-font-size');
  const labelled: Collection = {
    ...collection,
    features: collection.features.map((feature) => ({
      ...feature,
      properties: { ...feature.properties, [property]: evaluate(feature) },
    })),
  };
  return {
    collection: labelled,
    style: {
      property,
      font,
      fontFamily,
      fontSize: explicitSize ?? (font && !fontFamily ? undefined : 10),
      fillColor: getColor('text-fill-color') ?? '#333',
      haloColor: getColor('text-stroke-color') ?? '#ffffff',
      haloWidth: (getNumber('text-stroke-width') ?? 3) / 2,
      placement: choice(getString('text-placement'), [
        'point',
        'line',
      ] as const),
      align: choice(getString('text-align'), [
        'center',
        'left',
        'right',
        'start',
        'end',
      ] as const),
      baseline: choice(getString('text-baseline'), [
        'top',
        'hanging',
        'middle',
        'alphabetic',
        'ideographic',
        'bottom',
      ] as const),
    },
  };
}

export function vectorCollection(data: unknown) {
  const value = (typeof data === 'string' ? JSON.parse(data) : data) as
    | Collection
    | Feature
    | undefined;
  const features =
    value?.type === 'FeatureCollection'
      ? value.features
      : value?.type === 'Feature'
        ? [value]
        : undefined;
  if (!Array.isArray(features)) {
    throw new Error('Autark requires a GeoJSON feature or feature collection.');
  }

  const groups = new Map<GeometryFamily, GeometryGroup>();
  const append = (
    geometry: Geometry | null,
    feature: Feature,
    index: number,
  ) => {
    if (geometry === null) return;
    let family: GeometryFamily;
    switch (geometry?.type) {
      case 'Point':
      case 'MultiPoint':
        family = 'points';
        break;
      case 'LineString':
      case 'MultiLineString':
        family = 'polylines';
        break;
      case 'Polygon':
      case 'MultiPolygon':
        family = 'polygons';
        break;
      case 'GeometryCollection':
        for (const child of geometry.geometries) append(child, feature, index);
        return;
      default:
        throw new Error('The GeoJSON feature has an invalid geometry type.');
    }
    let group = groups.get(family);
    if (!group) {
      group = {
        family,
        collection: { type: 'FeatureCollection', features: [] },
        sourceIndices: [],
      };
      groups.set(family, group);
    }
    group.collection.features.push({ ...feature, geometry });
    group.sourceIndices.push(index);
  };
  features.forEach((feature, index) => {
    if (feature?.type !== 'Feature')
      throw new Error('Invalid GeoJSON feature.');
    append(feature.geometry, feature, index);
  });
  return {
    features,
    groups: GEOMETRY_FAMILIES.flatMap((family) => groups.get(family) ?? []),
  };
}
