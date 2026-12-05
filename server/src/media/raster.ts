import { MAX_IMAGE_BYTES, type AssetRef } from '@atlasdesk/shared';
import sharp from 'sharp';

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPG_MAGIC = Buffer.from([255, 216, 255]);
export const MAX_ICON_BYTES = 256 * 1024;

export interface Raster {
  ext: AssetRef['ext'];
  bytes: Buffer;
}

export const rasterMime: Record<AssetRef['ext'], string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

export class RasterError extends Error {
  constructor(
    readonly code: 'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_MEDIA' | 'VALIDATION_ERROR',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function rasterKind(bytes: Buffer): AssetRef['ext'] | undefined {
  if (bytes.subarray(0, 8).equals(PNG_MAGIC)) return 'png';
  if (bytes.subarray(0, 3).equals(JPG_MAGIC)) return 'jpg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return 'webp';
}

function animated(bytes: Buffer, ext: AssetRef['ext']): boolean {
  if (ext === 'png') {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const size = bytes.readUInt32BE(offset);
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      if (type === 'acTL') return true;
      if (type === 'IEND') break;
      offset += size + 12;
    }
  }
  if (ext === 'webp') {
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const type = bytes.toString('ascii', offset, offset + 4);
      const size = bytes.readUInt32LE(offset + 4);
      if (
        type === 'ANIM' ||
        type === 'ANMF' ||
        (type === 'VP8X' && ((bytes[offset + 8] ?? 0) & 2) !== 0)
      )
        return true;
      offset += size + 8 + (size % 2);
    }
  }
  return false;
}

export async function normalizeRaster(
  bytes: Buffer,
  icon = false,
  canvasSize?: number,
): Promise<Raster> {
  if (bytes.length > (icon ? MAX_ICON_BYTES : MAX_IMAGE_BYTES))
    throw new RasterError('PAYLOAD_TOO_LARGE', 'Image exceeds byte limit');
  const ext = rasterKind(bytes);
  if (!ext || animated(bytes, ext))
    throw new RasterError(
      'UNSUPPORTED_MEDIA',
      'Only static PNG, JPEG and WebP images are accepted',
    );

  const image = sharp(bytes, {
    failOn: 'warning',
    limitInputPixels: icon ? 256 * 256 : 16_000_000,
  });
  const format = ext === 'jpg' ? 'jpeg' : ext;
  let normalized: Buffer;
  try {
    const metadata = await image.metadata();
    if (
      metadata.format !== format ||
      !metadata.width ||
      !metadata.height ||
      (metadata.pages ?? 1) > 1 ||
      (icon && (metadata.width > 256 || metadata.height > 256))
    ) {
      throw new RasterError('VALIDATION_ERROR', 'Unsupported image dimensions or format');
    }
    image.rotate();
    if (canvasSize)
      image.resize({
        width: canvasSize,
        height: canvasSize,
        fit: 'inside',
        withoutEnlargement: true,
      });
    normalized = await image
      .toFormat(icon ? 'png' : format)
      .timeout({ seconds: 2 })
      .toBuffer();
  } catch (error) {
    if (error instanceof RasterError) throw error;
    throw new RasterError('VALIDATION_ERROR', 'Image could not be decoded safely', {
      cause: error,
    });
  }
  if (normalized.length > MAX_IMAGE_BYTES)
    throw new RasterError('PAYLOAD_TOO_LARGE', 'Normalized image exceeds byte limit');
  return { bytes: normalized, ext: icon ? 'png' : ext };
}

export async function makeImageThumbnail(bytes: Buffer) {
  const { data, info } = await sharp(bytes, { failOn: 'warning', limitInputPixels: 16_000_000 })
    .resize({ width: 768, height: 768, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#f2f2f2' })
    .jpeg({ quality: 82 })
    .timeout({ seconds: 2 })
    .toBuffer({ resolveWithObject: true });
  return { bytes: data, width: info.width, height: info.height };
}

export class RasterSlots {
  private active = 0;

  async run<T>(job: () => Promise<T>): Promise<T | undefined> {
    if (this.active >= 2) return undefined;
    this.active++;
    try {
      return await job();
    } finally {
      this.active--;
    }
  }
}
