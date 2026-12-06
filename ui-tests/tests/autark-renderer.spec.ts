import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, galata, test } from '@jupyterlab/galata';
import type { Page } from '@playwright/test';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

const file = 'autark-tiles.jGIS';
const fixture = path.resolve(__dirname, '../../examples/pmtiles-raster.jGIS');
const tiles = path.resolve(
  __dirname,
  '../../packages/base/layer_gallery_thumbnails/OpenStreetMap-Mapnik.png',
);

async function solidTile(page: Page, rgb: readonly [number, number, number]) {
  const bytes = await page.evaluate(async (color) => {
    const canvas = new OffscreenCanvas(256, 256);
    const context = canvas.getContext('2d')!;
    context.fillStyle = `rgb(${color.join(',')})`;
    context.fillRect(0, 0, 256, 256);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, rgb);
  return Buffer.from(bytes);
}

async function readMapPixel(page: Page, key: string, lon: number, lat: number) {
  const point = await page.evaluate(
    ({ key, lon, lat }) =>
      (window as any).jupytergisMaps[key].lonLatToScreen(lon, lat),
    { key, lon, lat },
  );
  const box = (await page.locator('[data-jgis-map] canvas').boundingBox())!;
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
    return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
  }, screenshot.toString('base64'));
}

test('Autark renders and identifies styled OpenEO raster tiles', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-openeo.jGIS';
  await page.route('**/autark-openeo/**', (route) =>
    route.fulfill({
      path: path.resolve(__dirname, 'gis-files/autark-formats/openeo.tiff'),
      contentType: 'image/tiff',
    }),
  );
  const color = [20, 170, 240];
  const document = {
    layerTree: ['raster'],
    layers: {
      raster: {
        name: 'OpenEO signal',
        type: 'OpenEOTileLayer',
        visible: true,
        parameters: {
          source: 'service',
          symbologyState: {
            layers: [
              {
                id: 'band-style',
                rules: [
                  {
                    id: 'ramp',
                    fields: ['band_1'],
                    mappings: [
                      {
                        encodings: ['pixel-color'],
                        scale: {
                          scheme: 'colorMap',
                          params: {
                            colorStops: [
                              { stop: 0, color: [0, 0, 0, 1] },
                              { stop: 42.5, color: [...color, 1] },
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
      service: {
        name: 'OpenEO fixture service',
        type: 'OpenEOTileSource',
        parameters: {
          tileServiceURL: '/autark-openeo/%7bz%7d/{x}/{y}.tiff',
        },
      },
    },
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: 12,
      latitude: 12,
      zoom: 3,
    },
  };
  const contents = galata.newContentsHelper(request);
  const documentPath = `${tmpPath}/${filename}`;
  await contents.uploadContent(JSON.stringify(document), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect.poll(() => readMapPixel(page, key, 12, 12)).toEqual(color);
  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'OpenEO signal' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const box = (await page.locator('[data-jgis-map] canvas').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
      ),
    )
    .toMatchObject([{ feature: { 'Band 1': 42.5 } }]);

  const layer = document.layers.raster;
  const stops =
    layer.parameters.symbologyState.layers[0].rules[0].mappings[0].scale.params
      .colorStops;
  stops[1].color = [220, 80, 40, 1];
  await page.evaluate((updated) => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    model.sharedModel.updateLayer('raster', updated);
  }, layer);
  await expect
    .poll(() => readMapPixel(page, key, 12, 12))
    .toEqual([220, 80, 40]);
});

test('Autark renders the selected raster GeoPackage table and shows both raster capabilities', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-raster-geopackage.jGIS';
  const document = {
    layerTree: ['land'],
    layers: {
      land: {
        name: 'Land cover tiles',
        type: 'RasterLayer',
        visible: true,
        parameters: { source: 'archive' },
      },
    },
    sources: {
      archive: {
        name: 'Local GeoPackage',
        type: 'GeoPackageRasterSource',
        parameters: {
          path: '../data/tiles.gpkg',
          tables: 'land_cover',
          interpolate: false,
          attribution: 'GeoPackage fixture',
        },
      },
    },
    options: {
      mapAdapter: 'openlayers',
      projection: 'EPSG:3857',
      longitude: 12,
      latitude: 12,
      zoom: 3,
    },
  };
  const contents = galata.newContentsHelper(request);
  await contents.uploadFile(
    path.resolve(__dirname, 'gis-files/autark-formats/tiles.gpkg'),
    `${tmpPath}/data/tiles.gpkg`,
  );
  const documentPath = `${tmpPath}/maps/${filename}`;
  await contents.uploadContent(JSON.stringify(document), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('OpenLayers');
  await renderer.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Autark', exact: true }).check();
  for (const label of [/^OpenEO/, /^GeoPackage \(raster\)/]) {
    await expect(
      dialog
        .getByRole('row', { name: label })
        .getByRole('cell')
        .last()
        .locator('[aria-label="Supported"]'),
    ).toBeVisible();
  }
  await expect(
    dialog.locator('tr > td:last-child [aria-label="Not supported"]'),
  ).toHaveCount(0);
  await expect(dialog.getByText(/Switching to Autark will skip/)).toHaveCount(
    0,
  );
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(renderer).toContainText('Autark');
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() => readMapPixel(page, key, 12, 12))
    .toEqual([36, 152, 72]);
  await expect(page.getByTitle(/GeoPackage fixture/)).toBeVisible();

  const source = document.sources.archive;
  source.parameters.tables = 'overview';
  await page.evaluate((updated) => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    model.sharedModel.updateSource('archive', updated);
  }, source);
  await expect
    .poll(() => readMapPixel(page, key, 12, 12))
    .toEqual([22, 69, 229]);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Autark renders Deck.gl GeoJSON with saved extrusion and flat styles', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-deck-geojson.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  await galata.newContentsHelper(request).uploadContent(
    JSON.stringify({
      schemaVersion: '0.7.0',
      layerTree: ['site'],
      layers: {
        site: {
          name: 'Deck.gl site',
          type: 'GeoJsonLayer',
          visible: true,
          parameters: {
            source: 'survey',
            filled: true,
            stroked: true,
            extruded: true,
            wireframe: false,
            symbologyState: {
              layers: [
                {
                  id: 'style',
                  rules: [
                    {
                      id: 'surface',
                      mappings: [
                        {
                          encodings: ['fill-color'],
                          scale: {
                            scheme: 'constant_rgba',
                            params: { value: [160, 56, 224, 1] },
                          },
                        },
                        {
                          encodings: ['stroke-color'],
                          scale: {
                            scheme: 'constant_rgba',
                            params: { value: [234, 104, 20, 1] },
                          },
                        },
                        {
                          encodings: ['stroke-width'],
                          scale: {
                            scheme: 'constant_num',
                            params: { value: 6 },
                          },
                        },
                        {
                          encodings: ['circle-radius'],
                          scale: {
                            scheme: 'constant_num',
                            params: { value: 12 },
                          },
                        },
                        {
                          encodings: ['elevation'],
                          scale: {
                            scheme: 'expression',
                            params: {
                              expr: 'sqrt(datum.area) * 10',
                              language: 'vega',
                              fallback: 0,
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
        survey: {
          name: 'Site data',
          type: 'GeoJSONSource',
          parameters: {
            data: {
              type: 'FeatureCollection',
              features: [
                {
                  type: 'Feature',
                  properties: { name: 'Site building', area: 400 },
                  geometry: {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [-0.004, -0.004],
                        [0.004, -0.004],
                        [0.004, 0.004],
                        [-0.004, 0.004],
                        [-0.004, -0.004],
                      ],
                    ],
                  },
                },
                {
                  type: 'Feature',
                  properties: { name: 'Site point' },
                  geometry: {
                    type: 'Point',
                    coordinates: [0.012, 0.004],
                  },
                },
                {
                  type: 'Feature',
                  properties: { name: 'Site line' },
                  geometry: {
                    type: 'LineString',
                    coordinates: [
                      [-0.012, 0.008],
                      [0.012, 0.008],
                    ],
                  },
                },
              ],
            },
          },
        },
      },
      options: {
        mapAdapter: 'maplibre',
        projection: 'EPSG:3857',
        longitude: 0,
        latitude: 0,
        zoom: 13,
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
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('MapLibre');
  await renderer.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Autark', exact: true }).check();
  const row = dialog.getByRole('row', { name: /^GeoJSON \(Deck\.gl\)/ });
  await expect(
    row.getByRole('cell').last().locator('[aria-label="Supported"]'),
  ).toBeVisible();
  await expect(dialog.getByText(/Switching to Autark will skip/)).toHaveCount(
    0,
  );
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(renderer).toContainText('Autark');
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const map = (window as any).jupytergisMaps[id];
        const building = map?.layerManager?.layers.find(
          (layer: any) => layer.layerInfo.typeLayer === 'buildings',
        );
        return building
          ? Math.round(
              Math.max(
                ...building.position.filter(
                  (_: number, index: number) => index % 3 === 2,
                ),
              ),
            )
          : undefined;
      }, key),
    )
    .toBe(200);
  await waitForMapReady(page, key);
  await expect
    .poll(async () => {
      const [red, green, blue] = await readMapPixel(page, key, 0, 0);
      return blue > red && red > green && blue > 120;
    })
    .toBe(true);
  await expect
    .poll(() => readMapPixel(page, key, 0.012, 0.004))
    .toEqual([160, 56, 224]);
  await expect
    .poll(() => readMapPixel(page, key, 0, 0.008))
    .toEqual([234, 104, 20]);

  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Deck.gl site' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const box = (await page.locator('[data-jgis-map] canvas').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
      ),
    )
    .toMatchObject([{ feature: { name: 'Site building', area: 400 } }]);

  const configure = (options: {
    extruded: boolean;
    filled: boolean;
    wireframe: boolean;
  }) =>
    page.evaluate((options) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      const layer = model.getLayer('site');
      Object.assign(layer.parameters, options);
      model.sharedModel.updateLayer('site', layer);
    }, options);

  await configure({ extruded: true, filled: true, wireframe: true });
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const map = (window as any).jupytergisMaps[id];
        return map.layerManager.layers
          .filter((layer: any) => layer.layerInfo.typeLayer === 'buildings')
          .map((layer: any) => Boolean(layer.layerRenderInfo.wireframe));
      }, key),
    )
    .toEqual([false, true]);
  await configure({ extruded: true, filled: false, wireframe: true });
  await expect
    .poll(() =>
      page.evaluate((id) => {
        const map = (window as any).jupytergisMaps[id];
        return map.layerManager.layers.find(
          (layer: any) => layer.layerInfo.typeLayer === 'buildings',
        )?.layerRenderInfo.wireframe;
      }, key),
    )
    .toBe(true);
  const background = await readMapPixel(page, key, 0.02, -0.008);
  await expect.poll(() => readMapPixel(page, key, 0, 0)).toEqual(background);
  await configure({ extruded: false, filled: true, wireframe: false });
  await expect
    .poll(() => readMapPixel(page, key, 0, 0))
    .toEqual([160, 56, 224]);
});

test('Autark renders the earthquake heatmap after switching from OpenLayers', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../examples/earthquakes.jGIS'),
      'utf8',
    ),
  );
  const [basemap, earthquakes] = doc.layerTree;
  delete doc.sources[doc.layers[basemap].parameters.source];
  delete doc.layers[basemap];
  doc.layerTree = [earthquakes];
  const layer = doc.layers[earthquakes];
  const heatmap = layer.parameters.symbologyState.layers[1];
  heatmap.preprocess[0] = {
    type: 'kde',
    radius: 18,
    blur: 8,
    weightField: 'intensity',
  };
  heatmap.rules[0].mappings[0].scale.params.colorStops = [
    { stop: 0, color: [0, 0, 255, 1] },
    { stop: 1, color: [255, 0, 0, 1] },
  ];
  doc.sources[layer.parameters.source].parameters = {
    data: {
      type: 'FeatureCollection',
      features: [
        { longitude: -0.024, mag: 6, intensity: 1 },
        { longitude: 0.024, mag: 6, intensity: 0 },
        { longitude: 0, mag: 4, intensity: 1 },
      ].map(({ longitude, mag, intensity }) => ({
        type: 'Feature',
        properties: { mag, intensity },
        geometry: { type: 'Point', coordinates: [longitude, 0] },
      })),
    },
  };
  doc.options = {
    mapAdapter: 'openlayers',
    projection: 'EPSG:3857',
    longitude: 0,
    latitude: 0,
    zoom: 12,
  };
  const filename = 'autark-heatmap.jGIS';
  const filePath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', filePath);
  await page.filebrowser.open(filePath);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('OpenLayers');
  await waitForMapReady(page, await mapKeyForFile(page, filename));
  await renderer.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Autark', exact: true }).check();
  const heatmapRow = dialog.getByRole('row', { name: /^Heatmap/ });
  await expect(
    heatmapRow.getByRole('cell').last().locator('[aria-label="Supported"]'),
  ).toBeVisible();
  await expect(dialog.getByText(/Switching to Autark will skip/)).toHaveCount(
    0,
  );
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(renderer).toContainText('Autark');
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);

  const background = await readMapPixel(page, key, 0.045, 0);
  expect(await readMapPixel(page, key, 0.028, 0)).toEqual(background);
  expect(await readMapPixel(page, key, 0.004, 0)).toEqual(background);
  await expect
    .poll(async () => {
      const [red, green, blue] = await readMapPixel(page, key, 0.024, 0);
      return red > green + 40 && red > blue + 40;
    })
    .toBe(true);
  await expect
    .poll(async () => {
      const [red, green, blue] = await readMapPixel(page, key, -0.02, 0);
      return red > 220 && green < 100 && blue < 100;
    })
    .toBe(true);

  await page.evaluate((id) => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    const layer = model.getLayer(id);
    const heatmap = layer.parameters.symbologyState.layers[1];
    heatmap.rules[0].mappings[0].scale.params.colorStops = [
      { stop: 0, color: [0, 255, 0, 1] },
    ];
    model.sharedModel.updateLayer(id, layer);
  }, earthquakes);
  await expect
    .poll(async () => {
      const [red, green, blue] = await readMapPixel(page, key, -0.02, 0);
      return red < 100 && green > 220 && blue < 100;
    })
    .toBe(true);
});

test('Autark centers on geolocation and manages the live location pin', async ({
  page,
  context,
  request,
  tmpPath,
}) => {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation({ latitude: 48.86, longitude: 2.35 });
  const filename = 'autark-location.jGIS';
  const doc = {
    schemaVersion: '0.6.0',
    layerTree: [],
    layers: {},
    sources: {},
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: 1,
      latitude: 47,
      zoom: 10,
    },
    metadata: {},
    stories: {},
  };
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', `${tmpPath}/${filename}`);
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const command = (id: string) =>
    page.evaluate(
      (commandId) => (window as any).jupyterapp.commands.execute(commandId),
      id,
    );
  const locationPin = () =>
    page.evaluate((mapKey) => {
      const map = (window as any).jupytergisMaps[mapKey];
      return (
        map.layerManager.layers
          .find((layer: any) => layer.layerInfo.id.endsWith('-location'))
          ?.layerRenderInfo.pointMarker?.anchor?.join(',') ?? null
      );
    }, key);
  await command('jupytergis:getGeolocation');
  await expect
    .poll(() =>
      page.evaluate(
        (mapKey) =>
          (window as any).jupytergisMaps[mapKey].getView().center.longitude,
        key,
      ),
    )
    .toBeCloseTo(2.35, 3);
  await command('jupytergis:toggleLocationIndicator');
  await expect.poll(locationPin).toBe('0.5,1');
  await command('jupytergis:toggleLocationIndicator');
  await expect.poll(locationPin).toBeNull();
});

test('Autark draws XYZ tiles and reports a malformed source in the same document', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  doc.options.mapAdapter = 'autark';
  const [layerId, archive] = doc.layerTree;
  const xyz = doc.sources[doc.layers[layerId].parameters.source];
  xyz.parameters.url = '/autark-test-tiles/{z}/{x}/{y}.png';
  doc.sources[doc.layers[archive].parameters.source].parameters.url =
    '/autark-invalid-tile-url.png';
  const unavailable = 'unavailable-xyz';
  doc.layerTree.push(unavailable);
  doc.layers[unavailable] = {
    ...doc.layers[layerId],
    name: 'Unavailable imagery',
    parameters: { ...doc.layers[layerId].parameters, source: unavailable },
  };
  doc.sources[unavailable] = {
    ...xyz,
    parameters: {
      ...xyz.parameters,
      url: '/autark-missing-tiles/{z}/{x}/{y}.png',
    },
  };
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  await page.route('**/autark-missing-tiles/**', (route) =>
    route.fulfill({ status: 404 }),
  );
  const contents = galata.newContentsHelper(request);
  await contents.uploadContent(
    JSON.stringify(doc),
    'text',
    tmpPath + '/' + file,
  );
  await page.filebrowser.open(tmpPath + '/' + file);
  const error = page
    .locator('.jp-Dialog')
    .filter({ hasText: 'Autark requires an XYZ URL' });
  await expect(error).toBeVisible();
  await error.getByRole('button', { name: 'Close' }).click();

  const key = await mapKeyForFile(page, file);
  await waitForMapReady(page, key);
  const view = await page.evaluate(
    ({ key, layerId }) => {
      const map = (window as any).jupytergisMaps[key];
      return {
        order: map.getLayerOrder(),
        ready: map.getTileStats(layerId).readyTiles,
      };
    },
    { key, layerId },
  );
  expect(view.order).toEqual([layerId, unavailable]);
  expect(view.ready).toBeGreaterThan(0);
  await expect(page.locator('.jgis-status-bar-progress')).toHaveCount(0);
  await expect(
    page
      .locator('.jp-gis-layer')
      .filter({ hasText: doc.layers[archive].name })
      .getByTitle('This layer cannot be shown on this map'),
  ).toBeDisabled();
  await expect(
    page
      .locator('.jp-gis-layer')
      .filter({ hasText: 'Unavailable imagery' })
      .getByLabel('Layer data failed to load'),
  ).toBeVisible();
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('Autark');
  await renderer.click();
  await expect(page.getByRole('radio', { name: /Autark/ })).toBeChecked();
});

test('Autark draws the WMS example using a GetMap bounding box for each tile', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../examples/wms-tile.jGIS'),
      'utf8',
    ),
  );
  const [id] = doc.layerTree;
  const source = doc.sources[doc.layers[id].parameters.source];
  const filename = 'autark-wms.jGIS';
  doc.options.mapAdapter = 'autark';
  source.parameters.url = '/autark-test-wms';
  const boxes = new Set<string>();
  await page.route('**/autark-test-wms?**', (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get('REQUEST')).toBe('GetMap');
    expect(query.get('VERSION')).toBe('1.3.0');
    expect(query.get('LAYERS')).toBe(source.parameters.params.layers);
    expect(query.get('CRS')).toBe('EPSG:3857');
    const bbox = query.get('BBOX')!;
    const [minX, minY, maxX, maxY] = bbox.split(',').map(Number);
    expect(minX).toBeLessThan(maxX);
    expect(minY).toBeLessThan(maxY);
    boxes.add(bbox);
    return route.fulfill({ path: tiles, contentType: 'image/png' });
  });
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', tmpPath + '/' + filename);
  await page.filebrowser.open(tmpPath + '/' + filename);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() =>
      page.evaluate(
        ({ key, id }) =>
          (window as any).jupytergisMaps[key].getTileStats(id)?.readyTiles ?? 0,
        { key, id },
      ),
    )
    .toBeGreaterThan(0);
  expect(boxes.size).toBeGreaterThan(1);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Autark renders the image example inside its four geographic corners', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(path.resolve(__dirname, '../../examples/image.jGIS'), 'utf8'),
  );
  const [basemap, image] = doc.layerTree;
  const filename = 'autark-image.jGIS';
  doc.options.mapAdapter = 'autark';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  doc.sources[doc.layers[image].parameters.source].parameters.path =
    '/autark-test-image.png';
  const imageColor = [213, 29, 137] as const;
  const body = await solidTile(page, imageColor);
  await page.route('**/autark-test-image.png', (route) =>
    route.fulfill({ body, contentType: 'image/png' }),
  );
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', `${tmpPath}/${filename}`);
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect.poll(() => readMapPixel(page, key, -76, 42)).toEqual(imageColor);
  await expect
    .poll(() => readMapPixel(page, key, -82, 42))
    .not.toEqual(imageColor);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Autark opens a GeoZarr layer and identifies its original band value', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-geozarr.jGIS';
  const extent = 20037508.342789244;
  const doc = {
    schemaVersion: '0.6.0',
    layerTree: ['signal'],
    layers: {
      signal: {
        name: 'Signal raster',
        type: 'GeoZarrLayer',
        parameters: { source: 'store', opacity: 1 },
        visible: true,
      },
    },
    sources: {
      store: {
        name: 'Sample GeoZarr',
        type: 'GeoZarrSource',
        parameters: { url: '/autark-test-zarr/', bands: ['signal'] },
      },
    },
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: -45,
      latitude: 20,
      zoom: 3,
    },
    metadata: {},
    stories: {},
  };
  await page.route('**/autark-test-zarr/**', (route) => {
    const name = new URL(route.request().url()).pathname.slice(
      '/autark-test-zarr/'.length,
    );
    switch (name) {
      case 'zarr.json':
        return route.fulfill({
          json: {
            zarr_format: 3,
            node_type: 'group',
            attributes: {
              'spatial:bbox': [-extent, -extent, extent, extent],
              'proj:code': 'EPSG:3857',
            },
          },
        });
      case 'signal/zarr.json':
        return route.fulfill({
          json: {
            zarr_format: 3,
            node_type: 'array',
            data_type: 'uint8',
            shape: [2, 2],
            chunk_grid: {
              name: 'regular',
              configuration: { chunk_shape: [2, 2] },
            },
            chunk_key_encoding: { name: 'default' },
            codecs: [{ name: 'bytes', configuration: {} }],
            fill_value: 255,
          },
        });
      case 'signal/c/0/0':
        return route.fulfill({ body: Buffer.from([80, 120, 160, 200]) });
      default:
        return route.fulfill({ status: 404 });
    }
  });
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', `${tmpPath}/${filename}`);
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect
    .poll(() => readMapPixel(page, key, -45, 20))
    .toEqual([80, 80, 80]);
  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Signal raster' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const box = (await page.locator('[data-jgis-map] canvas').boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
      ),
    )
    .toMatchObject([{ feature: { 'Band 1': 80 } }]);
});

