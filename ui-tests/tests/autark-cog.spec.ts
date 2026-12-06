import { expect, galata, test } from '@jupyterlab/galata';
import type { Page } from '@playwright/test';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

const originalOffset = 8192;
const overviewOffset = 4096;

/** A Web Mercator TIFF with one tiled overview and distinct original band values. */
function cogFixture(): Buffer {
  const bytes = Buffer.alloc(12288);
  const tileSize = 128;
  const compressedSize = 256;
  const halfWorld = Math.PI * 6378137;
  bytes.write('II');
  bytes.writeUInt16LE(42, 2);
  bytes.writeUInt32LE(8, 4);

  function writeLevel(
    offset: number,
    next: number,
    size: number,
    data: number,
    value: number,
  ) {
    const tilesPerAxis = size / tileSize;
    const offsets = Array.from(
      { length: tilesPerAxis ** 2 },
      (_, index) => data + index * compressedSize,
    );
    const tags: Array<[number, 3 | 4 | 12, number[]]> = [
      [254, 4, [Number(next === 0)]],
      [256, 4, [size]],
      [257, 4, [size]],
      [258, 3, [8]],
      [259, 3, [32773]],
      [262, 3, [1]],
      [277, 3, [1]],
      [322, 4, [tileSize]],
      [323, 4, [tileSize]],
      [324, 4, offsets],
      [325, 4, offsets.map(() => compressedSize)],
      [33550, 12, [(2 * halfWorld) / size, (2 * halfWorld) / size, 0]],
      [33922, 12, [0, 0, 0, -halfWorld, halfWorld, 0]],
      [34735, 3, [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 3857]],
    ];
    bytes.writeUInt16LE(tags.length, offset);
    const nextPointer = offset + 2 + tags.length * 12;
    bytes.writeUInt32LE(next, nextPointer);
    let payload = nextPointer + 4;
    tags.forEach(([tag, type, values], index) => {
      const field = offset + 2 + index * 12;
      const width = type === 3 ? 2 : type === 4 ? 4 : 8;
      const length = width * values.length;
      const start = length <= 4 ? field + 8 : payload;
      bytes.writeUInt16LE(tag, field);
      bytes.writeUInt16LE(type, field + 2);
      bytes.writeUInt32LE(values.length, field + 4);
      if (length > 4) {
        bytes.writeUInt32LE(payload, field + 8);
        payload += length;
      }
      values.forEach((entry, index) => {
        const position = start + index * width;
        if (type === 3) bytes.writeUInt16LE(entry, position);
        else if (type === 4) bytes.writeUInt32LE(entry, position);
        else bytes.writeDoubleLE(entry, position);
      });
    });
    for (const start of offsets) {
      for (let row = 0; row < tileSize; row++) {
        // PackBits -127 repeats the next byte 128 times.
        bytes[start + row * 2] = 0x81;
        bytes[start + row * 2 + 1] = value;
      }
    }
  }

  writeLevel(8, 1024, 512, originalOffset, 42);
  writeLevel(1024, 0, 256, overviewOffset, 200);
  return bytes;
}

async function serveCog(page: Page) {
  const bytes = cogFixture();
  const reads: Array<[number, number]> = [];
  await page.route('**/autark-test-cog.tif', (route) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(
      route.request().headers().range ?? '',
    );
    if (!range) return route.fulfill({ status: 400 });
    const offset = Number(range[1]);
    const end = Math.min(Number(range[2]), bytes.length - 1);
    reads.push([offset, end]);
    return route.fulfill({
      status: 206,
      contentType: 'image/tiff',
      headers: {
        'Content-Range': `bytes ${offset}-${end}/${bytes.length}`,
        'Accept-Ranges': 'bytes',
      },
      body: bytes.subarray(offset, end + 1),
    });
  });
  return reads;
}

