# Test the published Autark SDK

Run this smoke suite from a JupyterGIS checkout with its development dependencies installed. Activate the Python environment that provides `jupyter` and `jupyter-builder` on `PATH`, then build the JupyterGIS frontend with `pnpm run build:dev`. The browser needs WebGPU for the Autark rendering cases. Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to use an installed Chrome, or use the Chromium installed by Playwright.

```sh
cd ui-tests
node run-autark-published.mjs
```

The script downloads `@urban-toolkit/autk-map@5.0.0-rc.3` from npm and aliases its ESM entry in a copy of the built JupyterGIS core extension. To use a previously downloaded npm tarball, set `JGIS_AUTARK_RC3_TARBALL` to its path. The runner checks the extracted package name and version before bundling.

The test server binds to `127.0.0.1:8890`. Set `JGIS_AUTARK_PUBLISHED_PORT` to use another free local port. The temporary extension, test documents, and browser reports stay under the printed `.cache/autark-published-*` directory. The runner uses the usual built Lab extension and keeps the copied core extension separate from the development installation.

The four tests exercise XYZ renderer switching, OpenLayers fallback when WebGPU is unavailable, constant GeoJSON rendering in France, and disabling an unsupported vector tile layer on the published SDK. The capability test checks that JupyterGIS marks Feature Store, Deck.gl GeoJSON, heatmaps, point clustering, OpenEO, and raster GeoPackage unsupported when it loads rc.3.
