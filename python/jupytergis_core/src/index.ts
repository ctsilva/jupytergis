import {
  autarkRegistration,
  IMapAdapterRegistry,
  mapAdapterRegistry,
} from '@jupytergis/base';
import type { JupyterFrontEndPlugin } from '@jupyterlab/application';

import jgisPlugin from './jgisplugin/plugins';
import {
  externalCommandRegistryPlugin,
  formSchemaRegistryPlugin,
  layerBrowserRegistryPlugin,
  trackerPlugin,
  annotationPlugin,
  openEOTokensPlugin,
} from './plugin';
import tourPlugin from './tour';

const rendererRegistryPlugin: JupyterFrontEndPlugin<IMapAdapterRegistry> = {
  id: 'jupytergis:core:renderer-registry',
  autoStart: true,
  provides: IMapAdapterRegistry,
  activate: () => mapAdapterRegistry,
};

// This registration can move into a separate labextension without changing the host.
const autarkPlugin: JupyterFrontEndPlugin<void> = {
  id: 'jupytergis:autark:renderer',
  autoStart: true,
  requires: [IMapAdapterRegistry],
  activate: (_app, registry: IMapAdapterRegistry) =>
    registry.register('autark', autarkRegistration),
};

export * from './factory';
export default [
  rendererRegistryPlugin,
  autarkPlugin,
  trackerPlugin,
  jgisPlugin,
  formSchemaRegistryPlugin,
  externalCommandRegistryPlugin,
  layerBrowserRegistryPlugin,
  annotationPlugin,
  openEOTokensPlugin,
  tourPlugin,
];
