import type { IGeoJsonLayer, IJGISLayer } from '@jupytergis/schema';
import type { LayerRenderInfo } from '@urban-toolkit/autk-map';

import {
  grammarToDeckAccessors,
  type DeckColor,
  type DeckColorAccessor,
  type DeckNumberAccessor,
} from '../deckgl/grammarToDeckAccessors';
import {
  type Collection,
  type GeometryFamily,
  type resolveVectorFeatureStyle,
  type vectorCollection,
} from './vectorLayer';
import { vectorSkippedFeatures } from './vectorPredicates';

const black: DeckColor = [0, 0, 0, 255];
const heightProperty = '__jgisDeckHeight';
const baseProperty = '__jgisDeckBase';
const defaultElevation = 1000;

export const deckExtrusionOptions = {
  buildingsZeroHeight: false,
  buildingExtrusion: { height: heightProperty, baseHeight: baseProperty },
};

type VectorGroup = ReturnType<typeof vectorCollection>['groups'][number];
type Feature = Collection['features'][number];
type Color = NonNullable<LayerRenderInfo['color']>;
type FeatureStyle = Partial<
  NonNullable<ReturnType<typeof resolveVectorFeatureStyle>>
>;
type DeckRenderInfo = Partial<LayerRenderInfo> & {
  sizeUnits?: 'pixels';
  borderUnits?: 'pixels';
  borderWidth?: number;
  pointStrokeWidth?: number;
  fillOpacity?: number;
  strokeOpacity?: number;
  wireframe?: boolean;
};

interface DeckRenderGroup {
  family: GeometryFamily;
  collection: Collection;
  sourceIndices: number[];
  type: GeometryFamily | 'buildings';
  renderInfo: DeckRenderInfo;
  featureStyle: FeatureStyle;
  skipped: number[];
  zoomSizes?: (unitsPerPixel: number) => DeckRenderInfo;
}

function read<T>(accessor: T | ((feature: unknown) => T), feature: Feature): T {
  return typeof accessor === 'function'
    ? (accessor as (feature: unknown) => T)(feature)
    : accessor;
}

function colorAccessor(accessor: DeckColorAccessor | null) {
  return (feature: Feature): Color => {
    const [r, g, b, alpha] = read(accessor ?? black, feature);
    return { r, g, b, alpha: alpha / 255 };
  };
}

function sizeAccessor(accessor: DeckNumberAccessor) {
  return (feature: Feature) => Math.max(0, read(accessor, feature));
}

function splitExtrusions(
  group: VectorGroup,
  getElevation: DeckNumberAccessor,
  scaleAtLatitude: (latitude: number) => number,
) {
  const ground: VectorGroup = {
    ...group,
    collection: { type: 'FeatureCollection', features: [] },
    sourceIndices: [],
  };
  const raised: VectorGroup = {
    ...group,
    collection: { type: 'FeatureCollection', features: [] },
    sourceIndices: [],
  };
  for (const [index, feature] of group.collection.features.entries()) {
    const geometry = feature.geometry;
    if (geometry?.type !== 'Polygon' && geometry?.type !== 'MultiPolygon')
      continue;
    const elevation = read(getElevation, feature);
    const coord =
      geometry.type === 'Polygon'
        ? geometry.coordinates[0]?.[0]
        : geometry.coordinates[0]?.[0]?.[0];
    if (!coord || !Number.isFinite(elevation) || elevation === 0) {
      ground.collection.features.push(feature);
      ground.sourceIndices.push(group.sourceIndices[index]);
      continue;
    }
    const height = elevation * scaleAtLatitude(coord[1]);
    raised.collection.features.push({
      ...feature,
      // The building mesher recognizes OSM tags, so pass only the resolved elevations.
      properties: {
        [heightProperty]: Math.max(0, height),
        [baseProperty]: Math.min(0, height),
      },
    });
    raised.sourceIndices.push(group.sourceIndices[index]);
  }
  return { ground, raised };
}

