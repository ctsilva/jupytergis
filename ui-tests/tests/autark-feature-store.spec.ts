import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

type Position = readonly [longitude: number, latitude: number];
const storeId = 'fixture';
const baselineId = 'baseline-station';
const baselinePosition = [0.012, 0.003] as const;
const tilePath =
  '/jupytergis_core/tipg-featurestore-tiles/collections/public.jgis_store_fixture/tiles/WebMercatorQuad';

// Encode one MVT point with the same string ID property as the tipg baseline.
function pointTile(
  url: URL,
  id: string,
  [longitude, latitude]: Position,
): Buffer {
  const [z, x, y] = url.pathname.split('/').slice(-3).map(Number);
  const n = 2 ** z;
  const tx = n * ((longitude + 180) / 360);
  const ty =
    (n * (1 - Math.asinh(Math.tan((latitude * Math.PI) / 180)) / Math.PI)) / 2;
  if (Math.floor(tx) !== x || Math.floor(ty) !== y) return Buffer.alloc(0);
  const varint = (value: number): number[] => {
    const bytes = [];
    while (value > 127) {
      bytes.push((value & 127) | 128);
      value >>>= 7;
    }
    return [...bytes, value];
  };
  const integer = (field: number, value: number) => [
    field * 8,
    ...varint(value),
  ];
  const message = (field: number, bytes: readonly number[]) => [
    field * 8 + 2,
    ...varint(bytes.length),
    ...bytes,
  ];
  const coord = (value: number) => 2 * Math.floor(value * 4096);
  const point = [
    ...message(2, [0, 0]),
    ...integer(3, 1),
    ...message(4, [9, ...varint(coord(tx - x)), ...varint(coord(ty - y))]),
  ];
  return Buffer.from(
    message(3, [
      ...message(1, [...Buffer.from('jgis_store_fixture')]),
      ...message(2, point),
      ...message(3, [...Buffer.from('id')]),
      ...message(4, message(1, [...Buffer.from(id)])),
      ...integer(5, 4096),
      ...integer(15, 2),
    ]),
  );
}

