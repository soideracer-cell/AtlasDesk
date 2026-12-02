import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { MAX_ICON_BYTES, normalizeRaster, type Raster, type RasterSlots } from './raster.js';
import { pinPublicTarget, resolveAddresses, type ResolveAddresses } from './public-target.js';
import { requestPinned, type PreviewTransport } from './preview-network.js';

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const htmlType = new Set(['text/html']);
const iconTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'application/octet-stream',
]);

export type PreviewScan =
  { outcome: 'disabled' | 'unavailable' } | { outcome: 'available'; title?: string; icon?: Raster };

export interface PreviewOptions {
  enabled?: boolean;
  resolve?: ResolveAddresses;
  transport?: PreviewTransport;
  deadlineMs?: number;
}

function element(nodes: DefaultTreeAdapterTypes.ChildNode[], tag: string) {
  return nodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === tag,
  );
}

function readMetadata(bytes: Buffer) {
  const document = parse(new TextDecoder().decode(bytes));
  const head = element(element(document.childNodes, 'html')?.childNodes ?? [], 'head');
  const titleText = element(head?.childNodes ?? [], 'title')
    ?.childNodes.map((node) => ('value' in node ? node.value : ''))
    .join('');
  const title = titleText?.replace(/\s+/gu, ' ').trim().slice(0, 160).trimEnd();
  // A code unit truncation must not leave an unpaired surrogate in JSON.
  const plainTitle = title?.replace(/[\uD800-\uDFFF]$/u, '');
  for (const child of head?.childNodes ?? []) {
    if (!('tagName' in child) || child.tagName !== 'link') continue;
    const rel = child.attrs
      .find((attr) => attr.name === 'rel')
      ?.value.toLowerCase()
      .split(/\s+/u);
    const href = child.attrs.find((attr) => attr.name === 'href')?.value;
    if (rel?.includes('icon') && href) return { title: plainTitle || undefined, href };
  }
  return { title: plainTitle || undefined };
}

async function completeBeforeDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        cancel = () => reject(signal.reason);
        if (signal.aborted) cancel();
        else signal.addEventListener('abort', cancel, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export class LinkPreview {
  private active = 0;

  constructor(
    private readonly options: PreviewOptions,
    private readonly slots: RasterSlots,
  ) {}

  async scan(raw: string): Promise<PreviewScan> {
    if (!this.options.enabled) return { outcome: 'disabled' };
    if (this.active >= 2) return { outcome: 'unavailable' };
    this.active++;
    const signal = AbortSignal.timeout(this.options.deadlineMs ?? 3_000);
    const budget = { redirects: 2 };
    try {
      const page = await this.download(new URL(raw), signal, budget, 'html');
      const { title, href } = readMetadata(page.bytes);
      const fallbackIcon = new URL('/favicon.ico', page.url);
      const declaredIcon = href ? URL.parse(href, page.url.href) : null;
      const icons =
        declaredIcon &&
        declaredIcon.origin === page.url.origin &&
        declaredIcon.href !== fallbackIcon.href
          ? [declaredIcon, fallbackIcon]
          : [fallbackIcon];
      for (const url of icons) {
        try {
          const result = await this.download(url, signal, budget, 'icon', page.url.origin);
          const icon = await completeBeforeDeadline(
            this.slots.run(() => normalizeRaster(result.bytes, true)),
            signal,
          );
          signal.throwIfAborted();
          if (icon) return { outcome: 'available', title, icon };
        } catch {
          if (signal.aborted) break;
        }
      }
      return title ? { outcome: 'available', title } : { outcome: 'unavailable' };
    } catch {
      return { outcome: 'unavailable' };
    } finally {
      this.active--;
    }
  }

  private async download(
    url: URL,
    signal: AbortSignal,
    budget: { redirects: number },
    type: 'html' | 'icon',
    sameOrigin?: string,
  ) {
    const transport = this.options.transport ?? requestPinned;
    const resolve = this.options.resolve ?? resolveAddresses;
    const maxBytes = type === 'html' ? 256 * 1024 : MAX_ICON_BYTES;
    const types = type === 'html' ? htmlType : iconTypes;
    for (;;) {
      signal.throwIfAborted();
      if (sameOrigin && url.origin !== sameOrigin) throw new Error('Icon origin changed');
      const target = await pinPublicTarget(url, signal, resolve);
      const response = await transport(
        target,
        type === 'html' ? 'text/html' : 'image/png,image/jpeg,image/webp',
        signal,
      );
      try {
        if (redirectStatuses.has(response.status)) {
          const location = response.headers.location;
          if (!location || budget.redirects <= 0)
            throw new Error('Preview redirect limit exceeded');
          budget.redirects--;
          url = new URL(location, url);
          continue;
        }
        const mime = response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() ?? '';
        const encoding = response.headers['content-encoding']?.trim().toLowerCase();
        const length = response.headers['content-length'];
        if (
          response.status < 200 ||
          response.status >= 300 ||
          !types.has(mime) ||
          (encoding && encoding !== 'identity') ||
          (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes))
        ) {
          throw new Error('Preview response rejected');
        }
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for await (const chunk of response.body) {
          signal.throwIfAborted();
          bytes += chunk.length;
          if (bytes > maxBytes) throw new Error('Preview body exceeded byte limit');
          if (chunk.length > 0) chunks.push(chunk);
        }
        signal.throwIfAborted();
        return { bytes: Buffer.concat(chunks, bytes), url };
      } finally {
        response.close();
      }
    }
  }
}
