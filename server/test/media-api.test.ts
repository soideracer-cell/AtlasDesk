import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { buildApp } from '../src/app.js';
import type { PreviewOptions } from '../src/media/link-preview.js';
import type { PreviewTransport } from '../src/media/preview-network.js';
import { BoardStore } from '../src/storage/board-store.js';
import { previewResponse } from './preview-response.js';

const host = '127.0.0.1:47321';
const headers = { host, authorization: 'Bearer media-test-token' };
const nodes = '/api/v1/nodes';
const id = '123e4567-e89b-42d3-a456-426614174066';
const meta = { id, x: 45, y: -80, expectedRevision: 0 };
const linkUrl = 'https://example.com/notes#anchor';
const testAddress = '93.184.216.34';
let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

beforeEach(async () => {
  folder = await temporaryBoard(false);
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  await folder.dispose();
});

async function openApp(preview: PreviewOptions = {}, init = true) {
  const store = await BoardStore.open(folder.root, { init });
  app = await buildApp({
    allowedHosts: [host],
    store,
    uiToken: 'media-test-token',
    preview,
  });
  return app;
}

function imagePayload(bytes: Buffer, order = ['meta', 'file']) {
  const boundary = 'atlasdesk-test-multipart';
  const field = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify(meta)}\r\n`,
  );
  const file = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ignored.txt"\r\nContent-Type: text/plain\r\n\r\n`,
  );
  return {
    headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      ...order.flatMap((part) => (part === 'meta' ? [field] : [file, bytes, Buffer.from('\r\n')])),
      Buffer.from(`--${boundary}--\r\n`),
    ]),
  };
}

const assetPath = (assetId: string) => `/api/v1/assets/${assetId}`;
const refresh = (target: NonNullable<typeof app>, expectedRevision: number, requested?: true) =>
  target.inject({
    method: 'POST',
    url: `${nodes}/${id}/refresh-preview`,
    headers,
    payload: { expectedRevision, requested },
  });
const createLink = (target: NonNullable<typeof app>, url = linkUrl) =>
  target.inject({ method: 'POST', url: `${nodes}/link`, headers, payload: { ...meta, url } });
const assetFiles = () => readdir(join(folder.root, 'assets'));

it('queues existing letter-only website cards and saves their icons without recreating cards', async () => {
  const target = await openApp({
    resolve: async () => [testAddress],
    transport: async ({ url }) =>
      url.pathname === '/icon.png'
        ? previewResponse(200, { 'content-type': 'image/png' }, fixturePng)
        : previewResponse(
            200,
            { 'content-type': 'text/html' },
            Buffer.from('<title>Preview</title><link rel="icon" href="/icon.png">'),
          ),
  });
  expect((await createLink(target)).json().node.favicon).toBeNull();
  const retryIcons = () =>
    target.inject({ method: 'POST', url: '/api/v1/board/retry-icons', headers });
  expect((await retryIcons()).json()).toEqual({ queued: 1, missing: 1 });
  const readIcon = async () =>
    (await target.inject({ url: '/api/v1/board', headers })).json().nodes[0];
  await expect.poll(readIcon).toMatchObject({ id, favicon: { ext: 'png' } });
  expect((await retryIcons()).json()).toEqual({ queued: 0, missing: 0 });
});

it('sniffs and stores images locally, serves only current assets, and reopens the stored image', async () => {
  const target = await openApp();
  const creation = await target.inject({
    method: 'POST',
    url: `${nodes}/image`,
    ...imagePayload(fixturePng),
  });
  expect(creation.statusCode, creation.body).toBe(201);
  const saved = creation.json();
  expect(saved).toMatchObject({
    revision: 1,
    changed: true,
    node: { id, kind: 'image', x: 45, y: -80, width: 360, height: 240, asset: { ext: 'png' } },
  });
  const file = `${saved.node.asset.id}.png`;
  expect(await assetFiles()).toEqual([file]);
  const fileBytes = await readFile(join(folder.root, 'assets', file));
  expect(
    (await target.inject({ url: assetPath(saved.node.asset.id), headers: { host } })).statusCode,
  ).toBe(401);
  const image = await target.inject({ url: assetPath(saved.node.asset.id), headers });
  expect(image.statusCode).toBe(200);
  expect(image.headers).toMatchObject({
    'content-type': 'image/png',
    'content-length': String(fileBytes.length),
    'x-content-type-options': 'nosniff',
  });
  expect(image.rawPayload).toEqual(fileBytes);
  await target.close();
  const reopened = await openApp({}, false);
  expect(
    (await reopened.inject({ url: assetPath(saved.node.asset.id), headers })).rawPayload,
  ).toEqual(fileBytes);
  await reopened.inject({
    method: 'DELETE',
    url: `${nodes}/${id}`,
    headers,
    payload: { expectedRevision: 1 },
  });
  expect((await reopened.inject({ url: assetPath(saved.node.asset.id), headers })).statusCode).toBe(
    404,
  );
  expect(await assetFiles()).toEqual([file]);
});