test('terrain and hillshade survive switching from MapLibre and terrain updates', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../examples/maplibre/3D_terrain.jGIS'),
      'utf8',
    ),
  );
  const filename = 'autark-terrain.jGIS';
  const [basemap, hillshade, terrain] = doc.layerTree;
  const alternate = 'alternate-terrain';
  doc.layerTree.push(alternate);
  doc.layers[alternate] = {
    ...doc.layers[terrain],
    name: 'Alternate terrain',
    visible: false,
    parameters: { ...doc.layers[terrain].parameters, exaggeration: 4 },
  };
  for (const id of [terrain, hillshade])
    doc.sources[doc.layers[id].parameters.source].parameters.url =
      '/autark-test-dem/{z}/{x}/{y}.png';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  const dem = await solidTile(page, [128, 100, 0]);
  await page.route('**/autark-test-dem/**', (route) =>
    route.fulfill({ body: dem, contentType: 'image/png' }),
  );
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', `${tmpPath}/${filename}`);
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('MapLibre');
  await waitForMapReady(page, await mapKeyForFile(page, filename));
  await renderer.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: 'Autark', exact: true }).check();
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(renderer).toContainText('Autark');
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const terrainStats = () =>
    page.evaluate(
      (id) => (window as any).jupytergisMaps[id].getTerrainTileStats(),
      key,
    );
  await expect
    .poll(async () => (await terrainStats())?.readyTiles ?? 0)
    .toBeGreaterThan(0);
  await expect
    .poll(() =>
      page.evaluate(
        ({ key, hillshade }) => {
          const map = (window as any).jupytergisMaps[key];
          return map.sampleRasterTile(
            hillshade,
            map.canvas.clientWidth / 2,
            map.canvas.clientHeight / 2,
          )?.values;
        },
        { key, hillshade },
      ),
    )
    .toEqual([100]);

  const updateTerrain = (id: string, visible: boolean, exaggeration?: number) =>
    page.evaluate(
      ({ id, visible, exaggeration }) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        const layer = model.getLayer(id);
        model.sharedModel.updateLayer(id, {
          ...layer,
          visible,
          parameters: {
            ...layer.parameters,
            exaggeration: exaggeration ?? layer.parameters.exaggeration,
          },
        });
      },
      { id, visible, exaggeration },
    );
  await updateTerrain(terrain, true, 0);
  await expect.poll(terrainStats).toBeNull();
  await updateTerrain(terrain, true, 20);
  await expect
    .poll(async () => (await terrainStats())?.readyTiles ?? 0)
    .toBeGreaterThan(0);
  await updateTerrain(alternate, true);
  const maxHeight = () =>
    page.evaluate(
      (id) =>
        (window as any).jupytergisMaps[id]._terrainRenderPath?.maxHeight ?? 0,
      key,
    );
  await expect.poll(maxHeight).toBe(400);
  await updateTerrain(alternate, false);
  await expect.poll(maxHeight).toBe(2000);

  const camera = await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    const before = map.getView();
    const [x, y] = map.layerManager.origin;
    map.fitBounds([x - 25000, y - 25000, x + 25000, y + 25000]);
    return { before, after: map.getView() };
  }, key);
  expect(camera.before.pitch).toBeCloseTo(60, 1);
  expect(camera.after.pitch).toBeCloseTo(camera.before.pitch, 3);
  expect(camera.after.bearing).toBeCloseTo(camera.before.bearing, 3);
  expect(camera.after.zoom).toBeGreaterThan(camera.before.zoom);
  await expect(dialog).toHaveCount(0);
});

