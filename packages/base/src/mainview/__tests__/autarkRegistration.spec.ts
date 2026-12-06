jest.mock('@urban-toolkit/autk-map', () => {
  throw new Error('The SDK was loaded during registration.');
});

import { autarkRegistration } from '../adapters/autark/registration';

test('registration can load before the optional Autark runtime', async () => {
  expect(autarkRegistration.features.name).toBe('Autark');
  expect(autarkRegistration.features.sources.VectorTileSource).toBe(false);
  await expect(autarkRegistration.prepareFeatures?.()).rejects.toThrow(
    'The SDK was loaded during registration.',
  );
});
