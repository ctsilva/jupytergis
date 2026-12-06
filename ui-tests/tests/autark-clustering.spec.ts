import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

test('Autark displays point clusters and identifies their original members', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-clustering.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  const stations = [
    [-0.004, 'West station'],
    [0.004, 'East station'],
    [0.04, 'Far station'],
  ] as const;
  await galata.newContentsHelper(request).uploadContent(
    JSON.stringify({
      schemaVersion: '0.7.0',
      layerTree: ['stations'],
      layers: {
        stations: {
          name: 'Clustered stations',
          type: 'VectorLayer',
          visible: true,
          parameters: {
            source: 'points',
            symbologyState: {
              layers: [
                {
                  id: 'collect',
                  preprocess: [{ type: 'cluster', radius: 40 }],
                  rules: [
                    {
                      id: 'symbol',
                      mappings: [
                        {
                          encodings: ['circle-fill-color'],
                          scale: {
                            scheme: 'constant_rgba',
                            params: { value: [23, 94, 143, 1] },
                          },
                        },
                        {
                          encodings: ['circle-radius'],
                          scale: {
                            scheme: 'constant_num',
                            params: { value: 7 },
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
        points: {
          name: 'Stations',
          type: 'GeoJSONSource',
          parameters: {
            data: {
              type: 'FeatureCollection',
              features: stations.map(([longitude, name]) => ({
                type: 'Feature',
                properties: { name },
                geometry: { type: 'Point', coordinates: [longitude, 0] },
              })),
            },
          },
        },
      },
      options: {
        mapAdapter: 'autark',
        projection: 'EPSG:3857',
        longitude: 0,
        latitude: 0,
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

  const componentCounts = () =>
    page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      return map
        .getLayerOrder()
        .map(
          (layerId: string) =>
            map.layerManager.searchByLayerId(layerId)?.components.length,
        );
    }, key);
  await expect.poll(componentCounts).toEqual([2]);

  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('Autark');
  await renderer.click();
  const dialog = page.getByRole('dialog');
  const clusterRow = dialog.getByRole('row', { name: /^Point Clustering/ });
  await expect(
    clusterRow.getByRole('cell').last().locator('[aria-label="Supported"]'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  const clickAt = async (longitude: number) => {
    const { x, y } = await page.evaluate(
      ({ id, coordinate }) => {
        const map = (window as any).jupytergisMaps[id];
        const [x, y] = map.lonLatToScreen(coordinate, 0);
        const bounds = map.canvas.getBoundingClientRect();
        return { x: bounds.left + x, y: bounds.top + y };
      },
      { id: key, coordinate: longitude },
    );
    await page.mouse.click(x, y);
  };
  const identifiedNames = () =>
    page.evaluate(() => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      const results = model.localState.identifiedFeatures?.value ?? [];
      return results
        .map(({ feature }: { feature: { name?: string } }) => feature.name)
        .sort();
    });
  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Clustered stations' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  await clickAt(0);
  await expect.poll(identifiedNames).toEqual(['East station', 'West station']);

  await page.evaluate(() => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    const layer = model.getLayer('stations');
    layer.parameters.symbologyState.layers[0].preprocess[0].radius = 8;
    model.sharedModel.updateLayer('stations', layer);
  });
  await expect.poll(componentCounts).toEqual([3]);
  await clickAt(-0.004);
  await expect.poll(identifiedNames).toEqual(['West station']);
});