test('the bundled story plays all three segments in Autark and restores layer overrides', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, '../../examples/story_map.jGIS'),
      'utf8',
    ),
  );
  const filename = 'autark-story.jGIS';
  const { storySegments } = Object.values(doc.stories)[0] as {
    storySegments: string[];
  };
  const basemap = doc.layerTree.find(
    (id: string) => doc.layers[id].type === 'RasterLayer',
  );
  const marker = doc.layerTree.find(
    (id: string) => doc.layers[id].name === 'The Redeemer',
  );
  doc.layers[storySegments[0]].parameters.layerOverride = [
    {
      targetLayer: marker,
      opacity: 0.4,
      sourceProperties: { color: '#dc2848' },
    },
  ];
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', `${tmpPath}/${filename}`);
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  const switchRenderer = async (name: string) => {
    await renderer.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name, exact: true }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText(name);
    const key = await mapKeyForFile(page, filename);
    await waitForMapReady(page, key);
    return key;
  };
  const key = await switchRenderer('Autark');
  const symbols = () =>
    page.evaluate(
      (id) =>
        (window as any).jupytergisMaps[id].layerManager.layers
          .filter((layer: any) => layer.layerInfo.typeLayer === 'points')
          .map((layer: any) => ({
            opacity: layer.layerRenderInfo.opacity,
            pin: layer.layerRenderInfo.pointMarker?.anchor?.join(','),
          })),
      key,
    );
  const hasOverrideColor = () =>
    page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      const context = new OffscreenCanvas(128, 128).getContext('2d')!;
      return map.layerManager.layers.some((layer: any) => {
        const image = layer.layerRenderInfo.pointMarker?.image;
        if (!image) return false;
        context.clearRect(0, 0, 128, 128);
        context.drawImage(image, 0, 0, 128, 128);
        const { data } = context.getImageData(0, 0, 128, 128);
        return data.some(
          (value, index) =>
            index % 4 === 0 &&
            value === 220 &&
            data[index + 1] === 40 &&
            data[index + 2] === 72 &&
            data[index + 3] === 255,
        );
      });
    }, key);
  await expect
    .poll(symbols)
    .toEqual(Array(3).fill({ opacity: 1, pin: '0.5,1' }));
  await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    map.setView({ ...map.getView(), pitch: 25, bearing: 34 });
  }, key);
  await page.getByTestId('open-story-editor-button').click();
  await page.getByRole('button', { name: 'Preview story' }).click();

  const checkSegment = async (id: string) => {
    await expect(page.locator('.jgis-story-viewer-title')).toHaveText(
      doc.layers[id].name,
    );
    const [left, , right] = doc.layers[id].parameters.extent;
    const expectedLongitude =
      (((left + right) / 2) * 180) / (Math.PI * 6378137);
    await expect
      .poll(() =>
        page.evaluate(
          (id) => (window as any).jupytergisMaps[id].getView().center.longitude,
          key,
        ),
      )
      .toBeCloseTo(expectedLongitude, 3);
    const pose = await page.evaluate(
      (id) => (window as any).jupytergisMaps[id].getView(),
      key,
    );
    expect(pose.pitch).toBeCloseTo(25, 1);
    expect(pose.bearing).toBeCloseTo(34, 1);
  };
  await checkSegment(storySegments[0]);
  await expect.poll(symbols).toContainEqual({ opacity: 0.4, pin: '0.5,1' });
  await expect.poll(hasOverrideColor).toBe(true);
  for (let index = 1; index < storySegments.length; index++) {
    await page.evaluate((slide) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      model.setCurrentSegmentIndex(slide);
    }, index);
    await checkSegment(storySegments[index]);
  }
  await expect
    .poll(symbols)
    .toEqual(Array(3).fill({ opacity: 1, pin: '0.5,1' }));
  await expect.poll(hasOverrideColor).toBe(false);
  await page.getByRole('button', { name: 'Back to editor' }).click();
  const editor = page.locator('#jupytergis\\:\\:storyEditor');
  await expect(editor).toBeVisible();
  await editor.getByRole('button', { name: 'Cancel' }).click();
  await expect(editor).toHaveCount(0);
  await switchRenderer('OpenLayers');
});

