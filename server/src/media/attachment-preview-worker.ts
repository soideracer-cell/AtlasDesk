import { posix } from 'node:path';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parentPort } from 'node:worker_threads';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { fromBufferPromise, type Entry } from 'yauzl';

const previewSize = 384;
const maxCoverBytes = 5 * 1024 * 1024;
const maxXmlBytes = 512 * 1024;

async function pdfPage(source: Uint8Array | string) {
  const { getDocument, AnnotationMode, PDFDataRangeTransport } =
    await import('pdfjs-dist/legacy/build/pdf.mjs');
  const packageUrl = import.meta.resolve('pdfjs-dist/package.json');
  const resources = (name: string) =>
    fileURLToPath(new URL(`${name}/`, packageUrl)).replaceAll('\\', '/');
  const file = typeof source === 'string' ? await open(source, 'r') : undefined;
  const length = file ? (await file.stat()).size : 0;
  class LocalPdfRange extends PDFDataRangeTransport {
    private total = 0;
    override requestDataRange(begin: number, end: number) {
      this.total += end - begin;
      if (!file || end > length || begin < 0 || end <= begin || this.total > 64 * 1024 * 1024) {
        parentPort?.postMessage(null);
        return;
      }
      const chunk = new Uint8Array(end - begin);
      void file
        .read({ buffer: chunk, position: begin })
        .then(({ bytesRead }) => {
          if (bytesRead === chunk.length) this.onDataRange(begin, chunk);
          else parentPort?.postMessage(null);
        })
        .catch(() => parentPort?.postMessage(null));
    }
  }
  const task = getDocument({
    ...(typeof source === 'string'
      ? {
          range: new LocalPdfRange(length, new Uint8Array()),
          disableAutoFetch: true,
          disableStream: true,
        }
      : { data: source }),
    cMapUrl: resources('cmaps'),
    cMapPacked: true,
    standardFontDataUrl: resources('standard_fonts'),
    wasmUrl: resources('wasm'),
    iccUrl: resources('iccs'),
    useWorkerFetch: false,
    maxImageSize: 8_000_000,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    stopAtErrors: true,
  });
  try {
    const document = await task.promise;
    const page = await document.getPage(1);
    const base = page.getViewport({ scale: 1 });
    const longest = Math.max(base.width, base.height);
    if (!Number.isFinite(longest) || base.width <= 0 || base.height <= 0) return null;
    const viewport = page.getViewport({ scale: previewSize / longest });
    const factory = document.canvasFactory as {
      create(
        width: number,
        height: number,
      ): {
        context: Parameters<typeof page.render>[0]['canvasContext'];
        canvas: { toBuffer(format: 'image/png'): Buffer };
      };
    };
    const { canvas, context } = factory.create(
      Math.ceil(viewport.width),
      Math.ceil(viewport.height),
    );
    await page.render({
      canvas: null,
      canvasContext: context,
      viewport,
      annotationMode: AnnotationMode.DISABLE,
    }).promise;
    return canvas.toBuffer('image/png');
  } finally {
    try {
      await task.destroy();
    } finally {
      await file?.close();
    }
  }
}

async function rasterCover(bytes: Buffer) {
  if (bytes.length > maxCoverBytes) return null;
  const raster =
    bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
    ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6)) ||
    (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP');
  if (!raster) return null;
  const { default: sharp } = await import('sharp');
  return sharp(bytes, { limitInputPixels: 12_000_000, failOn: 'warning' })
    .rotate()
    .resize(previewSize, previewSize, { fit: 'inside', withoutEnlargement: true })
    .png()
    .timeout({ seconds: 2 })
    .toBuffer()
    .catch(() => null);
}

function readXml(bytes: Buffer, visit: (tag: SaxesTagNS) => void) {
  const encoding =
    bytes[0] === 255 && bytes[1] === 254
      ? 'utf-16le'
      : bytes[0] === 254 && bytes[1] === 255
        ? 'utf-16be'
        : 'utf-8';
  const parser = new SaxesParser({ xmlns: true });
  parser.on('opentag', visit);
  parser.write(new TextDecoder(encoding, { fatal: true }).decode(bytes)).close();
}

