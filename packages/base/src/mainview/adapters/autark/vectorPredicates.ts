import type {
  IJGISFilterItem,
  IJGISLayer,
  IPredicate,
} from '@jupytergis/schema';

import type { Collection } from './vectorLayer';

type Feature = Collection['features'][number];
type Group = { when?: IPredicate[]; whenOp?: 'all' | 'any' };

export interface VectorGuard {
  matches(feature: Feature, zoom?: number): boolean;
  usesZoom: boolean;
  zoomKey(zoom?: number): string;
}

function zoomMatches(
  predicate: Extract<IPredicate, { type: 'zoomRange' }>,
  zoom?: number,
): boolean {
  if (predicate.minZoom === undefined && predicate.maxZoom === undefined)
    return true;
  return (
    zoom !== undefined &&
    zoom >= (predicate.minZoom ?? -Infinity) &&
    zoom <= (predicate.maxZoom ?? Infinity)
  );
}

function compare(left: unknown, operator: string, right: unknown): boolean {
  if (operator === '==') return left === right;
  if (operator === '!=') return left !== right;
  if (!isComparable(left) || !isComparable(right)) return false;
  const [a, b] =
    typeof left === 'string' && typeof right === 'string'
      ? [left, right]
      : [Number(left), Number(right)];
  switch (operator) {
    case '>':
      return a > b;
    case '<':
      return a < b;
    case '>=':
      return a >= b;
    case '<=':
      return a <= b;
    default:
      return false;
  }
}

function isComparable(
  value: unknown,
): value is number | string | boolean | null {
  return (
    value === null || ['number', 'string', 'boolean'].includes(typeof value)
  );
}

function guardPredicate(predicate: IPredicate): VectorGuard['matches'] {
  switch (predicate.type) {
    case 'geometryType':
      return (feature) =>
        feature.geometry?.type.replace(/^Multi/, '') === predicate.value;
    case 'hasField':
      return (feature) =>
        feature.properties != null &&
        Object.prototype.hasOwnProperty.call(
          feature.properties,
          predicate.field,
        );
    case 'fieldEquals':
      return (feature) =>
        feature.properties?.[predicate.field] === predicate.value;
    case 'fieldCompare':
      return (feature) =>
        compare(
          feature.properties?.[predicate.field],
          predicate.op,
          predicate.value,
        );
    case 'between':
      return (feature) => {
        const value: unknown = feature.properties?.[predicate.field];
        return (
          compare(value, '>=', predicate.min) &&
          compare(value, '<=', predicate.max)
        );
      };
    case 'zoomRange':
      return (_, zoom) => zoomMatches(predicate, zoom);
  }
}

export function compileVectorGuard({
  when,
  whenOp = 'all',
}: Group): VectorGuard | undefined {
  if (!when?.length) return undefined;
  const predicates = when.map(guardPredicate);
  const zoomRanges = when.filter((predicate) => predicate.type === 'zoomRange');
  return {
    usesZoom: zoomRanges.length > 0,
    zoomKey: (zoom) =>
      zoomRanges
        .map((predicate) => Number(zoomMatches(predicate, zoom)))
        .join(''),
    matches:
      whenOp === 'any'
        ? (feature, zoom) =>
            predicates.some((predicate) => predicate(feature, zoom))
        : (feature, zoom) =>
            predicates.every((predicate) => predicate(feature, zoom)),
  };
}

export function splitLayerGuard(group: Group | undefined) {
  const ranges =
    group?.when?.filter((predicate) => predicate.type === 'zoomRange') ?? [];
  if (
    ranges.length === 0 ||
    (group?.whenOp === 'any' && (group.when?.length ?? 0) > 1)
  ) {
    return {
      guard: group && compileVectorGuard(group),
      minZoom: undefined,
      maxZoom: undefined,
    };
  }
  const mins = ranges.flatMap((range) =>
    range.minZoom === undefined ? [] : [range.minZoom],
  );
  const maxs = ranges.flatMap((range) =>
    range.maxZoom === undefined ? [] : [range.maxZoom],
  );
  return {
    guard: compileVectorGuard({
      when: group?.when?.filter((predicate) => predicate.type !== 'zoomRange'),
    }),
    minZoom: mins.length > 0 ? Math.max(...mins) : undefined,
    maxZoom: maxs.length > 0 ? Math.min(...maxs) : undefined,
  };
}

function matchesFilter(feature: Feature, filter: IJGISFilterItem): boolean {
  const value: unknown = feature.properties?.[filter.feature];
  if (filter.operator !== 'between')
    return compare(value, filter.operator, filter.value);
  return (
    compare(value, '>=', filter.betweenMin) &&
    compare(value, '<=', filter.betweenMax)
  );
}

/** Return hidden source feature indices in the rendered geometry group. */
export function vectorSkippedFeatures(
  layer: IJGISLayer,
  { guard }: { guard?: VectorGuard },
  collection: Collection,
  zoom?: number,
): number[] {
  const filters = layer.filters?.logicalOp
    ? layer.filters.appliedFilters
    : undefined;
  if (!guard && !filters?.length) return [];
  const skipped: number[] = [];
  const any = layer.filters?.logicalOp === 'any';
  for (const [index, feature] of collection.features.entries()) {
    if (guard && !guard.matches(feature, zoom)) {
      skipped.push(index);
    } else if (filters?.length) {
      const match = (filter: IJGISFilterItem) => matchesFilter(feature, filter);
      if (!(any ? filters.some(match) : filters.every(match)))
        skipped.push(index);
    }
  }
  return skipped;
}