test('a viewer without WebGPU opens an Autark document in OpenLayers and retains its preference', async ({
  page,
  request,
  tmpPath,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'gpu', { value: undefined }),
  );
  await page.reload();
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  const [basemap, archive] = doc.layerTree;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.layerTree = [basemap];
  doc.options.mapAdapter = 'autark';
  const xyz = doc.sources[doc.layers[basemap].parameters.source];
  xyz.parameters.url = '/autark-test-tiles/{z}/{x}/{y}.png';
  let tileRequests = 0;
  await page.route('**/autark-test-tiles/**', (route) => {
    tileRequests++;
    return route.fulfill({ path: tiles, contentType: 'image/png' });
  });
  const contents = galata.newContentsHelper(request);
  await contents.uploadContent(
    JSON.stringify(doc),
    'text',
    tmpPath + '/' + file,
  );
  await page.filebrowser.open(tmpPath + '/' + file);
  const key = await mapKeyForFile(page, file);
  await waitForMapReady(page, key);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('OpenLayers');
  expect(tileRequests).toBeGreaterThan(0);
  await expect(
    page.locator('.jp-gis-layer').filter({ hasText: doc.layers[basemap].name }),
  ).toBeVisible();
  await renderer.click();
  await expect(page.getByRole('radio', { name: /Autark/ })).toBeChecked();
});

test('switches a document from OpenLayers to Autark and back with its XYZ layer intact', async ({
  page,
  request,
  tmpPath,
}) => {
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  const [basemap, archive] = doc.layerTree;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.layerTree = [basemap];
  doc.options.mapAdapter = 'openlayers';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', tmpPath + '/' + file);
  await page.filebrowser.open(tmpPath + '/' + file);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  for (const name of ['Autark', 'OpenLayers']) {
    await renderer.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name, exact: true }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText(name);
    const key = await mapKeyForFile(page, file);
    await waitForMapReady(page, key);
    await expect(
      page
        .locator('.jp-gis-layer')
        .filter({ hasText: doc.layers[basemap].name }),
    ).toBeVisible();
    if (name === 'Autark') {
      expect(
        await page.evaluate(
          ({ key, basemap }) =>
            (window as any).jupytergisMaps[key].getTileStats(basemap)
              ?.readyTiles,
          { key, basemap },
        ),
      ).toBeGreaterThan(0);
    }
  }

  const key = await mapKeyForFile(page, file);
  const savedZoom = () =>
    page.evaluate(
      () =>
        (window as any).jupyterapp.shell.currentWidget.model.getOptions().zoom,
    );
  const originalZoom = await savedZoom();
  const setSharedRenderer = (name: string) =>
    page.evaluate((id) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      model.sharedModel.setOption('mapAdapter', id);
    }, name);
  await setSharedRenderer('maplibre');
  await expect(renderer).toContainText('MapLibre');
  await waitForMapReady(page, key);
  const mapLibreZoom = await page.evaluate(
    (id) => (window as any).jupytergisMaps[id].getZoom(),
    key,
  );
  expect(mapLibreZoom).toBeCloseTo(originalZoom - 1, 5);
  await setSharedRenderer('openlayers');
  await expect(renderer).toContainText('OpenLayers');
  await waitForMapReady(page, key);
  await expect.poll(savedZoom).toBeCloseTo(originalZoom, 5);

  await page.evaluate((zoom) => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    model.setOptions({ mapAdapter: 'maplibre', zoom });
  }, originalZoom);
  await expect(renderer).toContainText('MapLibre');
  await waitForMapReady(page, key);
  await expect.poll(savedZoom).toBeCloseTo(originalZoom, 5);
});

test('Autark follows the saved layer swipe and its keyboard divider', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-swipe.jGIS';
  const left = [204, 24, 34] as const;
  const right = [12, 86, 210] as const;
  for (const [id, rgb] of [
    ['left', left],
    ['right', right],
  ] as const) {
    const body = await solidTile(page, rgb);
    await page.route(`**/autark-swipe/${id}/**`, (route) =>
      route.fulfill({ body, contentType: 'image/png' }),
    );
  }
  const doc = {
    schemaVersion: '0.6.0',
    layerTree: ['left', 'right'],
    layers: Object.fromEntries(
      ['left', 'right'].map((id) => [
        id,
        {
          name: id,
          type: 'RasterLayer',
          visible: true,
          parameters: { source: id, opacity: 1 },
        },
      ]),
    ),
    sources: Object.fromEntries(
      ['left', 'right'].map((id) => [
        id,
        {
          name: id,
          type: 'RasterSource',
          parameters: {
            url: `/autark-swipe/${id}/{z}/{x}/{y}.png`,
            attribution: 'Test tiles',
          },
        },
      ]),
    ),
    options: {
      mapAdapter: 'autark',
      projection: 'EPSG:3857',
      longitude: 0,
      latitude: 0,
      zoom: 4,
      comparison: { mode: 'swipe', layers: ['left', 'right'] },
    },
    metadata: {},
  };
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const divider = page.getByRole('slider', {
    name: 'Layer comparison divider',
  });
  await expect(divider).toBeVisible();
  const tileColorAt = async (longitude: number) => {
    const [red, green, blue] = await readMapPixel(page, key, longitude, 2);
    if (red > 140 && red > green + 50 && red > blue + 50) return 'red';
    if (blue > 140 && blue > green + 50 && blue > red + 50) return 'blue';
  };
  await expect.poll(() => tileColorAt(-1)).toBe('red');
  await expect.poll(() => tileColorAt(1)).toBe('blue');
  await divider.press('ArrowRight');
  await divider.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', '54');
  await expect.poll(() => tileColorAt(1)).toBe('red');
  await divider.getByRole('button', { name: 'Stop comparing' }).click();
  await expect(divider).toHaveCount(0);
  await expect.poll(() => tileColorAt(-1)).toBe('blue');
});