function zipPath(from: string, href?: string) {
  if (!href) return undefined;
  const path = decodeURIComponent(href.split(/[?#]/, 1)[0] ?? '').trim();
  if (
    !path ||
    path.startsWith('/') ||
    /^[A-Za-z][\w+.-]*:/.test(path) ||
    path.includes('\\') ||
    path.includes('\0')
  )
    return undefined;
  const resolved = posix.join(posix.dirname(from), path);
  return resolved === '..' || resolved.startsWith('../') ? undefined : resolved;
}

function packageCover(bytes: Buffer) {
  const manifest = new Map<string, string>();
  let coverImage: string | undefined;
  let legacyId: string | undefined;
  let guideCover: string | undefined;
  readXml(bytes, ({ local, attributes }) => {
    if (local === 'item' && attributes.id && attributes.href) {
      const href = attributes.href.value;
      manifest.set(attributes.id.value, href);
      if (attributes.properties?.value.split(/\s+/).includes('cover-image')) coverImage ??= href;
    }
    if (local === 'meta' && attributes.name?.value === 'cover')
      legacyId ??= attributes.content?.value;
    if (local === 'reference' && attributes.type?.value === 'cover')
      guideCover ??= attributes.href?.value;
  });
  return new Set([coverImage, legacyId ? manifest.get(legacyId) : undefined, guideCover]);
}

async function epubCover(bytes: Buffer) {
  const zip = await fromBufferPromise(bytes, { lazyEntries: true, strictFileNames: true });
  try {
    if (zip.entryCount > 10_000) return null;
    const entries = new Map<string, Entry>();
    for await (const entry of zip.eachEntry()) {
      if (entries.has(entry.fileName)) return null;
      entries.set(entry.fileName, entry);
    }
    async function entryBytes(path: string, limit: number) {
      const entry = entries.get(path);
      if (!entry || entry.uncompressedSize > limit) return undefined;
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        const data = Buffer.from(chunk as Uint8Array);
        size += data.length;
        if (size > limit) return undefined;
        chunks.push(data);
      }
      return Buffer.concat(chunks, size);
    }

    const container = await entryBytes('META-INF/container.xml', maxXmlBytes);
    if (!container) return null;
    let packagePath: string | undefined;
    readXml(container, ({ local, attributes }) => {
      if (local === 'rootfile') packagePath ??= zipPath('root', attributes['full-path']?.value);
    });
    if (!packagePath) return null;
    const packageBytes = await entryBytes(packagePath, maxXmlBytes);
    if (!packageBytes) return null;

    for (const href of packageCover(packageBytes)) {
      const path = zipPath(packagePath, href);
      if (!path) continue;
      const cover = await entryBytes(path, maxCoverBytes);
      if (!cover) continue;
      let preview = await rasterCover(cover);
      if (preview) return preview;
      // Some EPUB 2 covers are XHTML or SVG wrappers around a raster entry.
      if (cover.length > maxXmlBytes || !/\.(?:x?html|svg)$/i.test(path)) continue;
      let embedded: string | undefined;
      readXml(cover, ({ local, attributes }) => {
        if (local === 'img' || local === 'image')
          embedded ??= zipPath(
            path,
            (attributes.src ?? attributes.href ?? attributes['xlink:href'])?.value,
          );
      });
      const image = embedded && (await entryBytes(embedded, maxCoverBytes));
      preview = image ? await rasterCover(image) : null;
      if (preview) return preview;
    }
    return null;
  } finally {
    zip.close();
  }
}

async function mobiCover(bytes: Buffer) {
  if (bytes.length < 86 || bytes.toString('ascii', 60, 68) !== 'BOOKMOBI') return null;
  const count = bytes.readUInt16BE(76);
  const tableEnd = 78 + count * 8;
  if (count < 2 || tableEnd > bytes.length) return null;
  const offsets = [tableEnd];
  for (let index = 0; index < count; index++) {
    const offset = bytes.readUInt32BE(78 + index * 8);
    if (offset < offsets.at(-1)! || offset > bytes.length) return null;
    offsets.push(offset);
  }
  const record = (index: number) =>
    bytes.subarray(offsets[index + 1], offsets[index + 2] ?? bytes.length);
  const header = record(0);
  if (
    header.length < 132 ||
    header.toString('ascii', 16, 20) !== 'MOBI' ||
    header.readUInt16BE(12) !== 0 ||
    (header.readUInt32BE(0x80) & 0x40) === 0
  )
    return null;
  const firstImage = header.readUInt32BE(0x6c);
  const exth = 16 + header.readUInt32BE(20);
  if (
    firstImage === 0 ||
    firstImage >= count ||
    exth < 132 ||
    exth + 12 > header.length ||
    header.toString('ascii', exth, exth + 4) !== 'EXTH'
  )
    return null;
  const end = exth + header.readUInt32BE(exth + 4);
  const entries = header.readUInt32BE(exth + 8);
  if (end > header.length || exth + 12 > end) return null;
  const images = new Map<number, number>();
  let cursor = exth + 12;
  for (let index = 0; index < entries; index++) {
    if (cursor + 8 > end) return null;
    const type = header.readUInt32BE(cursor);
    const length = header.readUInt32BE(cursor + 4);
    if (length < 8 || cursor + length > end) return null;
    if ((type === 201 || type === 202) && length >= 12)
      images.set(type, header.readUInt32BE(cursor + 8));
    cursor += length;
  }
  for (const type of [201, 202]) {
    const offset = images.get(type);
    if (offset === undefined || firstImage + offset >= count) continue;
    const preview = await rasterCover(record(firstImage + offset));
    if (preview) return preview;
  }
  return null;
}

parentPort?.on(
  'message',
  async ({ kind, source }: { kind: 'pdf' | 'epub' | 'mobi'; source: string | Uint8Array }) => {
    try {
      const output =
        kind === 'pdf'
          ? await pdfPage(source)
          : kind === 'epub'
            ? await epubCover(Buffer.from(source))
            : await mobiCover(Buffer.from(source));
      parentPort?.postMessage(output);
    } catch {
      parentPort?.postMessage(null);
    }
  },
);
