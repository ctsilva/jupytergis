import type { MapChange } from '@jupyter/ydoc';
import type { IJGISOptions } from '@jupytergis/schema';

import { normalizeSharedRendererZoom } from '../mapAdapterRegistry';

test('two views of one shared renderer change convert the zoom once', () => {
  let options: IJGISOptions = { mapAdapter: 'maplibre', zoom: 6 };
  const model = {
    getOptions: () => options,
    setOptions: jest.fn((patch: IJGISOptions) => {
      options = { ...options, ...patch };
    }),
  };
  const changes: MapChange = new Map([
    [
      'mapAdapter',
      { action: 'update', oldValue: 'openlayers', newValue: 'maplibre' },
    ],
  ]);
  normalizeSharedRendererZoom(model, changes);
  normalizeSharedRendererZoom(model, changes);
  expect(options.zoom).toBe(5);
  expect(model.setOptions).toHaveBeenCalledTimes(1);
});

test('a shared switch can supply the new renderer zoom explicitly', () => {
  const model = {
    getOptions: () => ({ mapAdapter: 'maplibre', zoom: 6 }),
    setOptions: jest.fn(),
  };
  const changes: MapChange = new Map([
    [
      'mapAdapter',
      { action: 'update', oldValue: 'openlayers', newValue: 'maplibre' },
    ],
    ['zoom', { action: 'update', oldValue: 6, newValue: 6 }],
  ]);
  normalizeSharedRendererZoom(model, changes);
  expect(model.setOptions).not.toHaveBeenCalled();
});