test('dragging a tile layer in the Layers panel updates its order around a vector layer', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-tile-layer-order.jGIS';
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  const [basemap, archive] = doc.layerTree;
  const tilesId = doc.layers[basemap].parameters.source;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.options.mapAdapter = 'autark';
  doc.layerTree = [basemap, 'regions', 'overlay'];
  doc.sources[tilesId].parameters.url = '/autark-order-tiles/{z}/{x}/{y}.png';
  doc.layers.overlay = {
    ...doc.layers[basemap],
    name: 'Overlay Tiles',
    parameters: { source: tilesId, opacity: 0.5 },
  };
  doc.layers.regions = {
    type: 'VectorLayer',
    name: 'Regions',
    visible: true,
    parameters: { source: 'region-data' },
  };
  doc.sources['region-data'] = {
    type: 'GeoJSONSource',
    name: 'Regions',
    parameters: {
      data: {
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [1.4, 47.8],
              [2.6, 47.8],
              [2.6, 48.6],
              [1.4, 48.6],
              [1.4, 47.8],
            ],
          ],
        },
      },
    },
  };
  await page.route('**/autark-order-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  const order = () =>
    page.evaluate(
      (id) => (window as any).jupytergisMaps[id].getLayerOrder(),
      key,
    );
  await expect.poll(order).toEqual([basemap, 'regions', 'overlay']);
  await waitForMapReady(page, key);

  const bottomTile = page
    .locator('.jp-gis-layer')
    .filter({ hasText: doc.layers[basemap].name });
  const topTile = page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Overlay Tiles' });
  await bottomTile.dragTo(topTile, {
    sourcePosition: { x: 95, y: 12 },
    targetPosition: { x: 95, y: 5 },
  });
  await expect.poll(order).toEqual(['regions', 'overlay', basemap]);
});

test('the France document keeps its layers, styles and view through renderer switches and reopening', async ({
  page,
  request,
  tmpPath,
}) => {
  const examples = path.resolve(__dirname, '../../examples');
  const doc = JSON.parse(
    readFileSync(path.join(examples, 'maplibre/geojson.jGIS'), 'utf8'),
  );
  const filename = 'france-regions.jGIS';
  const [basemap, regions] = doc.layerTree;
  const regionLayer = doc.layers[regions];
  const fill = [220, 30, 70, 1];
  regionLayer.parameters.symbologyState = {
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
  doc.options.mapAdapter = 'openlayers';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );

  const contents = galata.newContentsHelper(request);
  await contents.uploadFile(
    path.join(examples, 'data/france_regions.geojson'),
    `${tmpPath}/data/france_regions.geojson`,
  );
  const documentPath = `${tmpPath}/maps/${filename}`;
  await contents.uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  const switchRenderer = async (name: string) => {
    await renderer.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name, exact: true }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText(name);
    return mapKeyForFile(page, filename);
  };
  await expect(renderer).toContainText('OpenLayers');
  let key = await switchRenderer('Autark');
  await expect
    .poll(() =>
      page.evaluate(
        (id) => (window as any).jupytergisMaps[id].getLayerOrder(),
        key,
      ),
    )
    .toEqual([basemap, regions]);
  await waitForMapReady(page, key);

  const canvas = page.locator('[data-jgis-map] canvas');
  const point = await page.evaluate(
    (id) => (window as any).jupytergisMaps[id].lonLatToScreen(2.35, 48.86),
    key,
  );
  const box = (await canvas.boundingBox())!;
  const readPixel = async () => {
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
      return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
    }, screenshot.toString('base64'));
  };
  await expect.poll(readPixel).toEqual(fill.slice(0, 3));
  const layer = page
    .locator('.jp-gis-layer')
    .filter({ hasText: regionLayer.name });
  await layer.getByTitle('Hide layer').click();
  await expect.poll(readPixel).not.toEqual(fill.slice(0, 3));
  await layer.getByTitle('Show layer').click();
  await expect.poll(readPixel).toEqual(fill.slice(0, 3));

  const hasDevelopmentView = await page.evaluate(
    (id) => typeof (window as any).jupytergisMaps[id].getView === 'function',
    key,
  );
  if (hasDevelopmentView) {
    await test.step('Save layer opacity and order, then verify the same view after reopening', async () => {
      const view = () =>
        page.evaluate(
          (id) => (window as any).jupytergisMaps[id].getView(),
          key,
        );
      const original = await view();
      await page.evaluate(
        ({ basemap, regions }) => {
          const model = (window as any).jupyterapp.shell.currentWidget.model;
          const layer = model.getLayer(regions);
          model.sharedModel.updateLayer(regions, {
            ...layer,
            parameters: { ...layer.parameters, opacity: 0.6 },
          });
          model.moveItemRelatedTo(regions, basemap, false);
        },
        { basemap, regions },
      );
      const layerState = () =>
        page.evaluate(
          ({ key, regions }) => {
            const map = (window as any).jupytergisMaps[key];
            return {
              order: map.getLayerOrder(),
              opacity:
                map.layerManager.searchByLayerId(regions)?.layerRenderInfo
                  .opacity,
            };
          },
          { key, regions },
        );
      await expect
        .poll(layerState)
        .toEqual({ order: [regions, basemap], opacity: 0.6 });
      await page.evaluate(() =>
        (window as any).jupyterapp.commands.execute('docmanager:save'),
      );
      await page.activity.closePanel(filename);
      await page.filebrowser.open(documentPath);
      key = await mapKeyForFile(page, filename);
      await waitForMapReady(page, key);
      await expect
        .poll(layerState)
        .toEqual({ order: [regions, basemap], opacity: 0.6 });
      key = await switchRenderer('OpenLayers');
      await waitForMapReady(page, key);
      const state = await page.evaluate((id) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        const openLayers = (window as any).jupytergisMaps[id].getView();
        const options = model.getOptions();
        return {
          ids: Object.keys(model.getLayers()),
          zoom: openLayers.getZoom(),
          longitude: options.longitude,
          latitude: options.latitude,
        };
      }, key);
      expect(new Set(state.ids)).toEqual(new Set([basemap, regions]));
      expect(state.zoom).toBeCloseTo(original.zoom, 5);
      expect(state.longitude).toBeCloseTo(original.center.longitude, 5);
      expect(state.latitude).toBeCloseTo(original.center.latitude, 5);
      key = await switchRenderer('Autark');
      await waitForMapReady(page, key);
      await expect
        .poll(layerState)
        .toEqual({ order: [regions, basemap], opacity: 0.6 });
    });
    await test.step('Identify Île-de-France and clear the result on a miss', async () => {
      await layer.click();
      await page.evaluate(() =>
        (window as any).jupyterapp.commands.execute('jupytergis:identify'),
      );
      const clickAt = async (lon: number, lat: number) => {
        const [px, py] = await page.evaluate(
          ({ key, lon, lat }) =>
            (window as any).jupytergisMaps[key].lonLatToScreen(lon, lat),
          { key, lon, lat },
        );
        const rect = (await canvas.boundingBox())!;
        await page.mouse.click(rect.x + px, rect.y + py);
      };
      const identified = () =>
        page.evaluate(
          () =>
            (window as any).jupyterapp.shell.currentWidget.model.localState
              .identifiedFeatures?.value,
        );
      await clickAt(2.35, 48.86);
      await expect
        .poll(identified)
        .toMatchObject([{ feature: { code: '11', nom: 'Île-de-France' } }]);
      await clickAt(-8, 46.6);
      await expect.poll(identified).toEqual([]);
      await clickAt(2.35, 48.86);
      await expect.poll(identified).toHaveLength(1);
      await page.evaluate((id) => {
        (
          window as any
        ).jupyterapp.shell.currentWidget.model.sharedModel.removeLayer(id);
      }, regions);
      await expect.poll(identified).toEqual([]);
    });
  }
});

