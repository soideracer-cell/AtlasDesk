import { setTimeout as delay } from 'node:timers/promises';
import type { LinkCheck } from '@atlasdesk/shared';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip } from 'node:zlib';
import { articleText } from './article.js';
import { MAX_LINK_TITLE_LENGTH, MAX_PAGE_BYTES } from '@atlasdesk/shared';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { MAX_ICON_BYTES, type Raster, type RasterSlots } from './raster.js';
import { normalizeSiteIcon } from './site-icon.js';
import {
  pinPublicTarget,
  previewHostname,
  resolveAddresses,
  type ResolveAddresses,
} from './public-target.js';
import {
  requestPinned,
  resolveProxiedAddresses,
  type PreviewTransport,
} from './preview-network.js';

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const htmlType = new Set(['text/html']);
const iconTypes = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
  'application/octet-stream',
]);

export type PreviewScan =
  | { outcome: 'disabled' | 'unavailable' }
  | {
      outcome: 'available';
      title?: string;
      originalTitle?: string;
      description?: string;
      icon?: Raster;
    };

export interface PreviewOptions {
  enabled?: boolean;
  resolve?: ResolveAddresses;
  transport?: PreviewTransport;
  deadlineMs?: number;
  proxyFor?: (url: URL, signal: AbortSignal) => Promise<URL | undefined>;
}

interface PreviewBudget {
  redirects: number;
  addresses: Map<string, readonly string[]>;
}

function element(nodes: DefaultTreeAdapterTypes.ChildNode[], tag: string) {
  return nodes.find(
    (node): node is DefaultTreeAdapterTypes.Element => 'tagName' in node && node.tagName === tag,
  );
}

function hasCompleteHead(parts: Uint8Array[], length: number) {
  const document = parse(new TextDecoder().decode(Buffer.concat(parts, length)), {
    sourceCodeLocationInfo: true,
  });
  const children = element(document.childNodes, 'html')?.childNodes ?? [];
  return Boolean(
    element(children, 'head')?.sourceCodeLocation?.endTag ||
    element(children, 'body')?.sourceCodeLocation?.startTag,
  );
}

function plainMetadata(value: string | undefined, limit: number) {
  // A code unit truncation must not leave an unpaired surrogate in JSON.
  return (
    value
      ?.replace(/\s+/gu, ' ')
      .trim()
      .slice(0, limit)
      .replace(/[\uD800-\uDFFF]$/u, '')
      .trimEnd() || undefined
  );
}

function readMetadata(bytes: Buffer) {
  const document = parse(new TextDecoder().decode(bytes));
  const head = element(element(document.childNodes, 'html')?.childNodes ?? [], 'head');
  const nodes = head?.childNodes ?? [];
  const titleText = element(nodes, 'title')
    ?.childNodes.map((node) => ('value' in node ? node.value : ''))
    .join('');
  const metadata = new Map<string, string>();
  const icons: string[] = [];
  for (const child of nodes) {
    if (!('tagName' in child)) continue;
    if (child.tagName === 'meta') {
      const key = child.attrs
        .find(({ name }) => name === 'property' || name === 'name')
        ?.value.toLowerCase();
      const content = child.attrs.find(({ name }) => name === 'content')?.value;
      if (key && content && !metadata.has(key)) metadata.set(key, content);
    } else if (child.tagName === 'link' && icons.length < 8) {
      const rel = child.attrs
        .find(({ name }) => name === 'rel')
        ?.value.toLowerCase()
        .split(/\s+/u);
      const href = child.attrs.find(({ name }) => name === 'href')?.value;
      if (href && rel?.some((value) => ['icon', 'apple-touch-icon', 'mask-icon'].includes(value)))
        icons.push(href);
    }
  }
  const originalTitle = plainMetadata(titleText, MAX_LINK_TITLE_LENGTH);
  const title = plainMetadata(metadata.get('og:title'), MAX_LINK_TITLE_LENGTH) ?? originalTitle;
  const description =
    plainMetadata(metadata.get('og:description'), 240) ??
    plainMetadata(metadata.get('description'), 240);
  const logo = metadata.get('og:logo');
  if (logo) icons.push(logo);
  return {
    title,
    originalTitle: originalTitle === title ? undefined : originalTitle,
    description,
    icons,
  };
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

async function* previewBody(
  body: AsyncIterable<Uint8Array>,
  encoding: string | undefined,
  signal: AbortSignal,
) {
  if (!encoding || encoding === 'identity') {
    yield* body;
    return;
  }
  const decoder =
    encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : null;
  if (!decoder) throw new Error('Unsupported preview response compression');
  async function* boundedInput() {
    let bytes = 0;
    for await (const chunk of body) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > 512 * 1024) throw new Error('Compressed preview exceeds byte limit');
      yield chunk;
    }
  }
  const input = Readable.from(boundedInput(), { signal });
  input.on('error', (error: Error) => decoder.destroy(error));
  input.pipe(decoder);
  try {
    yield* decoder as AsyncIterable<Buffer>;
  } finally {
    input.destroy();
    decoder.destroy();
  }
}

