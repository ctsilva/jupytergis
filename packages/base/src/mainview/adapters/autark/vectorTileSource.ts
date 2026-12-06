import type {
  IEncodingRule,
  IGrammarLayer,
  IGrammarSymbologyState,
  IJGISLayer,
  IJGISSource,
  IVectorTileSource,
  RGBA,
} from '@jupytergis/schema';
import type { LayerRenderInfo } from '@urban-toolkit/autk-map';

import { STOP_UNDEFINED } from '@/src/features/layers/symbology/styleBuilder';

import { browserHeaders, xyzTemplate } from './rasterSource';
import {
  constantVectorStyle,
  GEOMETRY_FAMILIES,
  geometryStyle,
  hexColor,
  type GeometryFamily,
} from './vectorLayer';

type ResolveTileUrl = (url: string, headers?: string) => Promise<string>;
type Credit = string | { text: string; url: string };
type Hex = `#${string}`;

export type AutarkVectorTileSource = {
  attribution: Credit;
  minZoom: number;
  maxZoom: number;
  headers?: HeadersInit;
  credentials?: RequestCredentials;
} & ({ archiveUrl: string } | { urlTemplate: string });

export interface AutarkVectorTileOptions {
  source: AutarkVectorTileSource;
  sourceLayer?: string;
  type: GeometryFamily;
  opacity?: number;
  property?: string;
  featureIdProperty?: string;
  propertyCategories?: readonly (string | number | boolean | undefined)[];
  colorMap?: {
    explicitStops: {
      stops: { value: number; color: Hex; label?: string }[];
      interpolation: 'step' | 'linear';
      fallback: Hex;
    };
  };
}

export interface AutarkVectorTilePlan {
  family: GeometryFamily;
  options: AutarkVectorTileOptions;
  renderInfo: Partial<LayerRenderInfo>;
}

const geometryNames = {
  polygons: new Set(['Polygon', 'MultiPolygon']),
  polylines: new Set(['LineString', 'MultiLineString']),
  points: new Set(['Point', 'MultiPoint']),
} satisfies Record<GeometryFamily, Set<string>>;

const styleEncoding = {
  polygons: 'fill-color',
  polylines: 'stroke-color',
  points: 'circle-fill-color',
} satisfies Record<GeometryFamily, string>;

