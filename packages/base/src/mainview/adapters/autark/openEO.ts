import type { IGrammarSymbologyState } from '@jupytergis/schema';

import {
  loadOpenEORasterTile,
  openEOTileUrl,
} from '@/src/features/layers/openeo/connection';

import { compileCogColorFunction } from '../maplibre/cogColorFunction';
import type { CustomRasterSource } from './rasterSource';

export function hasOpenEOCoordinates(url: string): boolean {
  return ['z', 'x', 'y'].every((axis) =>
    new RegExp(`%7b${axis}%7d|\\{${axis}\\}`, 'i').test(url),
  );
}

export function autarkOpenEOSource(
  url: string,
  name: string,
  state?: IGrammarSymbologyState,
): CustomRasterSource {
  if (!hasOpenEOCoordinates(url)) {
    throw new Error('The OpenEO service must return an XYZ tile URL.');
  }
  const color = state && compileCogColorFunction(state, { normalize: false });
  return {
    attribution: name?.trim() || 'OpenEO',
    async loadTile(z, x, y, signal) {
      const tile = await loadOpenEORasterTile(
        openEOTileUrl(url, z, x, y),
        signal,
      );
      const { width, height } = tile;
      const sourceImage = tile instanceof ImageBitmap ? tile : undefined;
      let image: ImageBitmap | undefined;
      try {
        const [values, bandCount, noData] =
          tile instanceof ImageBitmap
            ? ([imageBands(tile), 4, undefined] as const)
            : ([tile.values, tile.bandCount, tile.noData] as const);
        const bands = Array.from(
          { length: bandCount },
          () => new Float32Array(width * height),
        );
        const rgba =
          color || !sourceImage
            ? new Uint8ClampedArray(width * height * 4)
            : undefined;
        const pixel = new Float32Array(bandCount);
        const pixelColor = new Uint8ClampedArray(4);
        const metadata = { noData };
        for (let i = 0; i < width * height; i++) {
          for (let band = 0; band < bandCount; band++) {
            bands[band][i] = pixel[band] = values[i * bandCount + band];
          }
          if (!rgba) continue;
          pixelColor.fill(0);
          if (color) color(pixel, pixelColor, metadata);
          else naturalColor(pixel, pixelColor, noData);
          rgba.set(pixelColor, i * 4);
        }
        image = rgba
          ? await createImageBitmap(new ImageData(rgba, width, height))
          : sourceImage!;
        signal.throwIfAborted();
        return {
          image,
          raw: { width, height, bands, crs: 'EPSG:3857', noData },
        };
      } catch (error) {
        image?.close();
        throw error;
      } finally {
        if (sourceImage !== image) sourceImage?.close();
      }
    },
  };
}

function imageBands(image: ImageBitmap): Float32Array {
  const { width, height } = image;
  const context = new OffscreenCanvas(width, height).getContext('2d')!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, width, height);
  return Float32Array.from(data, (value) => value / 255);
}

function naturalColor(
  pixel: Float32Array,
  color: Uint8ClampedArray,
  noData?: number,
): void {
  if (pixel.some(Number.isNaN) || pixel.every((value) => value === noData))
    return;
  const rgb = pixel.length >= 3;
  color[0] = pixel[0] * 255;
  color[1] = pixel[rgb ? 1 : 0] * 255;
  color[2] = pixel[rgb ? 2 : 0] * 255;
  color[3] = pixel.length === 4 ? pixel[3] * 255 : 255;
}
