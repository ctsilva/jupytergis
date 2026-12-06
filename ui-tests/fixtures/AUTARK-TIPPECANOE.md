# Autark Tippecanoe archive fixture

This archive contains two tiles generated from the three fictional features in `autark-tippecanoe-landmarks.geojson`. The polygon and trail cross the boundary between the tiles.

Run the following command from the JupyterGIS checkout with Tippecanoe 2.79.0. [Official release](https://github.com/felt/tippecanoe/releases/tag/2.79.0)

```sh
tippecanoe --output=ui-tests/fixtures/autark-tippecanoe-landmarks.pmtiles \
  --minimum-zoom=2 --maximum-zoom=2 --layer=landmarks \
  --no-tile-compression --no-simplification \
  ui-tests/fixtures/autark-tippecanoe-landmarks.geojson
```

The checked-in archive has SHA-256 `16aff6bf37dd877ba206e21bba8c362c64ddc3a205ec30f01878b047e5fb6227`.
