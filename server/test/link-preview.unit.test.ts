import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
import { LinkPreview } from '../src/media/link-preview.js';
import type { PreviewTransport } from '../src/media/preview-network.js';
import { publicAddress } from '../src/media/public-target.js';
import { RasterSlots } from '../src/media/raster.js';
import { previewResponse } from './preview-response.js';

const publicFixtureIp = '93.184.216.34';
const html = (body: string) =>
  previewResponse(200, { 'content-type': 'text/html; charset=utf-8' }, Buffer.from(body));

it.each([
  '127.0.0.1',
  '10.10.10.10',
  '100.64.5.1',
  '169.254.10.1',
  '192.0.2.1',
  '239.0.0.1',
  '::1',
  '::ffff:127.0.0.1',
  'fc00::1',
  'fe80::1',
  '2001:db8::1',
  '2002::1',
  '3fff::1',
])('classifies the special-use address %s as ineligible', (address) => {
  expect(publicAddress(address)).toBeUndefined();
});

it('canonicalizes routable addresses consistently for DNS and peer comparison', () => {
  expect(publicAddress(`::ffff:${publicFixtureIp}`)).toBe(publicFixtureIp);
  expect(publicAddress('2606:4700::1111')).toBeDefined();
});

it('does not resolve or dial disabled previews, local names or private literals', async () => {
  const resolve = vi.fn(async () => [publicFixtureIp]);
  const transport = vi.fn<PreviewTransport>();
  await expect(
    new LinkPreview({ resolve, transport }, new RasterSlots()).scan('https://example.com/'),
  ).resolves.toEqual({ outcome: 'disabled' });
  const preview = new LinkPreview({ enabled: true, resolve, transport }, new RasterSlots());
  for (const url of [
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://gateway.local/',
    'http://home.arpa/',
    'https://example.com:8443/',
  ]) {
    await expect(preview.scan(url)).resolves.toEqual({ outcome: 'unavailable' });
    await expect(
      new LinkPreview({ resolve, transport }, new RasterSlots()).scan(url, true),
    ).resolves.toEqual({ outcome: 'unavailable' });
  }
  expect(resolve).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('rejects mixed DNS answers before dialing, and revalidates every redirect target', async () => {
  const transport = vi.fn<PreviewTransport>(async () =>
    previewResponse(302, { location: 'http://localhost/' }),
  );
  let answers = [publicFixtureIp, '192.168.10.4'];
  const preview = new LinkPreview(
    { enabled: true, resolve: async () => answers, transport },
    new RasterSlots(),
  );
  await expect(preview.scan('https://example.com')).resolves.toEqual({ outcome: 'unavailable' });
  expect(transport).not.toHaveBeenCalled();
  answers = [publicFixtureIp];
  await expect(preview.scan('https://example.com')).resolves.toEqual({ outcome: 'unavailable' });
  expect(transport).toHaveBeenCalledTimes(1);
  expect(transport.mock.calls[0]?.[0]).toMatchObject({
    address: publicFixtureIp,
    hostname: 'example.com',
  });
});

it('allows only two redirects for the whole preview and checks icon origin', async () => {
  const seen: string[] = [];
  const transport: PreviewTransport = async ({ url }) => {
    seen.push(url.href);
    if (url.pathname === '/') return previewResponse(302, { location: '/middle' });
    if (url.pathname === '/middle') return previewResponse(307, { location: '/final' });
    if (url.pathname === '/final')
      return html(
        '<title>Public &amp; local title</title><link rel="icon" href="https://assets.example.com/foreign.png">',
      );
    return previewResponse(302, { location: '/another-redirect' });
  };
  const preview = new LinkPreview(
    { enabled: true, resolve: async () => [publicFixtureIp], transport },
    new RasterSlots(),
  );
  await expect(preview.scan('https://example.com/')).resolves.toEqual({
    outcome: 'available',
    title: 'Public & local title',
  });
  expect(seen).toEqual([
    'https://example.com/',
    'https://example.com/middle',
    'https://example.com/final',
    'https://assets.example.com/foreign.png',
    'https://example.com/favicon.ico',
  ]);
});

it('discards an off-origin icon redirect and can still use the same-origin fallback', async () => {
  const seen: string[] = [];
  const transport: PreviewTransport = async ({ url }) => {
    seen.push(url.href);
    if (url.pathname === '/') return html('<title>Title</title><link rel="icon" href="/icon.png">');
    if (url.pathname === '/icon.png')
      return previewResponse(302, { location: 'https://other.example.com/icon.png' });
    return previewResponse(200, { 'content-type': 'image/png' }, fixturePng);
  };
  const preview = new LinkPreview(
    { enabled: true, resolve: async () => [publicFixtureIp], transport },
    new RasterSlots(),
  );
  await expect(preview.scan('https://example.com')).resolves.toMatchObject({
    outcome: 'available',
    icon: { ext: 'png' },
  });
  expect(seen).toEqual([
    'https://example.com/',
    'https://example.com/icon.png',
    'https://example.com/favicon.ico',
  ]);
});

it('rejects compressed responses and stops reading HTML with no metadata at the byte cap', async () => {
  const close = vi.fn();
  const resolve = async () => [publicFixtureIp];
  const compressed: PreviewTransport = async () =>
    previewResponse(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' });
  await expect(
    new LinkPreview({ enabled: true, resolve, transport: compressed }, new RasterSlots()).scan(
      'https://example.com',
    ),
  ).resolves.toEqual({ outcome: 'unavailable' });
  const oversized: PreviewTransport = async ({ url }) =>
    url.pathname === '/'
      ? {
          status: 200,
          headers: { 'content-type': 'text/html' },
          close,
          body: (async function* () {
            yield Buffer.alloc(160 * 1024);
            yield Buffer.alloc(110 * 1024);
          })(),
        }
      : previewResponse(404, {});
  await expect(
    new LinkPreview({ enabled: true, resolve, transport: oversized }, new RasterSlots()).scan(
      'https://example.com',
    ),
  ).resolves.toEqual({ outcome: 'unavailable' });
  expect(close).toHaveBeenCalledOnce();
});

it('keeps metadata at the start of large HTML and closes the response before the rest of the body', async () => {
  const close = vi.fn();
  const lateBody = vi.fn();
  const transport: PreviewTransport = async ({ url }) => {
    if (url.pathname !== '/') return previewResponse(404, {});
    return {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': '1234567' },
      close,
      body: (async function* () {
        yield Buffer.from('<title>Large page</title>');
        yield Buffer.alloc(256 * 1024, 32);
        lateBody();
      })(),
    };
  };
  const preview = new LinkPreview(
    { resolve: async () => [publicFixtureIp], transport },
    new RasterSlots(),
  );
  await expect(preview.scan('https://example.com', true)).resolves.toEqual({
    outcome: 'available',
    title: 'Large page',
  });
  expect(lateBody).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('starts fetching the declared icon before a slow page body and ignores head markers inside a script', async () => {
  const readBody = vi.fn();
  const close = vi.fn();
  const transport: PreviewTransport = async ({ url }) => {
    if (url.pathname === '/site.png')
      return previewResponse(200, { 'content-type': 'image/png' }, fixturePng);
    return {
      status: 200,
      headers: { 'content-type': 'text/html' },
      close,
      body: (async function* () {
        yield Buffer.from('<html><head><script>const marker="</head>"</script>');
        yield Buffer.from('<title>Slow site</title><link rel="icon" href="/site.png"></hea');
        yield Buffer.from('d><body>');
        readBody();
        await delay(300);
        yield Buffer.from('</body></html>');
      })(),
    };
  };
  const preview = new LinkPreview(
    { resolve: async () => [publicFixtureIp], transport, deadlineMs: 200 },
    new RasterSlots(),
  );
  await expect(preview.scan('https://example.com/', true)).resolves.toMatchObject({
    outcome: 'available',
    title: 'Slow site',
    icon: { ext: 'png' },
  });
  expect(readBody).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it('enforces the same deadline during DNS and while receiving the body', async () => {
  const transport = vi.fn<PreviewTransport>();
  const slowDns = new LinkPreview(
    {
      enabled: true,
      deadlineMs: 25,
      resolve: async (_host, signal) => delay(250, [publicFixtureIp], { signal }),
      transport,
    },
    new RasterSlots(),
  );
  await expect(slowDns.scan('https://example.com')).resolves.toEqual({ outcome: 'unavailable' });
  expect(transport).not.toHaveBeenCalled();
  const close = vi.fn();
  const slowBody: PreviewTransport = async (_target, _accept, signal) => ({
    status: 200,
    headers: { 'content-type': 'text/html' },
    close,
    body: (async function* () {
      yield Buffer.from('<title>');
      await delay(250, undefined, { signal });
      yield Buffer.from('Late</title>');
    })(),
  });
  await expect(
    new LinkPreview(
      {
        enabled: true,
        deadlineMs: 25,
        resolve: async () => [publicFixtureIp],
        transport: slowBody,
      },
      new RasterSlots(),
    ).scan('https://example.com'),
  ).resolves.toEqual({ outcome: 'unavailable' });
  expect(close).toHaveBeenCalledOnce();
});
