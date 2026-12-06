import path from 'node:path';

import { expect, galata, test } from '@jupyterlab/galata';

import { mapKeyForFile, waitForMapReady } from './utils/map';

test.use({
  launchOptions: {
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    args: ['--enable-unsafe-webgpu'],
  },
});

const fixtures = [
  {
    type: 'ShapefileSource',
    file: path.resolve(__dirname, '../../examples/data/nyc/nyc.zip'),
    longitude: -73.98,
    latitude: 40.75,
    family: 'polylines',
  },
  {
    type: 'GeoPackageVectorSource',
    file: path.resolve(__dirname, 'gis-files/autark-formats/regions.gpkg'),
    longitude: 1,
    latitude: 2,
    family: 'polygons',
  },
  {
    type: 'GeoParquetSource',
    file: path.resolve(__dirname, 'gis-files/autark-formats/regions.parquet'),
    longitude: 1,
    latitude: 2,
    family: 'polygons',
  },
];

// Both region fixtures store the same rectangle in EPSG:3857. It spans
// [0.9, 1.9] to [1.1, 2.1] in WGS 84 and has one feature named Review Region.
// Regenerate from regions.geojson in the fixture directory with:
// ogr2ogr -f GPKG -t_srs EPSG:3857 -nln regions -lco SPATIAL_INDEX=NO regions.gpkg regions.geojson
// ogr2ogr -f Parquet -t_srs EPSG:3857 -lco GEOMETRY_ENCODING=WKB regions.parquet regions.geojson
for (const { type, file, longitude, latitude, family } of fixtures) {
  test(`Autark opens a document-relative ${type}`, async ({
    page,
    request,
    tmpPath,
  }) => {
    const filename = `${type}.jGIS`;
    const dataFile = path.basename(file);
    const contents = galata.newContentsHelper(request);
    await contents.uploadFile(file, `${tmpPath}/data/${dataFile}`);
    const document = {
      schemaVersion: '0.6.0',
      layerTree: ['features'],
      layers: {
        features: {
          name: 'Source features',
          type: 'VectorLayer',
          visible: true,
          parameters: { source: 'source', opacity: 1 },
        },
      },
      sources: {
        source: {
          name: 'Vector fixture',
          type,
          parameters: {
            path: `../data/${dataFile}`,
            projection: family === 'polygons' ? 'EPSG:3857' : 'EPSG:4326',
            ...(type === 'GeoPackageVectorSource' ? { tables: 'regions' } : {}),
          },
        },
      },
      options: {
        mapAdapter: 'autark',
        projection: 'EPSG:3857',
        longitude,
        latitude,
        zoom: 12,
      },
      metadata: {},
      stories: {},
    };
    const documentPath = `${tmpPath}/maps/${filename}`;
    await contents.uploadContent(
      JSON.stringify(document),
      'text',
      documentPath,
    );
    await page.filebrowser.open(documentPath);
    await expect(
      page.getByRole('button', { name: /Map renderer: Autark/ }),
    ).toBeVisible();
    const key = await mapKeyForFile(page, filename);
    await waitForMapReady(page, key);
    const rendered = () =>
      page.evaluate((id) => {
        const map = (window as any).jupytergisMaps[id];
        return map.getLayerOrder().map((layerId: string) => {
          const layer = map.layerManager.searchByLayerId(layerId);
          return {
            type: layer.layerInfo.typeLayer,
            count: layer.components.length,
          };
        });
      }, key);
    await expect
      .poll(rendered)
      .toEqual([{ type: family, count: expect.any(Number) }]);
    expect((await rendered())[0].count).toBeGreaterThan(0);
    if (family === 'polygons') {
      const picked = () =>
        page.evaluate(
          ({ key, longitude, latitude }) => {
            const map = (window as any).jupytergisMaps[key];
            const [x, y] = map.lonLatToScreen(longitude, latitude);
            return map.queryFeatures(x, y, { layer: 'features' });
          },
          { key, longitude, latitude },
        );
      await expect.poll(picked).toEqual([0]);
    }
  });
}

test('Autark renders polygon records with nested accessors and holes', async ({
  page,
  request,
  tmpPath,
}) => {
  const filename = 'polygon-records.jGIS';
  const contents = galata.newContentsHelper(request);
  const documentPath = `${tmpPath}/maps/${filename}`;
  await contents.uploadContent(
    JSON.stringify([
      {
        name: 'Region with a hole',
        shape: {
          rings: [
            [
              [0.9, 1.9],
              [1.1, 1.9],
              [1.1, 2.1],
              [0.9, 2.1],
            ],
            [
              [0.98, 1.98],
              [0.98, 2.02],
              [1.02, 2.02],
              [1.02, 1.98],
            ],
          ],
        },
      },
    ]),
    'text',
    `${tmpPath}/data/polygons.json`,
  );
  await contents.uploadContent(
    JSON.stringify({
      schemaVersion: '0.6.0',
      layerTree: ['regions', 'outlines'],
      layers: {
        regions: {
          name: 'Regions',
          type: 'PolygonLayer',
          visible: true,
          parameters: { source: 'source', stroked: false },
        },
        outlines: {
          name: 'Outlines',
          type: 'PolygonLayer',
          visible: true,
          parameters: { source: 'source', filled: false },
        },
      },
      sources: {
        source: {
          name: 'Polygon records',
          type: 'PolygonSource',
          parameters: {
            path: '../data/polygons.json',
            polygonField: '(row) => row.shape.rings',
          },
        },
      },
      options: {
        mapAdapter: 'autark',
        projection: 'EPSG:3857',
        longitude: 1,
        latitude: 2,
        zoom: 12,
      },
      metadata: {},
      stories: {},
    }),
    'text',
    documentPath,
  );
  await page.filebrowser.open(documentPath);
  const key = await mapKeyForFile(page, filename);
  await waitForMapReady(page, key);
  const picks = () =>
    page.evaluate(async (id) => {
      const map = (window as any).jupytergisMaps[id];
      const pick = (layer: string, longitude: number) =>
        map.queryFeatures(...map.lonLatToScreen(longitude, 2), {
          layer,
          tolerance: 4,
        });
      return [
        await pick('regions', 1.05),
        await pick('regions', 1),
        await pick('outlines', 1.05),
        await pick('outlines', 1.1),
      ];
    }, key);
  await expect.poll(picks).toEqual([[0], [], [], [0]]);
});