test('Autark renders the original France classification and recomputes a recipe on source edits', async ({
  page,
  request,
  tmpPath,
}) => {
  const examples = path.resolve(__dirname, '../../examples');
  const doc = JSON.parse(
    readFileSync(path.join(examples, 'maplibre/geojson.jGIS'), 'utf8'),
  );
  const filename = 'france-classified.jGIS';
  const [basemap, regions] = doc.layerTree;
  const regionLayer = doc.layers[regions];
  const sourceId = regionLayer.parameters.source;
  doc.options.mapAdapter = 'autark';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  const contents = galata.newContentsHelper(request);
  await contents.uploadFile(
    path.join(examples, 'data/france_regions.geojson'),
    `${tmpPath}/data/france_regions.geojson`,
  );
  const documentPath = `${tmpPath}/maps/${filename}`;
  await contents.uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const stopValues = (): Promise<number[]> =>
    page.evaluate(
      ({ key, regions }) => {
        const layer = (window as any).jupytergisMaps[
          key
        ]?.layerManager.searchByLayerId(regions);
        return (
          layer?.layerRenderInfo.colormap.config.explicitStops?.stops.map(
            ({ value }: { value: number }) => value,
          ) ?? []
        );
      },
      { key, regions },
    );
  await expect.poll(async () => (await stopValues()).length).toBe(10);

  const point = await page.evaluate(
    (id) => (window as any).jupytergisMaps[id].lonLatToScreen(2.35, 48.86),
    key,
  );
  const box = (await page.locator('[data-jgis-map] canvas').boundingBox())!;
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
        return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3);
      }, screenshot.toString('base64'));
    })
    .toEqual([222, 170, 42]);

  const recipe =
    regionLayer.parameters.symbologyState.layers[0].rules[0].mappings[0].scale
      .params;
  delete recipe.colorStops;
  delete recipe.domain;
  recipe.nShades = 4;
  await page.evaluate(
    ({ regions, regionLayer }) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      model.sharedModel.updateLayer(regions, regionLayer);
    },
    { regions, regionLayer },
  );
  await expect.poll(stopValues).toEqual([0]);
  const collection = JSON.parse(
    readFileSync(path.join(examples, 'data/france_regions.geojson'), 'utf8'),
  ) as { features: { properties: { code: string | number } }[] };
  for (const feature of collection.features) {
    feature.properties.code = Number(feature.properties.code);
  }
  const maxCode = Math.max(
    ...collection.features.map(({ properties }) => Number(properties.code)),
  );
  const updateSource = () =>
    page.evaluate(
      ({ sourceId, data }) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        const source = model.getSource(sourceId);
        model.sharedModel.updateSource(sourceId, {
          ...source,
          parameters: { data },
        });
      },
      { sourceId, data: collection },
    );
  await updateSource();
  await expect.poll(async () => (await stopValues()).at(-1)).toBe(maxCode);
  collection.features.find(
    ({ properties }) => properties.code === 11,
  )!.properties.code = 200;
  await updateSource();
  await expect.poll(async () => (await stopValues()).at(-1)).toBe(200);

  regionLayer.parameters.symbologyState.layers[0].rules = [
    {
      id: 'zoom-fill',
      when: [{ type: 'zoomRange', minZoom: 8 }],
      mappings: [
        {
          encodings: ['fill-color'],
          scale: {
            scheme: 'constant_rgba',
            params: { value: [220, 30, 70, 1] },
          },
        },
      ],
    },
  ];
  await page.evaluate(
    ({ regions, regionLayer }) => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      model.sharedModel.updateLayer(regions, regionLayer);
    },
    { regions, regionLayer },
  );
  const panAndZoom = (zoom: number) =>
    page.evaluate(
      ({ key, zoom }) =>
        (window as any).jupytergisMaps[key].setView({
          center: { longitude: 2.35, latitude: 48.86 },
          zoom,
        }),
      { key, zoom },
    );
  const parisPixel = () => readMapPixel(page, key, 2.35, 48.86);
  await panAndZoom(7);
  await expect.poll(parisPixel).not.toEqual([220, 30, 70]);
  await panAndZoom(9);
  await expect.poll(parisPixel).toEqual([220, 30, 70]);
  await panAndZoom(7);
  await expect.poll(parisPixel).not.toEqual([220, 30, 70]);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('source edits update both Autark layers and a deleted source ignores a late file response', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'editable-autark.jGIS';
  const sourceId = 'regions-source';
  const layerIds = ['boundaries', 'districts'];
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  doc.options.mapAdapter = 'autark';
  doc.layerTree = layerIds;
  doc.layers = Object.fromEntries(
    layerIds.map((id, index) => [
      id,
      {
        name: id,
        type: 'VectorLayer',
        visible: true,
        parameters: { source: sourceId, opacity: index === 0 ? 1 : 0.5 },
      },
    ]),
  );
  const empty = { type: 'FeatureCollection', features: [] };
  const polygon = (x: number) => ({
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        id: 'district',
        properties: { name: 'District' },
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [x, 46],
              [x + 1, 46],
              [x + 1, 47],
              [x, 47],
              [x, 46],
            ],
          ],
        },
      },
    ],
  });
  const source = (parameters: { data?: object; path?: string }) => ({
    name: 'Regions',
    type: 'GeoJSONSource',
    parameters,
  });
  doc.sources = { [sourceId]: source({ data: empty }) };
  const contents = galata.newContentsHelper(request);
  const documentPath = `${tmpPath}/${filename}`;
  await contents.uploadContent(JSON.stringify(doc), 'text', documentPath);
  await contents.uploadContent(
    JSON.stringify(polygon(4)),
    'text',
    `${tmpPath}/late-regions.geojson`,
  );
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  const replaceSource = (parameters: Parameters<typeof source>[0]) =>
    page.evaluate(
      ({ id, next }) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        model.sharedModel.updateSource(id, next);
      },
      { id: sourceId, next: source(parameters) },
    );
  const readLayers = () =>
    page.evaluate(
      ({ key, ids }) => {
        const map = (window as any).jupytergisMaps[key];
        return {
          order: map.getLayerOrder(),
          layers: ids.map((id) => {
            const layer = map.layerManager.searchByLayerId(id);
            if (!layer) return null;
            const { opacity, fillOpacity = 1 } = layer.layerRenderInfo;
            return { x: layer.position[0], opacity: opacity * fillOpacity };
          }),
        };
      },
      { key, ids: layerIds },
    );
  expect(await readLayers()).toEqual({ order: [], layers: [null, null] });
  await replaceSource({ data: polygon(1) });
  await expect.poll(async () => (await readLayers()).order).toEqual(layerIds);
  const original = await readLayers();
  expect(original.layers.map((layer) => layer?.opacity)).toEqual([0.4, 0.2]);
  expect(original.layers[0]?.x).toBe(original.layers[1]?.x);

  await replaceSource({ data: polygon(2) });
  await expect
    .poll(async () => {
      const { order, layers } = await readLayers();
      return (
        order.length === 2 &&
        layers[0]?.x === layers[1]?.x &&
        layers[0]?.x !== original.layers[0]?.x &&
        layers[0]?.opacity === 0.4 &&
        layers[1]?.opacity === 0.2
      );
    })
    .toBe(true);

  await replaceSource({ data: empty });
  await expect.poll(readLayers).toEqual({ order: [], layers: [null, null] });
  await replaceSource({ data: polygon(2) });
  await expect.poll(async () => (await readLayers()).order).toEqual(layerIds);

  let release!: () => void;
  const delay = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lateFile = '**/api/contents/**/late-regions.geojson?*';
  let fileRequests = 0;
  await page.route(lateFile, async (route) => {
    fileRequests++;
    await delay;
    await route.continue();
  });
  const requestStarted = page.waitForRequest(lateFile);
  const responseReceived = page.waitForResponse(lateFile);
  try {
    const beforeFetch = await readLayers();
    await replaceSource({ path: 'late-regions.geojson' });
    await requestStarted;
    expect(await readLayers()).toEqual(beforeFetch);
    const row = page.locator('.jp-gis-layer').filter({ hasText: layerIds[0] });
    await row.getByTitle('Hide layer').click();
    await expect
      .poll(async () => (await readLayers()).order)
      .toEqual([layerIds[1]]);
    await page.evaluate(
      ({ sourceId, layerIds }) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        for (const id of layerIds) model.sharedModel.removeLayer(id);
        model.sharedModel.removeSource(sourceId);
      },
      { sourceId, layerIds },
    );
    expect(await readLayers()).toEqual({ order: [], layers: [null, null] });
  } finally {
    release();
  }
  const response = await responseReceived;
  expect(response.ok()).toBe(true);
  await response.finished();
  expect(fileRequests).toBe(1);
  await expect.poll(readLayers).toEqual({ order: [], layers: [null, null] });
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('Autark captures a drag, saves the view, and aligns with OpenLayers and MapLibre', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'camera-autark.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  Object.assign(doc.options, {
    mapAdapter: 'autark',
    longitude: 2.3,
    latitude: 46.6,
    zoom: 6,
    bearing: 0,
    pitch: 0,
  });
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('Autark');
  let key = await mapKeyForFile(page, filename);
  test.skip(
    !(await page.evaluate(
      (id) => typeof (window as any).jupytergisMaps[id].getView === 'function',
      key,
    )),
    'The camera API comes from the local Autark development build.',
  );
  await waitForMapReady(page, key);
  const canvas = page.locator('[data-jgis-map] canvas');
  const box = (await canvas.boundingBox())!;
  await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    const input = { presses: 0, menus: 0, captured: false };
    (window as any).autarkTestInput = input;
    map.canvas.parentElement.addEventListener(
      'pointerdown',
      () => input.presses++,
    );
    map.canvas.parentElement.addEventListener(
      'contextmenu',
      () => input.menus++,
    );
    map.canvas.addEventListener('pointermove', (event: PointerEvent) => {
      if (event.clientX < map.canvas.getBoundingClientRect().left) {
        input.captured = map.canvas.hasPointerCapture(event.pointerId);
      }
    });
  }, key);
  const x = box.x + 60;
  const y = box.y + box.height / 2;
  await page.mouse.click(x, y, { button: 'right' });
  await page.keyboard.press('Escape');
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(box.x - 12, y + 20, { steps: 6 });
  await page.mouse.up();
  const input = await page.evaluate(() => (window as any).autarkTestInput);
  expect(input).toEqual({ presses: 2, menus: 1, captured: true });

  const savedOptions = () =>
    page.evaluate(() =>
      (window as any).jupyterapp.shell.currentWidget.model.getOptions(),
    );
  await expect
    .poll(async () => (await savedOptions()).longitude)
    .not.toBeCloseTo(2.3, 4);
  const afterDrag = await savedOptions();
  expect(afterDrag.extent).toHaveLength(4);

  const landmark = [2.35, 46.6] as const;
  const viewport = () =>
    page.evaluate(
      ({ key, landmark }) => {
        const map = (window as any).jupytergisMaps[key];
        const project = (longitude: number, latitude: number) => {
          const radius = 6378137;
          const radians = Math.PI / 180;
          return [
            radius * longitude * radians,
            radius * Math.log(Math.tan(Math.PI / 4 + (latitude * radians) / 2)),
          ];
        };
        if (typeof map.lonLatToScreen === 'function') {
          return {
            renderer: 'Autark',
            pixel: map.lonLatToScreen(...landmark),
            extent: map.getBounds(),
            resolution: map.getResolution(),
          };
        }
        if (typeof map.project === 'function') {
          const { x, y } = map.project(landmark);
          const bounds = map.getBounds();
          return {
            renderer: 'MapLibre',
            pixel: [x, y],
            extent: [
              ...project(bounds.getWest(), bounds.getSouth()),
              ...project(bounds.getEast(), bounds.getNorth()),
            ],
          };
        }
        return {
          renderer: 'OpenLayers',
          pixel: map.getPixelFromCoordinate(project(...landmark)),
          extent: map.getView().calculateExtent(map.getSize()),
        };
      },
      { key, landmark },
    );
  const initial = await viewport();
  expect(initial.resolution).toBeGreaterThan(0);
  const expectAligned = async (name: string) => {
    await expect.poll(async () => (await viewport()).renderer).toBe(name);
    const current = await viewport();
    expect(
      Math.hypot(
        current.pixel[0] - initial.pixel[0],
        current.pixel[1] - initial.pixel[1],
      ),
      `${name} landmark displacement in CSS pixels`,
    ).toBeLessThan(2);
    expect(current.extent, `${name} projected viewport extent`).toHaveLength(4);
    for (const [index, edge] of ['west', 'south', 'east', 'north'].entries()) {
      expect(
        Math.abs(current.extent[index] - initial.extent[index]) /
          initial.resolution,
        `${name} ${edge} edge displacement in CSS pixels`,
      ).toBeLessThan(2);
    }
  };
  expect(initial.extent).toHaveLength(4);
  expect(afterDrag.extent).toEqual(initial.extent);
  for (const name of ['OpenLayers', 'MapLibre', 'Autark']) {
    await renderer.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name, exact: true }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText(name);
    key = await mapKeyForFile(page, filename);
    await waitForMapReady(page, key);
    await expectAligned(name);
  }
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('docmanager:save'),
  );
  await page.activity.closePanel(filename);
  await page.filebrowser.open(documentPath);
  key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  await expectAligned('Autark');
});

