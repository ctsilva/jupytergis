import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

// One extent-4096 polygon around the map center with the original ID and string attributes.
const tile = Buffer.from(
  'GlgKB3JlZ2lvbnMogCB4AhIcCAcSBAAAAQEYAyIQCcgayBoawAwAAMAMvwwADxoFY2xhc3MaBWxhYmVsIggKBkZvcmVzdCISChBDcm9zc2luZyBSZXNlcnZl',
  'base64',
);

test('Autark renders and identifies a documented MVT layer with a string category', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-vector-tiles.jGIS';
  const path = `${tmpPath}/${filename}`;
  const doc = {
    schemaVersion: '0.6.0',
    layerTree: ['regions'],
    layers: {
      regions: {
        name: 'Streamed regions',
        type: 'VectorTileLayer',
        visible: true,
        parameters: {
          source: 'vector-source',
          opacity: 1,
          symbologyState: {
            layers: [
              {
                id: 'region-style',
                when: [{ type: 'geometryType', value: 'Polygon' }],
                rules: [
                  {
                    id: 'category',
                    fields: ['class'],
                    mappings: [
                      {
                        encodings: ['fill-color'],
                        scale: {
                          scheme: 'categorical',
                          params: {
                            colorStops: [
                              { stop: 'Forest', color: [22, 166, 75, 1] },
                            ],
                            fallback: [0, 0, 0, 0],
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    },
    sources: {
      'vector-source': {
        name: 'Fixture MVT',
        type: 'VectorTileSource',
        parameters: {
          url: '/autark-host-vector-tiles/{z}/{x}/{y}.pbf',
          minZoom: 0,
          maxZoom: 0,
          attribution: 'Vector fixture',
        },
      },
    },
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: 0,
      latitude: 0,
      zoom: 4,
    },
    metadata: {},
    stories: {},
  };

  await page.route('**/autark-host-vector-tiles/**', (route) =>
    route.fulfill({
      body: tile,
      contentType: 'application/vnd.mapbox-vector-tile',
    }),
  );
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', path);
  const vectorRequest = page.waitForResponse(
    '**/autark-host-vector-tiles/0/0/0.pbf',
  );
  await page.filebrowser.open(path);
  const response = await vectorRequest;
  expect(response.ok()).toBe(true);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const canvas = page.locator('[data-jgis-map] canvas');
  await expect
    .poll(async () => {
      const box = (await canvas.boundingBox())!;
      const image = await page.screenshot({
        clip: {
          x: Math.floor(box.x + box.width / 2),
          y: Math.floor(box.y + box.height / 2),
          width: 1,
          height: 1,
        },
      });
      return page.evaluate(async (data) => {
        const bitmap = await createImageBitmap(
          await (await fetch(`data:image/png;base64,${data}`)).blob(),
        );
        const context = new OffscreenCanvas(1, 1).getContext('2d')!;
        context.drawImage(bitmap, 0, 0);
        bitmap.close();
        return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
      }, image.toString('base64'));
    })
    .toEqual([22, 166, 75]);

  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Streamed regions' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const box = (await canvas.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.stringify(
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
        ),
      ),
    )
    .toContain('Crossing Reserve');
});

test('Autark identifies a Tippecanoe PMTiles feature within the layer zoom guard', async ({
  page,
  request,
  tmpPath,
}) => {
  const archive = readFileSync(
    path.resolve(__dirname, '../fixtures/autark-tippecanoe-landmarks.pmtiles'),
  );
  const ranges: string[] = [];
  await page.route('**/autark-host-fixture.pmtiles', (route) => {
    const range = route.request().headers().range;
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? '');
    if (!match) return route.fulfill({ status: 400 });
    const first = Number(match[1]);
    const last = Math.min(Number(match[2]), archive.length - 1);
    ranges.push(match[0]);
    return route.fulfill({
      status: 206,
      headers: {
        'Content-Range': `bytes ${first}-${last}/${archive.length}`,
        ETag: '"tippecanoe-fixture"',
      },
      body: archive.subarray(first, last + 1),
    });
  });

  const doc = {
    schemaVersion: '0.6.0',
    layerTree: ['landmarks'],
    layers: {
      landmarks: {
        name: 'Archive regions',
        type: 'VectorTileLayer',
        visible: true,
        parameters: {
          source: 'archive',
          symbologyState: {
            layers: [
              {
                id: 'regions',
                when: [
                  { type: 'geometryType', value: 'Polygon' },
                  { type: 'zoomRange', minZoom: 4, maxZoom: 8 },
                ],
                rules: [
                  {
                    id: 'fill',
                    mappings: [
                      {
                        encodings: ['fill-color'],
                        scale: {
                          scheme: 'constant_rgba',
                          params: { value: [37, 104, 234, 1] },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
    },
    sources: {
      archive: {
        name: 'Tippecanoe PMTiles',
        type: 'VectorTileSource',
        parameters: {
          url: '/autark-host-fixture.pmtiles',
          minZoom: 2,
          maxZoom: 2,
          sourceLayer: 'landmarks',
          attribution: 'Tippecanoe fixture',
        },
      },
    },
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: 17.5,
      latitude: 29,
      zoom: 6,
    },
    metadata: {},
    stories: {},
  };
  const filename = 'autark-vector-archive.jGIS';
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() => ranges.some((range) => !range.startsWith('bytes=0-')))
    .toBe(true);

  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Archive regions' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const canvas = page.locator('[data-jgis-map] canvas');
  const click = async () => {
    const box = (await canvas.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };
  const names = () =>
    page.evaluate(() =>
      (
        (window as any).jupyterapp.shell.currentWidget.model.localState
          .identifiedFeatures?.value ?? []
      ).map((entry: { feature: { name?: string } }) => entry.feature.name),
    );
  await expect
    .poll(async () => {
      await click();
      return names();
    })
    .toContain('Crossing Reserve');

  await page.evaluate((id) => {
    (window as any).jupytergisMaps[id].setView({
      center: { longitude: 17.5, latitude: 29 },
      zoom: 3,
    });
  }, key);
  await expect
    .poll(async () => {
      await click();
      return names();
    })
    .toEqual([]);
});
