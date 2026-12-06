import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

test('Autark draws, snaps, moves and deletes inline GeoJSON features', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-draw.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  await galata.newContentsHelper(request).uploadContent(
    JSON.stringify({
      schemaVersion: '0.7.0',
      layerTree: [],
      layers: {},
      sources: {},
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
  const stored = () =>
    page.evaluate(() => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      const sources = Object.values(model.getSources()) as Array<{
        type: string;
        parameters: {
          data?: { features: Array<{ geometry: { coordinates: number[] } }> };
        };
      }>;
      return (
        sources.find((source) => source.type === 'GeoJSONSource')?.parameters
          .data?.features ?? []
      );
    });
  const at = (longitude: number, latitude: number) =>
    page.evaluate(
      ({ id, coordinate }) => {
        const map = (window as any).jupytergisMaps[id];
        const [x, y] = map.lonLatToScreen(...coordinate);
        const rect = map.canvas.getBoundingClientRect();
        return { x: rect.left + x, y: rect.top + y };
      },
      { id: key, coordinate: [longitude, latitude] },
    );
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute(
      'jupytergis:drawFeaturesOnNewLayer',
    ),
  );
  const controls = page.getByRole('group', { name: 'Draw tools' });
  await controls.getByRole('button', { name: 'Point', exact: true }).click();
  const left = await at(-0.007, 0);
  const right = await at(0.007, 0);
  await page.mouse.click(left.x, left.y);
  await page.mouse.click(right.x, right.y);
  await expect.poll(async () => (await stored()).length).toBe(2);
  const original = await stored();
  await controls.getByRole('button', { name: 'Modify' }).click();
  await page.mouse.click(left.x, left.y);
  await expect(
    page.locator('svg[aria-label="Map geometry editor"] circle'),
  ).toHaveCount(1);
  await page.mouse.move(left.x, left.y);
  await page.mouse.down();
  await page.mouse.move(right.x + 4, right.y, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => (await stored())[0].geometry.coordinates)
    .toEqual(original[1].geometry.coordinates);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await stored()).length).toBe(1);
  expect((await stored())[0]).toEqual(original[1]);
});