test('Autark follows a collaborator without republishing the view', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-follow.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  Object.assign(doc.options, {
    mapAdapter: 'autark',
    longitude: 2,
    latitude: 46,
    zoom: 5,
  });
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  await expect(
    page.getByRole('button', { name: /^Map renderer:/ }),
  ).toContainText('Autark');
  const key = await mapKeyForFile(page, filename);
  test.skip(
    !(await page.evaluate(
      (id) => typeof (window as any).jupytergisMaps[id].getView === 'function',
      key,
    )),
    'The camera API comes from the local Autark development build.',
  );
  await waitForMapReady(page, key);
  const getLocalView = () =>
    page.evaluate(() => {
      const model = (window as any).jupyterapp.shell.currentWidget.model;
      return {
        options: model.getOptions(),
        viewport: model.localState.viewportState,
      };
    });
  const initial = await getLocalView();
  await page.evaluate(() => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    const id = -1;
    const viewport = {
      coordinates: { x: 5, y: 44 },
      zoom: 7,
      extent: [4, 43, 6, 45],
    };
    model.sharedModel.awareness
      .getStates()
      .set(id, { viewportState: { value: viewport } });
    model.setUserToFollow(id);
  });
  const readMap = () =>
    page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      return { view: map.getView(), enabled: map.navigationEnabled };
    }, key);
  await expect
    .poll(async () => (await readMap()).view.center.longitude)
    .toBeCloseTo(5, 5);
  expect((await readMap()).enabled).toBe(false);
  expect(await getLocalView()).toEqual(initial);
  await page.evaluate(() => {
    const model = (window as any).jupyterapp.shell.currentWidget.model;
    model.setUserToFollow(undefined);
    model.sharedModel.awareness.getStates().delete(-1);
  });
  await expect.poll(async () => (await readMap()).enabled).toBe(true);
});

test('Autark initializes in a hidden panel and resizes without changing the saved scale', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-first-layout.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  doc.options.mapAdapter = 'autark';
  const style = await page.addStyleTag({
    content: '.jgis-mainview-stage { display: none !important; }',
  });
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  let key: string;
  try {
    key = await mapKeyForFile(page, filename);
    await expect(
      page.getByRole('button', { name: /^Map renderer:/ }),
    ).toContainText('Autark');
    expect(
      await page.evaluate(
        (id) => (window as any).jupytergisMaps[id].getView(),
        key,
      ),
    ).toBeNull();
  } finally {
    await style.evaluate((element) => element.parentNode?.removeChild(element));
  }
  await waitForMapReady(page, key);
  const viewport = () =>
    page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      return {
        width: map.renderer.cssWidth,
        height: map.renderer.cssHeight,
        view: map.getView(),
      };
    }, key);
  const before = await viewport();
  await page
    .locator('.jgis-mainview-stage')
    .evaluate((element: HTMLElement) => {
      element.style.width = '560px';
      element.style.height = '420px';
    });
  await expect.poll(async () => (await viewport()).width).toBe(560);
  const after = await viewport();
  expect(after.height).toBe(420);
  expect(after.view.center.longitude).toBeCloseTo(
    before.view.center.longitude,
    5,
  );
  expect(after.view.center.latitude).toBeCloseTo(
    before.view.center.latitude,
    5,
  );
  expect(after.view.zoom).toBeCloseTo(before.view.zoom, 5);
});

test('GPU device loss falls back to OpenLayers without changing the document renderer', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-device-loss.jGIS';
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  const [basemap, archive] = doc.layerTree;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.layerTree = [basemap];
  doc.options.mapAdapter = 'autark';
  doc.sources[doc.layers[basemap].parameters.source].parameters.url =
    '/autark-test-tiles/{z}/{x}/{y}.png';
  await page.route('**/autark-test-tiles/**', (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('Autark');
  await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    map.setView({ center: { longitude: 2.35, latitude: 48.86 }, zoom: 5 });
    map.renderer.device.destroy();
  }, key);
  await expect(renderer).toContainText('OpenLayers');
  const recovered = await mapKeyForFile(page, filename);
  await waitForMapReady(page, recovered);
  const state = await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    const options = (
      window as any
    ).jupyterapp.shell.currentWidget.model.getOptions();
    return {
      center: map.getView().getCenter(),
      zoom: map.getView().getZoom(),
      requested: options.mapAdapter,
    };
  }, recovered);
  expect(state.center[0]).toBeCloseTo(261600.8, 0);
  expect(state.center[1]).toBeCloseTo(6251139.6, 0);
  expect(state.zoom).toBeCloseTo(5, 5);
  expect(state.requested).toBe('autark');
  await expect(
    page.locator('.jp-gis-layer').filter({ hasText: doc.layers[basemap].name }),
  ).toBeVisible();
});

test('mixed GeoJSON identifies the original feature once across all geometry families', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'autark-mixed.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  Object.assign(doc.options, {
    mapAdapter: 'autark',
    longitude: 2.35,
    latitude: 48.86,
    zoom: 8,
  });
  doc.layerTree = ['mixed'];
  doc.layers = {
    mixed: {
      name: 'Mixed features',
      type: 'VectorLayer',
      visible: true,
      parameters: { source: 'mixed-data' },
    },
  };
  doc.sources = {
    'mixed-data': {
      name: 'Mixed GeoJSON',
      type: 'GeoJSONSource',
      parameters: {
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              id: 'null-geometry',
              properties: {},
              geometry: null,
            },
            {
              type: 'Feature',
              properties: { label: 'Original mixed feature' },
              geometry: {
                type: 'GeometryCollection',
                geometries: [
                  {
                    type: 'Polygon',
                    coordinates: [
                      [
                        [2.3, 48.82],
                        [2.4, 48.82],
                        [2.4, 48.9],
                        [2.3, 48.9],
                        [2.3, 48.82],
                      ],
                    ],
                  },
                  {
                    type: 'LineString',
                    coordinates: [
                      [2.31, 48.86],
                      [2.39, 48.86],
                    ],
                  },
                  {
                    type: 'MultiPoint',
                    coordinates: [
                      [2.35, 48.86],
                      [2.38, 48.89],
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    },
  };
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const nativeLayers = () =>
    page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      return map.getLayerOrder().map((layerId: string) => {
        const layer = map.layerManager.searchByLayerId(layerId);
        return {
          family: layer.layerInfo.typeLayer,
          highlighted: layer.highlightedIds,
        };
      });
    }, key);
  await expect
    .poll(async () =>
      (await nativeLayers()).map((layer: { family: string }) => layer.family),
    )
    .toEqual(['polygons', 'polylines', 'points']);
  await page
    .locator('.jp-gis-layer')
    .filter({ hasText: 'Mixed features' })
    .click();
  await page.evaluate(() =>
    (window as any).jupyterapp.commands.execute('jupytergis:identify'),
  );
  const pixel = await page.evaluate((id) => {
    const map = (window as any).jupytergisMaps[id];
    const [x, y] = map.lonLatToScreen(2.35, 48.86);
    const rect = map.canvas.getBoundingClientRect();
    return [rect.left + x, rect.top + y];
  }, key);
  await page.mouse.click(pixel[0], pixel[1]);
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.localState
            .identifiedFeatures?.value,
      ),
    )
    .toMatchObject([
      {
        feature: {
          label: 'Original mixed feature',
          _geometry: { type: 'GeometryCollection' },
        },
      },
    ]);
  expect(await nativeLayers()).toEqual([
    { family: 'polygons', highlighted: [0] },
    { family: 'polylines', highlighted: [0] },
    { family: 'points', highlighted: [0] },
  ]);
});

