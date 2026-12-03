import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5';
import sharp from 'sharp';
import { MAX_ICON_BYTES, normalizeRaster, type Raster } from './raster.js';

const shapes = new Set(
  'svg g path rect circle ellipse polygon polyline line defs linearGradient radialGradient stop clipPath mask symbol use'.split(
    ' ',
  ),
);
const attributes = new Set(
  'id d x y x1 y1 x2 y2 cx cy r rx ry fx fy fr points viewBox preserveAspectRatio transform gradientTransform gradientUnits offset stop-color stop-opacity fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity stroke-dasharray opacity clip-path clip-rule clipPathUnits mask maskUnits width height href'.split(
    ' ',
  ),
);
const paint = new Set(['fill', 'stroke', 'clip-path', 'mask', 'stop-color']);
const localReference = /^#[\w.:~-]+$/;
const paintValue = /^(?:url\(#[\w.:~-]+\)|[-\w#.,% ()]+)$/;
const escape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

function staticSvg(bytes: Buffer) {
  const input = bytes.toString('utf8').trimStart();
  if (!/^(?:<\?xml[^>]*>\s*)?(?:<!--[^]*?-->\s*)*<svg(?:\s|>)/i.test(input)) return undefined;
  const root = parseFragment(input).childNodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === 'svg',
  );
  if (!root) return undefined;
  let visited = 0;
  function element(node: DefaultTreeAdapterTypes.ChildNode, depth: number): string {
    if (!('tagName' in node) || !shapes.has(node.tagName) || (depth > 0 && node.tagName === 'svg'))
      return '';
    if (++visited > 600 || depth > 32) throw new Error('Site icon SVG exceeds complexity limit');
    const params = node.attrs.flatMap(({ name, value }) => {
      if (!attributes.has(name) || (depth === 0 && ['width', 'height', 'viewBox'].includes(name)))
        return [];
      if (name === 'href' && !localReference.test(value)) return [];
      if (
        paint.has(name) &&
        (!paintValue.test(value) || (/url/i.test(value) && !/^url\(#[\w.:~-]+\)$/.test(value)))
      )
        return [];
      return [` ${name}="${escape(value)}"`];
    });
    if (depth === 0) {
      const viewBox = node.attrs.find(({ name }) => name === 'viewBox')?.value;
      const dimension = (name: string) => {
        const value = Number.parseFloat(node.attrs.find((attr) => attr.name === name)?.value ?? '');
        return Number.isFinite(value) && value > 0 && value <= 4096 ? value : 128;
      };
      const box =
        viewBox && /^[-+\d.eE,\s]+$/.test(viewBox)
          ? viewBox
          : `0 0 ${dimension('width')} ${dimension('height')}`;
      params.push(` xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="${box}"`);
    }
    return `<${node.tagName}${params.join('')}>${node.childNodes.map((child) => element(child, depth + 1)).join('')}</${node.tagName}>`;
  }
  return Buffer.from(element(root, 0));
}

async function dibIcon(bytes: Buffer, width: number, height: number): Promise<Buffer> {
  if (
    bytes.length < 40 ||
    bytes.readUInt32LE(0) !== 40 ||
    bytes.readInt32LE(4) !== width ||
    bytes.readInt32LE(8) !== height * 2 ||
    bytes.readUInt16LE(12) !== 1 ||
    bytes.readUInt32LE(16) !== 0
  )
    throw new Error('Unsupported icon bitmap');
  const bits = bytes.readUInt16LE(14);
  if (bits !== 24 && bits !== 32) throw new Error('Unsupported icon bitmap color depth');
  const stride = Math.ceil((width * bits) / 32) * 4;
  const maskStart = 40 + stride * height;
  const maskStride = Math.ceil(width / 32) * 4;
  if (bytes.length < maskStart) throw new Error('Incomplete icon bitmap');
  const rgba = Buffer.alloc(width * height * 4);
  let hasAlpha = false;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const source = 40 + (height - y - 1) * stride + x * (bits / 8);
      const dest = (y * width + x) * 4;
      rgba[dest] = bytes[source + 2] ?? 0;
      rgba[dest + 1] = bytes[source + 1] ?? 0;
      rgba[dest + 2] = bytes[source] ?? 0;
      rgba[dest + 3] = bits === 32 ? (bytes[source + 3] ?? 0) : 0;
      hasAlpha ||= rgba[dest + 3] !== 0;
    }
  }
  if (!hasAlpha) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const mask = bytes[maskStart + (height - y - 1) * maskStride + Math.floor(x / 8)] ?? 0;
        rgba[(y * width + x) * 4 + 3] = mask & (128 >> (x % 8)) ? 0 : 255;
      }
    }
  }
  return sharp(rgba, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer();
}

export async function normalizeSiteIcon(bytes: Buffer): Promise<Raster> {
  if (bytes.length > MAX_ICON_BYTES) throw new Error('Site icon exceeds byte limit');
  if (bytes.length >= 6 && bytes.readUInt32LE(0) === 0x00010000) {
    const count = bytes.readUInt16LE(4);
    if (count > 24 || 6 + count * 16 > bytes.length) throw new Error('Invalid ICO directory');
    const entries = Array.from({ length: count }, (_, index) => {
      const at = 6 + 16 * index;
      return {
        width: bytes[at] || 256,
        height: bytes[at + 1] || 256,
        size: bytes.readUInt32LE(at + 8),
        offset: bytes.readUInt32LE(at + 12),
      };
    }).sort((a, b) => Math.abs(64 - a.width) - Math.abs(64 - b.width));
    for (const entry of entries) {
      if (entry.offset < 6 + count * 16 || entry.offset + entry.size > bytes.length) continue;
      const image = bytes.subarray(entry.offset, entry.offset + entry.size);
      try {
        if (image.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
          return await normalizeRaster(image, true);
        return { ext: 'png', bytes: await dibIcon(image, entry.width, entry.height) };
      } catch {
        /* Try the next supported frame. */
      }
    }
    throw new Error('No supported icon frame');
  }
  const svg = staticSvg(bytes);
  return svg
    ? {
        ext: 'png',
        bytes: await sharp(svg, { limitInputPixels: 128 * 128 })
          .png()
          .timeout({ seconds: 1 })
          .toBuffer(),
      }
    : normalizeRaster(bytes, true);
}
