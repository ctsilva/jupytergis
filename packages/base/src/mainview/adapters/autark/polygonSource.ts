import type { FeatureCollection, Polygon, Position } from 'geojson';

import { compileGetter, DEFAULT_POLYGON_FIELD } from '../recordAccessor';

function isPosition(value: unknown): value is Position {
  return (
    Array.isArray(value) &&
    (value.length === 2 || value.length === 3) &&
    value.every((ordinate) => Number.isFinite(ordinate))
  );
}

function closeRing(value: unknown): Position[] | undefined {
  if (!Array.isArray(value) || !value.every(isPosition)) return;
  if (new Set(value.map(([x, y]) => `${x},${y}`)).size < 3) return;
  const ring = value.map((position) => [...position]);
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (
    first.length !== last.length ||
    first.some((ordinate, index) => ordinate !== last[index])
  ) {
    ring.push([...first]);
  }
  return ring;
}

export function polygonCollection(
  data: unknown,
  polygonField?: string,
): FeatureCollection<Polygon> {
  const field = polygonField?.trim() || DEFAULT_POLYGON_FIELD;
  const getPolygon = compileGetter(field);
  if (!Array.isArray(data)) {
    throw new Error('A polygon source requires a JSON array of records.');
  }
  const features: FeatureCollection<Polygon>['features'] = [];
  for (const record of data) {
    if (!record || typeof record !== 'object' || Array.isArray(record))
      continue;
    const polygon = getPolygon(record);
    if (!Array.isArray(polygon) || !polygon.length) continue;
    const rings = (isPosition(polygon[0]) ? [polygon] : polygon).map(closeRing);
    if (!rings.every((ring) => ring !== undefined)) continue;
    features.push({
      type: 'Feature',
      properties: record,
      geometry: { type: 'Polygon', coordinates: rings },
    });
  }
  if (data.length && !features.length) {
    throw new Error(
      `No polygon source records have a valid ring at "${field}".`,
    );
  }
  return { type: 'FeatureCollection', features };
}
