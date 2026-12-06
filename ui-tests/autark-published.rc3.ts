import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './tests/utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

test('@published-autark rc.3 renders XYZ and excludes unavailable vector tile capabilities', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../examples/pmtiles-raster.jGIS'),
      'utf8',
    ),
  );
  const [basemap, archive] = doc.layerTree;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.layerTree = [basemap, 'vector'];
  doc.options.mapAdapter = 'autark';
  doc.layers.vector = {
    name: 'Pinned MVT test',
    type: 'VectorTileLayer',
    visible: true,
    parameters: { source: 'vector', opacity: 1 },
  };
  doc.sources.vector = {
    name: 'Pinned MVT test source',
    type: 'VectorTileSource',
    parameters: {
      url: '/autark-rc3-vector/{z}/{x}/{y}.pbf',
      minZoom: 0,
      maxZoom: 18,
    },
  };
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-rc3-xyz/{z}/{x}/{y}.png';
  await page.route('**/autark-rc3-xyz/**', (route) =>
    route.fulfill({
      path: path.resolve(
        __dirname,
        '../packages/base/layer_gallery_thumbnails/OpenStreetMap-Mapnik.png',
      ),
      contentType: 'image/png',
    }),
  );
  let vectorRequests = 0;
  await page.route('**/autark-rc3-vector/**', (route) => {
    vectorRequests++;
    return route.fulfill({ status: 404 });
  });
  const name = 'autark-pinned-rc3.jGIS';
  const file = `${tmpPath}/${name}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', file);
  await page.filebrowser.open(file);
  await expect(
    page.getByRole('button', { name: /^Map renderer:/ }),
  ).toContainText('Autark');
  const key = await mapKeyForFile(page, name);
  await waitForMapReady(page, key);
  const map = await page.evaluate(
    ({ key, basemap }) => {
      const live = (window as any).jupytergisMaps[key];
      return {
        vector: typeof live.loadVectorTiles,
        cog: typeof live.setTileColorStyle,
        xyz: live.getTileStats?.(basemap)?.readyTiles,
      };
    },
    { key, basemap },
  );
  expect(map.vector).toBe('undefined');
  expect(map.cog).toBe('undefined');
  expect(map.xyz).toBeGreaterThan(0);
  await expect(
    page
      .locator('.jp-gis-layer')
      .filter({ hasText: 'Pinned MVT test' })
      .getByTitle('This layer cannot be shown on this map'),
  ).toBeDisabled();
  expect(vectorRequests).toBe(0);
  await page
    .getByRole('dialog', { name: /^Failed to load layer/ })
    .getByRole('button', { name: 'Close' })
    .click();
  await page.getByRole('button', { name: /^Map renderer:/ }).click();
  const dialog = page.getByRole('dialog');
  for (const label of [
    /^Feature store/,
    /^GeoJSON \(Deck\.gl\)/,
    /^Heatmap/,
    /^Point Clustering/,
    /^OpenEO/,
    /^GeoPackage \(raster\)/,
  ]) {
    await expect(
      dialog
        .getByRole('row', { name: label })
        .getByRole('cell')
        .last()
        .locator('[aria-label="Not supported"]'),
    ).toBeVisible();
  }
});

test('@published-autark rc.3 draws the constant France GeoJSON style', async ({
  page,
  request,
  tmpPath,
}) => {
  const examples = path.resolve(__dirname, '../examples');
  const doc = JSON.parse(
    readFileSync(path.join(examples, 'maplibre/geojson.jGIS'), 'utf8'),
  );
  const [basemap, regions] = doc.layerTree;
  const fill = [220, 30, 70, 1];
  doc.layers[regions].parameters.symbologyState = {
    layers: [
      {
        id: 'polygon',
        rules: [
          {
            id: 'constant-fill',
            mappings: [
              {
                encodings: ['fill-color'],
                scale: { scheme: 'constant_rgba', params: { value: fill } },
              },
            ],
          },
        ],
      },
    ],
  };
  Object.assign(doc.options, {
    mapAdapter: 'autark',
    longitude: 2.35,
    latitude: 48.86,
    zoom: 6,
  });
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-rc3-xyz/{z}/{x}/{y}.png';
  await page.route('**/autark-rc3-xyz/**', (route) =>
    route.fulfill({
      path: path.resolve(
        __dirname,
        '../packages/base/layer_gallery_thumbnails/OpenStreetMap-Mapnik.png',
      ),
      contentType: 'image/png',
    }),
  );
  const contents = galata.newContentsHelper(request);
  await contents.uploadFile(
    path.join(examples, 'data/france_regions.geojson'),
    `${tmpPath}/data/france_regions.geojson`,
  );
  const filename = 'autark-pinned-france.jGIS';
  const documentPath = `${tmpPath}/maps/${filename}`;
  await contents.uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);

  const point = await page.evaluate(
    (id) => (window as any).jupytergisMaps[id].lonLatToScreen(2.35, 48.86),
    key,
  );
  expect(point).not.toBeNull();
  const canvas = page.locator('[data-jgis-map] canvas');
  const box = (await canvas.boundingBox())!;
  await expect
    .poll(async () => {
      const screenshot = await page.screenshot({
        clip: {
          x: Math.floor(box.x + point[0]),
          y: Math.floor(box.y + point[1]),
          width: 1,
          height: 1,
        },
      });
      return page.evaluate(async (png) => {
        const image = await createImageBitmap(
          await (await fetch(`data:image/png;base64,${png}`)).blob(),
        );
        const context = new OffscreenCanvas(1, 1).getContext('2d')!;
        context.drawImage(image, 0, 0);
        image.close();
        return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
      }, screenshot.toString('base64'));
    })
    .toEqual(fill.slice(0, 3));
});
