import sharp from 'sharp';
import { expect, it } from 'vitest';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
import { MAX_ICON_BYTES, normalizeRaster } from '../src/media/raster.js';

it.each([
  ['png', 'png'],
  ['jpeg', 'jpg'],
  ['webp', 'webp'],
] as const)('normalizes static %s and strips its metadata', async (format, ext) => {
  const input = await sharp(fixturePng).withMetadata({ density: 72 }).toFormat(format).toBuffer();
  expect((await sharp(input).metadata()).exif).toBeDefined();
  const result = await normalizeRaster(input);
  expect(result.ext).toBe(ext);
  const metadata = await sharp(result.bytes).metadata();
  expect(metadata).toMatchObject({ format, width: 16, height: 12 });
  expect(metadata.exif).toBeUndefined();
});

it('rejects SVG, a marked animated PNG, and corrupted PNG data', async () => {
  await expect(
    normalizeRaster(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA' });
  const animationChunk = Buffer.from('000000086163544c000000010000000000000000', 'hex');
  await expect(
    normalizeRaster(
      Buffer.concat([fixturePng.subarray(0, 33), animationChunk, fixturePng.subarray(33)]),
    ),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_MEDIA' });
  await expect(normalizeRaster(fixturePng.subarray(0, 32))).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  });
});

it('rejects oversized icons or pixel counts and normalizes safe favicons to PNG', async () => {
  const input = await sharp(fixturePng).webp().toBuffer();
  expect(await normalizeRaster(input, true)).toMatchObject({ ext: 'png' });
  const wide = await sharp({ create: { width: 257, height: 8, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  await expect(normalizeRaster(wide, true)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(normalizeRaster(Buffer.alloc(MAX_ICON_BYTES + 1), true)).rejects.toMatchObject({
    code: 'PAYLOAD_TOO_LARGE',
  });
  const manyPixels = await sharp({
    create: { width: 4001, height: 4000, channels: 3, background: 'red' },
  })
    .png()
    .toBuffer();
  await expect(normalizeRaster(manyPixels)).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
});