it('rejects malformed multipart, an oversized upload, unsupported bytes and invalid asset paths without writing', async () => {
  const target = await openApp();
  const upload = (image: ReturnType<typeof imagePayload>) =>
    target.inject({ method: 'POST', url: `${nodes}/image`, ...image });
  expect((await upload(imagePayload(fixturePng, ['file', 'meta']))).statusCode).toBe(400);
  const extra = await upload(imagePayload(fixturePng, ['meta', 'file', 'meta']));
  expect(extra.statusCode).toBe(400);
  expect((await upload(imagePayload(Buffer.alloc(10 * 1024 * 1024 + 1)))).statusCode).toBe(413);
  expect((await upload(imagePayload(Buffer.from('<svg/>')))).statusCode).toBe(415);
  expect((await upload(imagePayload(fixturePng.subarray(0, 25)))).statusCode).toBe(422);
  expect((await target.inject({ url: assetPath('..%5Coutside'), headers })).statusCode).toBe(422);
  expect(await assetFiles()).toEqual([]);
  expect((await target.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    revision: 0,
    nodes: [],
  });
});

it('accepts a valid raster larger than the default JSON body limit', async () => {
  const target = await openApp();
  const png = await sharp({ create: { width: 900, height: 500, channels: 3, background: 'blue' } })
    .png({ compressionLevel: 0 })
    .toBuffer();
  expect(png.length).toBeGreaterThan(1024 * 1024);
  expect(
    (await target.inject({ method: 'POST', url: `${nodes}/image`, ...imagePayload(png) }))
      .statusCode,
  ).toBe(201);
});

it('creates a clickable URL card with no DNS or network work when previews are disabled', async () => {
  const resolve = vi.fn(async () => [testAddress]);
  const transport = vi.fn<PreviewTransport>();
  const target = await openApp({ resolve, transport });
  expect((await createLink(target, 'file:///notes/hidden')).statusCode).toBe(422);
  const created = await createLink(target);
  expect(created.statusCode).toBe(201);
  expect(created.json()).toMatchObject({
    revision: 1,
    node: { id, url: linkUrl, title: null, favicon: null },
  });
  expect((await refresh(target, 1)).json()).toMatchObject({
    revision: 1,
    outcome: 'disabled',
    changed: false,
  });
  expect(resolve).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('stores a same-origin title and favicon, reuses an identical icon, and keeps both when DNS is unavailable', async () => {
  let offline = false;
  const transport: PreviewTransport = async ({ url, address }) => {
    expect(address).toBe(testAddress);
    if (url.pathname === '/mark.png')
      return previewResponse(200, { 'content-type': 'image/png' }, fixturePng);
    return previewResponse(
      200,
      { 'content-type': 'text/html' },
      Buffer.from(
        '<title>Different title</title><meta property="og:title" content="Atlas &amp; Cards"><meta name="description" content="Local   link preview"><link rel="icon" href="/mark.png">',
      ),
    );
  };
  const target = await openApp({
    transport,
    resolve: async () => {
      if (offline) throw new Error('Temporary DNS failure');
      return [testAddress];
    },
  });
  expect((await createLink(target)).statusCode).toBe(201);
  const enriched = (await refresh(target, 1, true)).json();
  expect(enriched).toMatchObject({
    revision: 2,
    outcome: 'updated',
    changed: true,
    node: { title: 'Atlas & Cards', description: 'Local link preview', favicon: { ext: 'png' } },
  });
  expect(await assetFiles()).toEqual([`${enriched.node.favicon.id}.png`]);
  expect(
    (await target.inject({ url: assetPath(enriched.node.favicon.id), headers })).statusCode,
  ).toBe(200);
  expect((await refresh(target, 2, true)).json()).toMatchObject({
    revision: 2,
    outcome: 'unchanged',
    changed: false,
    node: enriched.node,
  });
  offline = true;
  expect((await refresh(target, 2, true)).json()).toMatchObject({
    revision: 2,
    outcome: 'unavailable',
    changed: false,
    node: enriched.node,
  });
  await target.close();
  const reopened = await openApp({}, false);
  expect((await reopened.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    revision: 2,
    nodes: [enriched.node],
  });
  expect(
    (await reopened.inject({ url: assetPath(enriched.node.favicon.id), headers })).statusCode,
  ).toBe(200);
});

it('rechecks the revision after network work and leaves a competing move intact', async () => {
  let markEntered = () => {};
  let resume = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const release = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const transport: PreviewTransport = async ({ url }) => {
    if (url.pathname === '/notes') {
      markEntered();
      await release;
      return previewResponse(
        200,
        { 'content-type': 'text/html' },
        Buffer.from('<title>Stale title</title>'),
      );
    }
    return previewResponse(200, { 'content-type': 'image/png' }, fixturePng);
  };
  const target = await openApp({ enabled: true, transport, resolve: async () => [testAddress] });
  expect((await createLink(target)).statusCode).toBe(201);
  const waiting = refresh(target, 1);
  await entered;
  try {
    const move = await target.inject({
      method: 'POST',
      url: '/api/v1/board/layout',
      headers,
      payload: { expectedRevision: 1, zoneOps: [], moves: [{ nodeId: id, x: 125, y: 150 }] },
    });
    expect(move.statusCode).toBe(200);
  } finally {
    resume();
  }
  expect((await waiting).statusCode).toBe(409);
  expect(await assetFiles()).toEqual([]);
  expect((await target.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    revision: 2,
    nodes: [{ x: 125, y: 150, title: null, favicon: null }],
  });
});
