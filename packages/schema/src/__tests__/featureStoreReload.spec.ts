import { JupyterGISModel } from '../model';
import type { IFeatureStoreFeature } from '../types';

const originalDocument = globalThis.document;
beforeAll(() => {
  globalThis.document = { querySelectorAll: () => [] } as unknown as Document;
});
afterAll(() => {
  globalThis.document = originalDocument;
});

test('reloading a project preserves pending collaborative feature-store edits', () => {
  const model = new JupyterGISModel({});
  try {
    model.sharedModel.addSource('source', {
      type: 'FeatureStoreSource',
      name: 'Features',
      parameters: {
        storeId: 'store',
        baselineVersion: 0,
        tileUrlTemplate: '/tiles/{z}/{x}/{y}',
      },
    });
    const feature: IFeatureStoreFeature = {
      id: 'point',
      geometry: { type: 'Point', coordinates: [1, 2] },
      props: {},
      updatedAt: '2026-12-06T00:00:00Z',
      updatedBy: 'test',
    };
    expect(model.setFeatureStoreFeature('store', feature)).toEqual({
      ok: true,
    });
    const project = model.toString();
    expect(JSON.parse(project)).not.toHaveProperty('featureStores');
    model.fromString(project);
    expect(model.getFeatureStore('store')?.features.point).toEqual(feature);
  } finally {
    model.dispose();
  }
});
