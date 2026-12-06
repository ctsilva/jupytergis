import { AUTARK_FEATURES } from '../../mapAdapterFeatures';
import type { IMapAdapterRegistration } from '../../mapAdapterRegistry';

async function prepareFeatures() {
  const { autarkFeatures } = await import('./capabilities');
  autarkRegistration.features = autarkFeatures;
  return autarkFeatures;
}

export const autarkRegistration: IMapAdapterRegistration = {
  experimental: true,
  features: AUTARK_FEATURES,
  prepareFeatures,
  async create(model) {
    const { AutarkAdapter } = await import('./autarkAdapter');
    await prepareFeatures();
    return new AutarkAdapter(model);
  },
};