test('Autark edits a Feature Store, marks pending deletes, and reloads its folded baseline', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-feature-store.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  let folded: { id: string; coordinates: Position } | undefined;
  const versions = new Set<string>();
  await page.route('**/jupytergis_core/feature-store-check', (route) =>
    route.fulfill({ json: { available: true } }),
  );
  await page.route(`**${tilePath}/**`, (route) => {
    const url = new URL(route.request().url());
    const version = url.searchParams.get('v') ?? '';
    versions.add(version);
    const body =
      version === '1'
        ? pointTile(url, baselineId, baselinePosition)
        : folded
          ? pointTile(url, folded.id, folded.coordinates)
          : Buffer.alloc(0);
    return route.fulfill({
      body,
      contentType: 'application/vnd.mapbox-vector-tile',
    });
  });
  await galata.newContentsHelper(request).uploadContent(
    JSON.stringify({
      schemaVersion: '0.7.0',
      layerTree: ['stations'],
      layers: {
        stations: {
          type: 'VectorLayer',
          name: 'Survey stations',
          visible: true,
          parameters: {
            source: 'store',
            opacity: 1,
            symbologyState: {
              layers: [
                {
                  id: 'stations',
                  when: [{ type: 'geometryType', value: 'Point' }],
                  rules: [
                    {
                      id: 'symbol',
                      mappings: [
                        {
                          encodings: ['circle-radius'],
                          scale: {
                            scheme: 'constant_num',
                            params: { value: 18 },
                          },
                        },
                        {
                          encodings: ['circle-fill-color'],
                          scale: {
                            scheme: 'constant_rgba',
                            params: { value: [20, 145, 90, 1] },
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
        store: {
          type: 'FeatureStoreSource',
          name: 'Survey station store',
          parameters: {
            storeId,
            baselineVersion: 1,
            tileUrlTemplate: `${tilePath}/{z}/{x}/{y}?v=1`,
          },
        },
      },
      options: {
        mapAdapter: 'autark',
        projection: 'EPSG:3857',
        longitude: 0,
        latitude: 0,
        zoom: 14,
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

  const pointAt = (position: Position) =>
    page.evaluate(
      ({ id, position }) => {
        const map = (window as any).jupytergisMaps[id];
        const [x, y] = map.lonLatToScreen(...position);
        const rect = map.canvas.getBoundingClientRect();
        return { x: rect.left + x, y: rect.top + y };
      },
      { id: key, position },
    );
  const clickAt = async (
    position: Position,
    button: 'left' | 'right' = 'left',
  ) => {
    const { x, y } = await pointAt(position);
    await page.mouse.click(x, y, { button });
  };
  const commands = (id: string) =>
    page.evaluate(
      (command) => (window as any).jupyterapp.commands.execute(command),
      id,
    );
  const pixels = async (position: Position) => {
    const { x, y } = await pointAt(position);
    const png = await page.screenshot({
      clip: { x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 },
    });
    return page.evaluate(async (image) => {
      const bitmap = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${image}`)).blob(),
      );
      const ctx = new OffscreenCanvas(1, 1).getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }, png.toString('base64'));
  };
  const records = () =>
    page.evaluate((store) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      return model.getFeatureStoreFeatures(store) as Record<
        string,
        {
          id: string;
          geometry: { coordinates: Position } | null;
          deleted?: boolean;
        }
      >;
    }, storeId);
  const identified = () =>
    page.evaluate(
      () =>
        (window as any).jupyterapp.shell.currentWidget.model.localState
          .identifiedFeatures?.value ?? [],
    );

  const green = [20, 145, 90];
  await expect.poll(() => pixels(baselinePosition)).toEqual(green);
  expect([...versions]).toEqual(['1']);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await renderer.click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog
      .getByRole('row', { name: /^Feature store/ })
      .getByRole('cell')
      .last()
      .locator('[aria-label="Supported"]'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Survey stations' })
    .click();
  await commands('jupytergis:drawFeaturesOnSelectedLayer');
  const controls = page.getByRole('group', { name: 'Draw tools' });
  await controls.getByRole('button', { name: 'Point', exact: true }).click();
  const original = [-0.012, 0.003] as const;
  const moved = [-0.007, 0.003] as const;
  await clickAt(original);
  await expect.poll(async () => Object.values(await records()).length).toBe(1);
  const [drawn] = Object.values(await records());
  await expect.poll(() => pixels(original)).toEqual(green);
  await controls.getByRole('button', { name: 'Modify' }).click();
  await clickAt(original);
  const from = await pointAt(original);
  const to = await pointAt(moved);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => (await records())[drawn.id].geometry?.coordinates[0])
    .toBeCloseTo(moved[0], 4);

  await controls.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect.poll(() => pixels(moved)).toEqual(green);
  await clickAt(baselinePosition);
  await expect
    .poll(async () => (await records())[baselineId])
    .toMatchObject({ deleted: true, geometry: null });
  await expect.poll(() => pixels(baselinePosition)).toEqual([209, 55, 47]);
  await clickAt(baselinePosition, 'right');
  const deleteFeature = page.getByText('Delete feature', { exact: true });
  await expect(deleteFeature).toBeVisible();
  await deleteFeature.click();
  await expect.poll(async () => (await records())[baselineId]).toBeUndefined();
  await expect.poll(() => pixels(baselinePosition)).toEqual(green);
  await clickAt(baselinePosition);
  await expect
    .poll(async () => (await records())[baselineId]?.deleted)
    .toBe(true);

  await commands('jupytergis:drawFeaturesOnSelectedLayer');
  await commands('jupytergis:identify');
  await clickAt(baselinePosition);
  await expect
    .poll(identified)
    .toMatchObject([{ feature: { _id: baselineId, 'Pending delete': true } }]);
  await expect.poll(() => pixels(baselinePosition)).toEqual([209, 55, 47]);

  for (const rendererName of ['OpenLayers', 'Autark']) {
    await renderer.click();
    await dialog
      .getByRole('radio', { name: rendererName, exact: true })
      .check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText(rendererName);
    await expect
      .poll(() =>
        page.evaluate(
          (id) =>
            typeof (window as any).jupytergisMaps[id]?.getTileStats ===
            'function',
          key,
        ),
      )
      .toBe(rendererName === 'Autark');
  }
  await waitForMapReady(page, key);
  await expect.poll(() => pixels(baselinePosition)).toEqual([209, 55, 47]);
  expect((await records())[baselineId]?.deleted).toBe(true);

  const record = (await records())[drawn.id];
  folded = { id: record.id, coordinates: record.geometry!.coordinates };
  // Reproduce the fold service's two document updates without a PostGIS dependency.
  await page.evaluate((store) => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    model.clearFeatureStoreOverlay(store);
  }, storeId);
  await expect.poll(records).toEqual({});
  await page.evaluate(() => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    const source = model.getSource('store');
    source.parameters.baselineVersion = 2;
    model.sharedModel.updateSource('store', source);
  });
  await expect.poll(() => [...versions]).toEqual(['1', '2']);
  await expect.poll(() => pixels(moved)).toEqual(green);
  await clickAt(moved);
  await expect.poll(identified).toMatchObject([{ feature: { _id: drawn.id } }]);
  await clickAt(baselinePosition);
  await expect.poll(identified).toEqual([]);
});
