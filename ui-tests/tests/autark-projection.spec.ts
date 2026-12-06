import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

test('Autark switches Mercator projections while retaining the camera and vector data', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-projection.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  await galata.newContentsHelper(request).uploadContent(
    JSON.stringify({
      schemaVersion: '0.7.0',
      layerTree: ['region'],
      layers: {
        region: {
          name: 'Region',
          type: 'VectorLayer',
          visible: true,
          parameters: { source: 'data' },
        },
      },
      sources: {
        data: {
          name: 'Data',
          type: 'GeoJSONSource',
          parameters: {
            data: {
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [9.9, 49.9],
                        [10.1, 49.9],
                        [10.1, 50.1],
                        [9.9, 50.1],
                        [9.9, 49.9],
                      ],
                    ],
                  },
                },
              ],
            },
          },
        },
      },
      options: {
        mapAdapter: 'autark',
        projection: 'EPSG:3857',
        longitude: 10,
        latitude: 50,
        zoom: 12,
      },
      metadata: {},
      stories: {},
    }),
    'text',
    filePath,
  );
  await page.filebrowser.open(filePath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const state = () =>
    page.evaluate(async (id) => {
      const map = (window as any).jupytergisMaps[id];
      if (!map?.getLayerOrder().includes('region')) return null;
      const view = map.getView();
      const pixel = map.lonLatToScreen(10, 50);
      return {
        crs: map.workspaceCrs,
        center: view.center,
        zoom: view.zoom,
        bounds: map.getBounds(),
        picked: await map.queryFeatures(...pixel, { layer: 'region' }),
      };
    }, key);
  await expect.poll(state).toMatchObject({ crs: 'EPSG:3857', picked: [0] });
  const original = (await state())!;
  for (const code of ['EPSG:3395', 'EPSG:3857']) {
    await page.locator('.jgis-status-bar-projection button').click();
    await page.getByPlaceholder('Search projections').fill(code);
    await page.getByRole('option', { name: new RegExp(code) }).click();
    await expect.poll(state).toMatchObject({ crs: code, picked: [0] });
    const current = (await state())!;
    expect(current.center.longitude).toBeCloseTo(original.center.longitude, 5);
    expect(current.center.latitude).toBeCloseTo(original.center.latitude, 5);
    expect(current.zoom).toBeCloseTo(original.zoom, 5);
    if (code === 'EPSG:3395')
      expect(Math.abs(current.bounds[1] - original.bounds[1])).toBeGreaterThan(
        10000,
      );
    else expect(current.bounds[1]).toBeCloseTo(original.bounds[1], 3);
  }
});