export class LinkPreview {
  private active = 0;

  constructor(
    private readonly options: PreviewOptions,
    private readonly slots: RasterSlots,
  ) {}

  async scan(raw: string, requested = false, shutdown?: AbortSignal): Promise<PreviewScan> {
    if (!requested && !this.options.enabled) return { outcome: 'disabled' };
    if (this.active >= 2) return { outcome: 'unavailable' };
    this.active++;
    const windowsProxy = Boolean(this.options.proxyFor);
    const timeout = AbortSignal.timeout(this.options.deadlineMs ?? (windowsProxy ? 16_000 : 8_000));
    const signal = shutdown ? AbortSignal.any([shutdown, timeout]) : timeout;
    const pageSignal =
      this.options.deadlineMs === undefined
        ? AbortSignal.any([signal, AbortSignal.timeout(windowsProxy ? 9_000 : 5_000)])
        : signal;
    const budget: PreviewBudget = { redirects: 2, addresses: new Map() };
    try {
      const source = new URL(raw);
      const page = await this.download(source, pageSignal, budget, 'html').catch(
        (error: unknown) => {
          // A slow homepage can still have a fast icon at its original public origin.
          if (pageSignal.aborted && !signal.aborted) return;
          throw error;
        },
      );
      const {
        title,
        originalTitle,
        description,
        icons: declared,
      } = page
        ? readMetadata(page.bytes)
        : { title: undefined, originalTitle: undefined, description: undefined, icons: [] };
      const metadata = {
        ...(title && { title }),
        ...(originalTitle && { originalTitle }),
        ...(description && { description }),
      };
      const pageUrl = page?.url ?? source;
      const fallbackIcon = new URL('/favicon.ico', pageUrl);
      const icons = new Map<string, URL>();
      for (const href of declared) {
        const address = URL.parse(href, pageUrl.href);
        if (!address || !['http:', 'https:'].includes(address.protocol)) continue;
        address.hash = '';
        icons.set(address.href, address);
        if (icons.size >= 4) break;
      }
      icons.set(fallbackIcon.href, fallbackIcon);
      for (const url of icons.values()) {
        try {
          const result = await this.download(url, signal, budget, 'icon', url.origin);
          const icon = await completeBeforeDeadline(
            this.slots.run(() => normalizeSiteIcon(result.bytes)),
            signal,
          );
          signal.throwIfAborted();
          if (icon) return { outcome: 'available', ...metadata, icon };
        } catch {
          if (signal.aborted) break;
        }
      }
      return title || description
        ? { outcome: 'available', ...metadata }
        : { outcome: 'unavailable' };
    } catch {
      return { outcome: 'unavailable' };
    } finally {
      this.active--;
    }
  }

