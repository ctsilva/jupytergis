const path = require('node:path');
const base = require('./playwright.config.js');

const run = process.env.JGIS_AUTARK_PUBLISHED_RUN;
if (!run)
  throw new Error(
    'Run node run-autark-published.mjs to prepare the isolated SDK.',
  );

const port = Number(process.env.JGIS_AUTARK_PUBLISHED_PORT ?? 8890);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('JGIS_AUTARK_PUBLISHED_PORT must indicate a valid port.');
}

const url = `http://127.0.0.1:${port}`;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
module.exports = {
  ...base,
  testDir: __dirname,
  testMatch: [
    /tests[\\/]autark-renderer\.spec\.ts$/,
    /autark-published\.rc3\.ts$/,
  ],
  grep: /switches a document from OpenLayers to Autark and back|a viewer without WebGPU|@published-autark/,
  outputDir: path.join(run, 'results'),
  reporter: 'list',
  retries: 0,
  timeout: 90000,
  use: {
    ...base.use,
    baseURL: url,
    launchOptions: {
      ...(executablePath ? { executablePath } : {}),
      args: ['--enable-unsafe-webgpu'],
    },
    video: 'off',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'jupyter lab --config jupyter_server_autark_published_config.py',
    cwd: __dirname,
    url: url + '/lab',
    timeout: 120000,
    reuseExistingServer: false,
    env: {
      JGIS_EXPOSE_MAPS: '1',
      JGIS_AUTARK_PUBLISHED_RUN: run,
      JGIS_AUTARK_PUBLISHED_PORT: String(port),
      JUPYTER_CONFIG_DIR: path.join(run, 'config'),
      JUPYTER_DATA_DIR: path.join(run, 'data'),
      JUPYTER_RUNTIME_DIR: path.join(run, 'runtime'),
    },
  },
};
