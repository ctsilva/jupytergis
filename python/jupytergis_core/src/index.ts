import {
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

export * from './factory';
export default [
  rendererRegistryPlugin,
  trackerPlugin,
  jgisPlugin,
  formSchemaRegistryPlugin,
  externalCommandRegistryPlugin,
  layerBrowserRegistryPlugin,
  annotationPlugin,
  openEOTokensPlugin,
  tourPlugin,
];
