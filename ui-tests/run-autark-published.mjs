import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const uiTests = dirname(fileURLToPath(import.meta.url));
const root = resolve(uiTests, '..');
const require = createRequire(import.meta.url);
const core = resolve(root, 'python/jupytergis_core');
const lab = resolve(root, 'python/jupytergis_lab/jupytergis_lab/labextension');
const expected = '@urban-toolkit/autk-map@5.0.0-rc.3';

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with ${result.status ?? result.signal}`);
  }
  return result.stdout;
}

for (const required of [
  resolve(root, 'packages/base/lib/index.js'),
  resolve(core, 'lib/index.js'),
  resolve(lab, 'package.json'),
]) {
  if (!existsSync(required))
    throw new Error(
      `Build JupyterGIS before running this test. Missing ${required}.`,
    );
}

mkdirSync(resolve(root, '.cache'), { recursive: true });
const workspace = mkdtempSync(resolve(root, '.cache/autark-published-'));
console.warn(`Isolated Autark browser test files are under ${workspace}`);
cpSync(core, workspace, {
  recursive: true,
  filter: (path) =>
    !['node_modules', 'labextension', 'tsconfig.tsbuildinfo'].includes(
      basename(path),
    ),
});
const packageModules = resolve(core, 'node_modules');
symlinkSync(
  existsSync(packageModules) ? packageModules : resolve(root, 'node_modules'),
  resolve(workspace, 'node_modules'),
  'junction',
);

const registry = resolve(workspace, 'registry');
mkdirSync(registry);
const provided = process.env.JGIS_AUTARK_RC3_TARBALL;
const archive = provided
  ? resolve(provided)
  : resolve(
      registry,
      JSON.parse(
        run(
          'npm',
          [
            'pack',
            expected,
            '--ignore-scripts',
            '--registry=https://registry.npmjs.org',
            '--pack-destination',
            registry,
            '--json',
          ],
          {
            cwd: registry,
            stdio: ['ignore', 'pipe', 'inherit'],
            encoding: 'utf8',
          },
        ),
      )[0].filename,
    );
run('tar', ['-xzf', archive, '--strip-components=1', '-C', registry]);
const sdk = JSON.parse(readFileSync(resolve(registry, 'package.json'), 'utf8'));
if (`${sdk.name}@${sdk.version}` !== expected) {
  throw new Error(`Expected ${expected}, received ${sdk.name}@${sdk.version}.`);
}

const webpack = resolve(workspace, 'webpack.config.js');
const config = readFileSync(webpack, 'utf8');
if (!config.includes('    alias: {'))
  throw new Error(
    'The core Rspack config no longer has its expected alias block.',
  );
const entry = resolve(registry, 'dist/autk-map.js');
writeFileSync(
  webpack,
  config.replace(
    '    alias: {',
    () =>
      `    alias: {\n      '@urban-toolkit/autk-map$': ${JSON.stringify(entry)},`,
  ),
);
run('jupyter-builder', ['build', '--development', 'True', '.'], {
  cwd: workspace,
});

const coreOutput = resolve(workspace, 'jupytergis_core/labextension');
for (const file of [
  'sql.js/dist/sql-wasm-browser.wasm',
  'maplibre-gl/dist/maplibre-gl-worker.mjs',
  'maplibre-gl/dist/maplibre-gl-shared.mjs',
]) {
  copyFileSync(
    resolve(root, 'node_modules', file),
    resolve(coreOutput, 'static', basename(file)),
  );
}

const runDir = resolve(workspace, 'smoke');
const extensions = resolve(runDir, 'labextensions/@jupytergis');
mkdirSync(extensions, { recursive: true });
symlinkSync(coreOutput, resolve(extensions, 'jupytergis-core'), 'junction');
symlinkSync(lab, resolve(extensions, 'jupytergis-lab'), 'junction');
for (const directory of [
  'config',
  'data',
  'documents',
  'runtime',
  'workspaces',
]) {
  mkdirSync(resolve(runDir, directory), { recursive: true });
}

run(
  process.execPath,
  [
    require.resolve('@playwright/test/cli'),
    'test',
    '--config',
    'playwright-autark-published.config.js',
    '--browser',
    'chromium',
    '--workers',
    '1',
    ...process.argv.slice(2),
  ],
  { cwd: uiTests, env: { ...process.env, JGIS_AUTARK_PUBLISHED_RUN: runDir } },
);