test('Autark styles a COG overview and Identify reads the original sample by range', async ({
  page,
  request,
  tmpPath,
}) => {
  const reads = await serveCog(page);
  const filename = 'autark-cog.jGIS';
  const doc = {
    schemaVersion: '0.7.0',
    layerTree: ['measurements'],
    layers: {
      measurements: {
        name: 'Measurements',
        type: 'GeoTiffLayer',
        visible: true,
        parameters: {
          source: 'cog',
          opacity: 1,
          symbologyState: {
            layers: [
              {
                id: 'paint',
                rules: [
                  {
                    id: 'ramp',
                    mappings: [
                      {
                        fields: ['band_1'],
                        encodings: ['pixel-color'],
                        scale: {
                          scheme: 'colorMap',
                          params: {
                            colorStops: [
                              { stop: 0, color: [24, 48, 170, 1] },
                              { stop: 200, color: [4, 132, 62, 1] },
                            ],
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
      cog: {
        name: 'Synthetic COG',
        type: 'GeoTiffSource',
        parameters: {
          urls: [{ url: '/autark-test-cog.tif' }],
          normalize: false,
        },
      },
    },
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: -45,
      latitude: 20,
      zoom: 0,
    },
    metadata: {},
    stories: {},
  };
  const filenamePath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', filenamePath);
  await page.filebrowser.open(filenamePath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() =>
      page.evaluate(
        (key) =>
          (window as any).jupytergisMaps[key].getTileStats('measurements')
            ?.readyTiles ?? 0,
        key,
      ),
    )
    .toBeGreaterThan(0);
  const location = await page.evaluate((key) => {
    const map = (window as any).jupytergisMaps[key];
    const [x, y] = map.lonLatToScreen(-45, 20);
    const rect = map.canvas.getBoundingClientRect();
    return {
      x: rect.left + x,
      y: rect.top + y,
      display: map.sampleRasterTile('measurements', x, y)?.values,
    };
  }, key);
  expect(location.display).toEqual([200]);
  expect(
    reads.some(([start]) => start >= overviewOffset && start < originalOffset),
  ).toBe(true);
  expect(reads.some(([start]) => start >= originalOffset)).toBe(false);
  const png = await page.screenshot({
    clip: {
      x: Math.floor(location.x),
      y: Math.floor(location.y),
      width: 1,
      height: 1,
    },
  });
  const color = await page.evaluate(async (png) => {
    const image = await createImageBitmap(
      await (await fetch(`data:image/png;base64,${png}`)).blob(),
    );
    const context = new OffscreenCanvas(1, 1).getContext('2d')!;
    context.drawImage(image, 0, 0);
    image.close();
    return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, png.toString('base64'));
  expect(color).toEqual([4, 132, 62]);

  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Measurements' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  await page.mouse.click(location.x, location.y);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
      ),
    )
    .toMatchObject([{ feature: { 'Band 1': 42 } }]);
  const nativeReads = reads.filter(([start]) => start >= originalOffset);
  expect(nativeReads).toHaveLength(1);
  expect(nativeReads[0][1] - nativeReads[0][0] + 1).toBe(256);
});

test('Autark renders a STAC item with a relative COG and a separate display image item', async ({
  page,
  request,
  tmpPath,
}) => {
  const reads = await serveCog(page);
  const displayImage = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(1, 1);
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#e62040';
    context.fillRect(0, 0, 1, 1);
    return Array.from(
      new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()),
    );
  });
  await page.route('**/autark-stac-image.png', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(displayImage),
    }),
  );
  const items = {
    aerial: {
      bbox: [-47, 18, -43, 22],
      assets: {
        visual: {
          href: '/autark-stac-image.png',
          type: 'image/png',
          roles: ['visual'],
        },
      },
    },
    measurements: {
      bbox: [-180, -85, 180, 85],
      links: [
        {
          rel: 'self',
          href: 'http://localhost:8888/catalog/measurements.json',
        },
      ],
      assets: {
        preview: {
          href: 'thumbnail.png',
          type: 'image/png',
          roles: ['thumbnail'],
        },
        measurement: {
          href: 'autark-test-cog.tif',
          type: 'image/tiff; application=geotiff; profile=cloud-optimized',
          roles: ['data'],
        },
      },
    },
  };
  const filename = 'autark-stac.jGIS';
  const filenamePath = `${tmpPath}/${filename}`;
  const doc = {
    schemaVersion: '0.7.0',
    layerTree: Object.keys(items),
    layers: Object.fromEntries(
      Object.entries(items).map(([id, data]) => [
        id,
        {
          name: id,
          type: 'StacLayer',
          visible: true,
          parameters: {
            data: { ...data, type: 'Feature', stac_version: '1.0.0' },
          },
        },
      ]),
    ),
    sources: {},
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: -45,
      latitude: 20,
      zoom: 0,
    },
    metadata: {},
    stories: {},
  };
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', filenamePath);
  await page.filebrowser.open(filenamePath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const map = (window as any).jupytergisMaps[id];
        const [x, y] = map.lonLatToScreen(-45, 20);
        return {
          layers: map.getLayerOrder(),
          sample: map.sampleRasterTile('measurements', x, y)?.values,
        };
      }, key),
    )
    .toMatchObject({ layers: ['aerial', 'measurements'], sample: [200] });
  expect(
    reads.some(([start]) => start >= overviewOffset && start < originalOffset),
  ).toBe(true);
});