  async captureArticle(raw: string, cancel: AbortSignal) {
    if (this.active >= 2) throw new Error('Preview busy');
    this.active++;
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(this.options.deadlineMs ?? 16000)]);
    try {
      const page = await completeBeforeDeadline(
        this.download(new URL(raw), signal, { redirects: 2, addresses: new Map() }, 'article'),
        signal,
      );
      return { url: page.url.href, text: articleText(page.bytes) };
    } finally {
      this.active--;
    }
  }

  private async destination(url: URL, signal: AbortSignal, budget: PreviewBudget) {
    previewHostname(url);
    const proxy = await this.options.proxyFor?.(url, signal);
    const resolve =
      this.options.resolve ??
      (proxy
        ? async (hostname: string) => {
            const key = `${proxy.origin}|${hostname}`;
            const cached = budget.addresses.get(key);
            if (cached) return cached;
            const addresses = await resolveProxiedAddresses(proxy, hostname, signal);
            budget.addresses.set(key, addresses);
            return addresses;
          }
        : resolveAddresses);
    const target = await pinPublicTarget(url, signal, resolve);
    return { target, proxy };
  }

  private checking = false;
  private nextCheck = 0;

  async check(raw: string, cancel: AbortSignal): Promise<LinkCheck> {
    if (this.checking) return { outcome: 'busy' };
    this.checking = true;
    const timeout = AbortSignal.timeout(this.options.deadlineMs ?? 12000);
    const signal = AbortSignal.any([timeout, cancel]);
    try {
      return await completeBeforeDeadline(this.checkHeaders(new URL(raw), signal), signal);
    } catch {
      cancel.throwIfAborted();
      return { outcome: timeout.aborted ? 'timeout' : 'unknown' };
    } finally {
      this.checking = false;
    }
  }

  private async checkHeaders(url: URL, signal: AbortSignal): Promise<LinkCheck> {
    const budget: PreviewBudget = { redirects: 2, addresses: new Map() };
    for (;;) {
      const wait = this.nextCheck - performance.now();
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal });
      const { target, proxy } = await this.destination(url, signal, budget);
      signal.throwIfAborted();
      const transport = this.options.transport ?? requestPinned;
      this.nextCheck = performance.now() + 1000;
      const response = await transport(target, '*/*', signal, proxy);
      try {
        signal.throwIfAborted();
        const { status, headers } = response;
        if (redirectStatuses.has(status) && headers.location && budget.redirects-- > 0) {
          url = new URL(headers.location, url);
          continue;
        }
        if (status === 404 || status === 410) return { outcome: 'broken', status };
        if (status === 401) return { outcome: 'login', status };
        if (status === 403) return { outcome: 'restricted', status };
        return { outcome: status >= 200 && status < 300 ? 'ok' : 'unknown', status };
      } finally {
        response.close();
      }
    }
  }

  private async download(
    url: URL,
    signal: AbortSignal,
    budget: PreviewBudget,
    type: 'html' | 'icon' | 'article',
    sameOrigin?: string,
  ) {
    const transport = this.options.transport ?? requestPinned;
    const maxBytes = type === 'icon' ? MAX_ICON_BYTES : MAX_PAGE_BYTES;
    const types = type === 'icon' ? iconTypes : htmlType;
    for (;;) {
      signal.throwIfAborted();
      if (sameOrigin && url.origin !== sameOrigin) throw new Error('Icon origin changed');
      const { target, proxy } = await this.destination(url, signal, budget);
      const response = await transport(
        target,
        type !== 'icon'
          ? 'text/html'
          : 'image/png,image/x-icon,image/svg+xml,image/webp,image/jpeg',
        signal,
        proxy,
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
          (type === 'article' && response.status !== 200) ||
          response.status < 200 ||
          response.status >= 300 ||
          !types.has(mime) ||
          (length !== undefined &&
            (!/^\d+$/.test(length) || (type !== 'html' && Number(length) > maxBytes)))
        ) {
          throw new Error('Preview response rejected');
        }
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        let markupTail = '';
        for await (const chunk of previewBody(response.body, encoding, signal)) {
          signal.throwIfAborted();
          if (type !== 'html' && bytes + chunk.length > maxBytes)
            throw new Error('Preview body exceeded byte limit');
          const accepted = chunk.subarray(0, maxBytes - bytes);
          if (accepted.length > 0) chunks.push(accepted);
          bytes += accepted.length;
          if (type === 'html') {
            if (bytes === maxBytes) break;
            const markup = markupTail + Buffer.from(accepted).toString('latin1');
            // Confirm the boundary with the parser so a string inside a script does not end the head.
            if (/<\/head[\s>]|<body[\s/>]/i.test(markup) && hasCompleteHead(chunks, bytes)) break;
            markupTail = markup.slice(-8);
          }
        }
        signal.throwIfAborted();
        if (
          type === 'article' &&
          length !== undefined &&
          (!encoding || encoding === 'identity') &&
          Number(length) !== bytes
        )
          throw new Error('Incomplete article');
        return { bytes: Buffer.concat(chunks, bytes), url };
      } finally {
        response.close();
      }
    }
  }
}