test('an unavailable renderer id is preserved when a document opens in OpenLayers', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'unavailable-renderer.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  doc.options.mapAdapter = 'example-renderer';
  const documentPath = `${tmpPath}/${filename}`;
  await galata
    .newContentsHelper(request)
    .uploadContent(JSON.stringify(doc), 'text', documentPath);
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const renderer = page.getByRole('button', { name: /^Map renderer:/ });
  await expect(renderer).toContainText('OpenLayers');
  await renderer.click();
  await expect(page.getByRole('dialog')).toContainText(
    'example-renderer (unavailable)',
  );
  await page.getByRole('button', { name: 'Cancel' }).click();
  expect(
    await page.evaluate(
      () =>
        (window as any).jupyterapp.shell.currentWidget.model.getOptions()
          .mapAdapter,
    ),
  ).toBe('example-renderer');
});

test('closing a map with a pending tile request leaves the other map interactive', async ({
  page,
  request,
  tmpPath,
}) => {
  const slowFile = 'autark-closing.jGIS';
  const liveFile = 'autark-survivor.jGIS';
  const doc = JSON.parse(readFileSync(fixture, 'utf8'));
  const [basemap, archive] = doc.layerTree;
  delete doc.sources[doc.layers[archive].parameters.source];
  delete doc.layers[archive];
  doc.layerTree = [basemap];
  doc.options.mapAdapter = 'autark';
  const url = doc.sources[doc.layers[basemap].parameters.source].parameters;
  const slowRoute = '**/autark-delayed-tiles/**';
  const liveRoute = '**/autark-live-tiles/**';
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  let activeRoutes = 0;
  await page.route(slowRoute, async (route) => {
    activeRoutes++;
    try {
      await stalled;
      await route.fulfill({ path: tiles, contentType: 'image/png' });
    } finally {
      activeRoutes--;
    }
  });
  await page.route(liveRoute, (route) =>
    route.fulfill({ path: tiles, contentType: 'image/png' }),
  );
  const contents = galata.newContentsHelper(request);
  url.url = '/autark-live-tiles/{z}/{x}/{y}.png';
  await contents.uploadContent(
    JSON.stringify(doc),
    'text',
    `${tmpPath}/${liveFile}`,
  );
  url.url = '/autark-delayed-tiles/{z}/{x}/{y}.png';
  await contents.uploadContent(
    JSON.stringify(doc),
    'text',
    `${tmpPath}/${slowFile}`,
  );
  await page.filebrowser.open(`${tmpPath}/${liveFile}`);
  const liveKey = await mapKeyForFile(page, liveFile);
  await waitForMapReady(page, liveKey);
  const requestStarted = page.waitForRequest(slowRoute);
  try {
    await page.filebrowser.open(`${tmpPath}/${slowFile}`);
    const slowKey = await mapKeyForFile(page, slowFile);
    await requestStarted;
    await expect(page.locator('[title^="Map tiles:"]')).toBeVisible();
    await page.evaluate((id) => {
      const map = (window as any).jupytergisMaps[id];
      const events = { render: 0, tileProgress: 0, layerError: 0 };
      (window as any).closedMapEvents = events;
      map.events.on('render', () => events.render++);
      map.events.on('tileProgress', () => events.tileProgress++);
      map.events.on('layerError', () => events.layerError++);
    }, slowKey);
    await page.activity.closePanel(slowFile);
    await expect
      .poll(() =>
        page.evaluate(
          (id) => Boolean((window as any).jupytergisMaps[id]),
          slowKey,
        ),
      )
      .toBe(false);
    const events = () => page.evaluate(() => (window as any).closedMapEvents);
    const atClose = await events();
    release();
    await expect.poll(() => activeRoutes).toBe(0);
    const canvas = page.locator('[data-jgis-map] canvas');
    const box = (await canvas.boundingBox())!;
    const center = () =>
      page.evaluate(
        (id) => (window as any).jupytergisMaps[id].getView().center.longitude,
        liveKey,
      );
    const before = await center();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, {
      steps: 3,
    });
    await page.mouse.up();
    await expect.poll(center).not.toBeCloseTo(before, 5);
    expect(await events()).toEqual(atClose);

    const setZoomButtons = (enabled: boolean) =>
      page.evaluate(async (value) => {
        const model = (window as any).jupyterapp.shell.currentWidget.model;
        const settings = await model.settingRegistry.load(
          '@jupytergis/jupytergis-core:jupytergis-settings',
        );
        await settings.set('zoomButtonsEnabled', value);
      }, enabled);
    await setZoomButtons(true);
    try {
      const zoom = () =>
        page.evaluate(
          (id) => (window as any).jupytergisMaps[id].getView().zoom,
          liveKey,
        );
      const beforeZoom = await zoom();
      const toolbar = page.locator('.jgis-controls-toolbar');
      await toolbar
        .getByRole('button', { name: 'Zoom in', exact: true })
        .click();
      await expect.poll(zoom).toBeCloseTo(beforeZoom + 1, 5);
      const credit = page.locator('.autk-map-credit:visible').first();
      await expect(credit).toBeVisible();
      await credit.click({ trial: true, timeout: 3000 });
    } finally {
      await setZoomButtons(false);
    }
  } finally {
    release();
  }
});

test('device loss interrupts a renderer switch that is still reading a vector source', async ({
  page,
  request,
  tmpPath,
}) => {
  await page.addInitScript(() => {
    const requestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = async (options) => {
      const adapter = await requestAdapter(options);
      if (adapter) {
        const requestDevice = adapter.requestDevice.bind(adapter);
        adapter.requestDevice = async (descriptor) => {
          const device = await requestDevice(descriptor);
          (window as any).autarkTestDevice = device;
          return device;
        };
      }
      return adapter;
    };
  });
  await page.reload();

  const filename = 'autark-switch-device-loss.jGIS';
  const doc = JSON.parse(
    readFileSync(
      path.resolve(__dirname, 'gis-files/empty-france.jGIS'),
      'utf8',
    ),
  );
  doc.options.mapAdapter = 'openlayers';
  doc.layerTree = ['regions'];
  doc.layers = {
    regions: {
      name: 'Regions',
      type: 'VectorLayer',
      visible: true,
      parameters: { source: 'geojson' },
    },
  };
  const sourceName = 'switch-regions.geojson';
  doc.sources = {
    geojson: {
      name: 'Regions',
      type: 'GeoJSONSource',
      parameters: { path: sourceName },
    },
  };
  const contents = galata.newContentsHelper(request);
  await contents.uploadContent(
    '{"type":"FeatureCollection","features":[]}',
    'text',
    `${tmpPath}/${sourceName}`,
  );
  await contents.uploadContent(
    JSON.stringify(doc),
    'text',
    `${tmpPath}/${filename}`,
  );
  await page.filebrowser.open(`${tmpPath}/${filename}`);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);

  const sourceRoute = '**/api/contents/**/switch-regions.geojson?*';
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(sourceRoute, async (route) => {
    await stalled;
    await route.continue();
  });
  try {
    const readingSource = page.waitForRequest(sourceRoute);
    const renderer = page.getByRole('button', { name: /^Map renderer:/ });
    await renderer.click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('radio', { name: 'Autark', exact: true }).check();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await expect(renderer).toContainText('Autark');
    await readingSource;
    await page.evaluate(() => (window as any).autarkTestDevice.destroy());
    await expect(renderer).toContainText('OpenLayers');
    expect(
      await page.evaluate(
        () =>
          (window as any).jupyterapp.shell.currentWidget.model.getOptions()
            .mapAdapter,
      ),
    ).toBe('autark');
  } finally {
    release();
  }
  await waitForMapReady(page, await mapKeyForFile(page, filename));
});