function isArchive(url: string): boolean {
  return /\.pmtiles(?:\.gz)?(?:$|[?#])/i.test(url);
}

function credit(text: string): Credit {
  const node = new DOMParser().parseFromString(text, 'text/html').body;
  const label = node.textContent?.trim() || text;
  const link = node.querySelector('a')?.getAttribute('href');
  return link && /^https?:\/\//i.test(link)
    ? { text: label, url: link }
    : label;
}

function parameters(source: IJGISSource): IVectorTileSource {
  return source.parameters as IVectorTileSource;
}

export async function autarkVectorTileSource(
  source: IJGISSource,
  resolveUrl: ResolveTileUrl,
): Promise<AutarkVectorTileSource> {
  const params = parameters(source);
  const template = xyzTemplate(params);
  const attribution = credit(
    params.attribution?.trim() ||
      params.provider?.trim() ||
      source.name?.trim() ||
      'Custom vector tiles',
  );
  const common = {
    attribution,
    minZoom: params.minZoom ?? 0,
    maxZoom: params.maxZoom ?? 24,
  };
  if (isArchive(template)) {
    // The JupyterGIS XYZ proxy does not expose archive Range response headers.
    return {
      ...common,
      archiveUrl: template,
      headers: browserHeaders(params.httpHeaders),
    };
  }
  const urlTemplate = await resolveUrl(template, params.httpHeaders);
  return {
    ...common,
    urlTemplate,
    ...(urlTemplate === template
      ? { headers: browserHeaders(params.httpHeaders) }
      : {}),
  };
}

function plans(
  layer: IJGISLayer,
  source: AutarkVectorTileSource,
  sourceLayer?: string,
): AutarkVectorTilePlan[] {
  const state = layer.parameters?.symbologyState as
    | (IGrammarSymbologyState & { rules?: IEncodingRule[] })
    | undefined;
  const groups: IGrammarLayer[] =
    state?.layers ??
    (state?.rules?.length ? [{ id: layer.name, rules: state.rules }] : []);
  return GEOMETRY_FAMILIES.flatMap((family) => {
    const matching = groups.filter((group) => {
      const selectors =
        group.when?.filter((test) => test.type === 'geometryType') ?? [];
      if (!selectors.length) return true;
      if (group.whenOp === 'any' && selectors.length !== group.when?.length) {
        throw new Error(
          'Autark cannot stream a vector tile group with mixed disjunctive geometry selectors.',
        );
      }
      return group.whenOp === 'any'
        ? selectors.some((test) => geometryNames[family].has(test.value))
        : selectors.every((test) => geometryNames[family].has(test.value));
    });
    if (groups.length && !matching.length) return [];
    if (matching.length > 1)
      throw new Error(
        'Autark supports one streamed style group per geometry family.',
      );
    const [group] = matching;
    const pipeline = group && {
      ...group,
      when: group.when?.filter((test) => test.type !== 'geometryType'),
    };
    if (
      pipeline?.when?.some((test) => test.type !== 'zoomRange') ||
      (pipeline?.whenOp === 'any' && (pipeline.when?.length ?? 0) > 1) ||
      pipeline?.rules.some((rule) => rule.when?.length)
    ) {
      throw new Error(
        'Autark supports geometry and zoom guards on streamed vector tile layers.',
      );
    }
    const style = constantVectorStyle({
      ...layer,
      parameters: {
        ...layer.parameters,
        symbologyState: { ...state, layers: pipeline ? [pipeline] : [] },
      },
    });
    if ('reason' in style) throw new Error(style.reason);
    const styled = geometryStyle(family, style);
    if ('reason' in styled) throw new Error(styled.reason);
    if ([...style.mappings.keys()].some((key) => key.startsWith('text-'))) {
      throw new Error(
        'Autark does not yet place labels from streamed vector tiles.',
      );
    }
    if (
      [...style.mappings.values()]
        .flat()
        .some(
          ({ scale }) =>
            scale.scheme === 'scalar' || scale.scheme === 'identity',
        )
    ) {
      throw new Error(
        'Autark requires constant sizes and opacities on streamed vector tiles.',
      );
    }
    if (
      styled.renderInfo.minZoom !== undefined &&
      styled.renderInfo.maxZoom !== undefined &&
      styled.renderInfo.minZoom > styled.renderInfo.maxZoom
    ) {
      throw new Error(
        'The streamed vector tile style has nonoverlapping zoom ranges.',
      );
    }

    const options: AutarkVectorTileOptions = {
      source,
      sourceLayer,
      type: family,
      opacity: styled.renderInfo.opacity,
    };
    const mapping = style.thematic.get(styleEncoding[family]);
    if (mapping) {
      options.property = mapping.field;
      const { scale } = mapping;
      const fallback = hexColor(
        (scale.params.fallback ?? [0, 0, 0, 0]) as RGBA,
      );
      if (scale.scheme === 'colorMap') {
        const unique = new Map<number, Hex>();
        for (const { stop, color } of scale.params.colorStops ?? []) {
          if (Number.isFinite(stop)) unique.set(stop, hexColor(color as RGBA));
        }
        if (unique.size < 2) {
          throw new Error(
            'Numeric color styling on streamed tiles requires at least two stored stops.',
          );
        }
        const stops = [...unique]
          .sort(([a], [b]) => a - b)
          .map(([value, color]) => ({ value, color }));
        options.colorMap = {
          explicitStops: { stops, interpolation: 'linear', fallback },
        };
      } else {
        const categories = new Map<
          string | number | boolean | undefined,
          Hex
        >();
        for (const { stop, color } of scale.params.colorStops ?? []) {
          const key = stop === STOP_UNDEFINED ? undefined : stop;
          if (
            key === undefined ||
            typeof key === 'number' ||
            typeof key === 'string' ||
            typeof key === 'boolean'
          ) {
            if (!categories.has(key))
              categories.set(key, hexColor(color as RGBA));
          }
        }
        if (!categories.size)
          throw new Error(
            'Categorical vector tile styling requires stored categories.',
          );
        options.propertyCategories = [...categories.keys()];
        const stops = [...categories].map(([key, color], value) => ({
          value,
          color,
          label: key === undefined ? 'Missing' : String(key),
        }));
        options.colorMap = {
          explicitStops: { stops, interpolation: 'step', fallback },
        };
      }
    }
    return [{ family, options, renderInfo: styled.renderInfo }];
  });
}

export function autarkVectorTilePlans(
  layer: IJGISLayer,
  source: AutarkVectorTileSource,
  sourceLayer?: string,
): AutarkVectorTilePlan[] {
  return plans(layer, source, sourceLayer?.trim() || undefined);
}

export function unsupportedAutarkVectorTiles(
  layer: IJGISLayer,
  source?: IJGISSource,
): string | undefined {
  if (layer.type !== 'VectorTileLayer' || source?.type !== 'VectorTileSource') {
    return 'Autark requires an MVT template or PMTiles archive for vector tile layers.';
  }
  if (layer.filters?.appliedFilters?.length) {
    return 'Autark does not apply document filters to streamed vector tiles.';
  }
  const props = parameters(source);
  const url = xyzTemplate(props);
  if (
    !/^(https?:\/\/|\/(?!\/))/i.test(url) ||
    (!isArchive(url) &&
      (!url.includes('{z}') ||
        !url.includes('{x}') ||
        (!url.includes('{y}') && !url.includes('{reverseY}')) ||
        /\{(?!(?:z|x|y|reverseY)\})[^}]*\}/.test(url)))
  ) {
    return 'Autark requires an HTTP vector tile template or PMTiles archive.';
  }
  if ((layer.parameters as { declutter?: boolean } | undefined)?.declutter) {
    return 'Autark does not declutter streamed vector symbols.';
  }
  try {
    const resolved = {
      attribution: 'Vector tiles',
      minZoom: props.minZoom ?? 0,
      maxZoom: props.maxZoom ?? 24,
    };
    plans(
      layer,
      isArchive(url)
        ? { ...resolved, archiveUrl: url }
        : { ...resolved, urlTemplate: url },
      props.sourceLayer,
    );
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return undefined;
}