/** Compile the saved grammar with the same accessor rules as the Deck.gl adapter. */
export function deckGeoJsonGroups(
  layer: IJGISLayer,
  { features, groups }: ReturnType<typeof vectorCollection>,
  unitsPerPixel: number,
  scaleAtLatitude: (latitude: number) => number,
): DeckRenderGroup[] {
  const {
    symbologyState,
    filled = true,
    stroked = true,
    extruded = false,
    wireframe = false,
    opacity = 1,
  } = layer.parameters as IGeoJsonLayer;
  const style = grammarToDeckAccessors(symbologyState, {
    type: 'FeatureCollection',
    features,
  });
  const fill = colorAccessor(style.getFillColor);
  const stroke = colorAccessor(style.getLineColor);
  const width =
    style.getLineWidth === null ? undefined : sizeAccessor(style.getLineWidth);
  const radius =
    style.getPointRadius === null
      ? undefined
      : sizeAccessor(style.getPointRadius);
  const renderInfo = {
    opacity,
    sizeUnits: 'pixels' as const,
    fillOpacity: 1,
    strokeOpacity: 1,
  };

  return groups.flatMap((group): DeckRenderGroup[] => {
    const { family, collection } = group;
    const { features: data } = collection;
    const skipped = vectorSkippedFeatures(layer, {}, collection);
    const widths = width && Float32Array.from(data, width);
    if (family === 'points') {
      if (!filled && !stroked) return [];
      const zoomSizes = (resolution: number) => ({
        pointSize: 1 / resolution,
        pointStrokeWidth: stroked ? 1 / resolution : 0,
      });
      return [
        {
          ...group,
          type: family,
          skipped,
          zoomSizes: !radius || (stroked && !width) ? zoomSizes : undefined,
          renderInfo: {
            ...renderInfo,
            ...zoomSizes(unitsPerPixel),
            fillOpacity: Number(filled),
          },
          featureStyle: {
            color: filled ? data.map(fill) : undefined,
            strokeColor: stroked ? data.map(stroke) : undefined,
            pointSize: radius && Float32Array.from(data, radius),
            pointStrokeWidth: stroked ? widths : undefined,
          },
        },
      ];
    }
    if (family === 'polylines') {
      const zoomSizes = (resolution: number) => ({
        polylinesWidth: 1 / resolution,
      });
      return [
        {
          ...group,
          type: family,
          skipped,
          zoomSizes: width ? undefined : zoomSizes,
          renderInfo: { ...renderInfo, ...zoomSizes(unitsPerPixel) },
          featureStyle: { color: data.map(stroke), polylinesWidth: widths },
        },
      ];
    }

    let ground = group;
    const layers: DeckRenderGroup[] = [];
    if (extruded) {
      if (!filled && !wireframe) return [];
      const split = splitExtrusions(
        group,
        style.getElevation ?? defaultElevation,
        scaleAtLatitude,
      );
      ground = split.ground;
      const { raised } = split;
      if (raised.collection.features.length) {
        const hidden = new Set(
          skipped.map((index) => group.sourceIndices[index]),
        );
        for (const [show, edges] of [
          [filled, false],
          [wireframe, true],
        ] as const) {
          if (!show) continue;
          const getColor = edges ? stroke : fill;
          const colors = raised.sourceIndices.map((index) =>
            getColor(features[index]),
          );
          layers.push({
            ...raised,
            type: 'buildings',
            renderInfo: { ...renderInfo, wireframe: edges },
            featureStyle: { color: colors },
            skipped: raised.sourceIndices.flatMap((index, i) =>
              hidden.has(index) || colors[i].alpha <= 0 ? [i] : [],
            ),
          });
        }
      }
    }
    const groundFeatures = ground.collection.features;
    const showBorders = extruded ? wireframe : stroked;
    const showFill = filled;
    if (groundFeatures.length && (showFill || showBorders)) {
      const zoomSizes = (resolution: number) => ({
        borderWidth: 1 / resolution,
      });
      layers.unshift({
        ...ground,
        type: 'polygons',
        zoomSizes: showBorders && !width ? zoomSizes : undefined,
        renderInfo: {
          ...renderInfo,
          ...zoomSizes(unitsPerPixel),
          borderUnits: 'pixels',
          fillOpacity: Number(showFill),
          showBorders,
        },
        featureStyle: {
          color: showFill ? groundFeatures.map(fill) : undefined,
          strokeColor: showBorders ? groundFeatures.map(stroke) : undefined,
          borderWidth:
            showBorders && width
              ? Float32Array.from(groundFeatures, width)
              : undefined,
        },
        skipped: vectorSkippedFeatures(layer, {}, ground.collection),
      });
    }
    return layers;
  });
}
