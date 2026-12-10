import { chmod, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  EXTERNAL_EDITS_PATH,
  MAX_ATTACHMENT_BYTES,
  TRASH_PATH,
  TrashResponse,
} from '@atlasdesk/shared';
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

async function openApp(
  preview: PreviewOptions = {},
  init = true,
  revealFile?: (path: string) => Promise<void>,
  openAttachment?: Parameters<typeof buildApp>[0]['openAttachment'],
) {
  const store = await BoardStore.open(folder.root, { init });
  app = await buildApp({
    allowedHosts: [host],
    store,
    uiToken: 'media-test-token',
    preview,
    revealFile,
    openAttachment,
  });
  return app;
}

function multipartPayload(
  bytes: Buffer,
  order = ['meta', 'file'],
  metadata: typeof meta & { name?: string } = meta,
) {
  const boundary = 'atlasdesk-test-multipart';
  const field = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="meta"\r\n\r\n${JSON.stringify(metadata)}\r\n`,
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

it('authenticates attachment uploads, enforces the 25 MiB limit and leaves no files on rejection', async () => {
  const target = await openApp();
  const url = `${nodes}/file`;
  const name = '设计审阅.pdf';
  const payload = multipartPayload(Buffer.from('test'), ['meta', 'file'], { ...meta, name });
  expect(
    (
      await target.inject({
        method: 'POST',
        url,
        ...payload,
        headers: { host, 'content-type': payload.headers['content-type'] },
      })
    ).statusCode,
  ).toBe(401);
  expect(
    (
      await target.inject({
        method: 'POST',
        url,
        ...multipartPayload(Buffer.from('test'), ['meta', 'file'], {
          ...meta,
          name: '../outside.pdf',
        }),
      })
    ).statusCode,
  ).toBe(422);
  expect(
    (
      await target.inject({
        method: 'POST',
        url,
        ...multipartPayload(Buffer.from('test'), ['meta', 'file'], {
          ...meta,
          name,
          expectedRevision: 3,
        }),
      })
    ).statusCode,
  ).toBe(409);
  const tooLarge = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 7);
  expect(
    (
      await target.inject({
        method: 'POST',
        url,
        ...multipartPayload(tooLarge, ['meta', 'file'], { ...meta, name }),
      })
    ).statusCode,
  ).toBe(413);
  expect(await assetFiles()).toEqual([]);
  expect((await target.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    revision: 0,
    nodes: [],
  });

  const limit = tooLarge.subarray(0, MAX_ATTACHMENT_BYTES);
  const stored = await target.inject({
    method: 'POST',
    url,
    ...multipartPayload(limit, ['meta', 'file'], { ...meta, name }),
  });
  expect(stored.statusCode, stored.body).toBe(201);
  expect(stored.json()).toMatchObject({
    revision: 1,
    node: { name, kind: 'file', bytes: MAX_ATTACHMENT_BYTES, asset: { ext: 'bin' } },
  });
  const [storedFile] = await assetFiles();
  expect((await readFile(join(folder.root, 'assets', storedFile!))).equals(limit)).toBe(true);
});

it('reveals and exports an existing attachment by its original filename after a persisted rename', async () => {
  const revealed = vi.fn<(path: string) => Promise<void>>().mockResolvedValue(undefined);
  const target = await openApp({}, true, revealed);
  const name = '交付文档.DOCX';
  const bytes = Buffer.from([0, 241, 10, 13, 90, 255]);
  const created = await target.inject({
    method: 'POST',
    url: `${nodes}/file`,
    ...multipartPayload(bytes, ['meta', 'file'], { ...meta, name }),
  });
  expect(created.statusCode, created.body).toBe(201);
  const fileName = `${created.json().node.asset.id}.bin`;
  const rename = (displayName: string | null, expectedRevision: number) =>
    target.inject({
      method: 'PUT',
      url: `${nodes}/${id}/display-name`,
      headers,
      payload: { displayName, expectedRevision },
    });
  expect((await rename('一份新名称', 0)).statusCode).toBe(409);
  expect((await rename('   ', 1)).statusCode).toBe(422);
  expect((await rename('显示名 / 不含扩展名', 1)).json()).toEqual({ changed: true, revision: 2 });
  expect((await rename('显示名 / 不含扩展名', 2)).json()).toEqual({ changed: false, revision: 2 });
  await target.close();
  const reopened = await openApp({}, false, revealed);
  expect((await reopened.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    schemaVersion: 4,
    nodes: [{ name, displayName: '显示名 / 不含扩展名' }],
  });
  const exported = await reopened.inject({ method: 'POST', url: `${nodes}/${id}/export`, headers });
  expect(exported.statusCode).toBe(201);
  expect(exported.json()).toEqual({ name });
  expect(await readFile(join(folder.root, 'exports', name))).toEqual(bytes);
  const result = await reopened.inject({
    method: 'POST',
    url: `${nodes}/${id}/reveal-file`,
    headers,
  });
  expect(result.statusCode).toBe(204);
  const managed = join(folder.root, 'files', id, name);
  expect(revealed).toHaveBeenCalledWith(managed);
  expect(
    (await reopened.inject({ method: 'POST', url: `${nodes}/${id}/reveal-file`, headers }))
      .statusCode,
  ).toBe(204);
  expect(revealed.mock.calls).toEqual([[managed], [managed]]);
  expect(await readFile(managed)).toEqual(bytes);
  expect(await readdir(join(folder.root, 'exports'))).toEqual([name]);
  await expect(readFile(join(folder.root, 'assets', fileName))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

it('opens isolated editable and read-only copies without committing a board change', async () => {
  const launch = vi
    .fn<(path: string, format: string) => Promise<void>>()
    .mockResolvedValue(undefined);
  const target = await openApp({}, true, undefined, launch);
  const name = '会议纪要.DOCX';
  const bytes = Buffer.from('original attachment');
  const created = await target.inject({
    method: 'POST',
    url: `${nodes}/file`,
    ...multipartPayload(bytes, ['meta', 'file'], { ...meta, name }),
  });
  expect(created.statusCode).toBe(201);
  const assetId = created.json().node.asset.id;
  const boardPath = join(folder.root, 'board.json');
  const before = await readFile(boardPath);
  const url = `${nodes}/${id}/external-copy`;
  const startCopy = (mode: string, extra = {}) =>
    target.inject({
      method: 'POST',
      url,
      headers,
      payload: { mode, assetId, ...extra },
    });
  expect(
    (
      await target.inject({
        method: 'POST',
        url,
        headers: { host },
        payload: { mode: 'edit', assetId },
      })
    ).statusCode,
  ).toBe(401);
  expect((await startCopy('edit', { assetId: id })).statusCode).toBe(409);
  expect((await startCopy('edit', { executable: 'not accepted' })).statusCode).toBe(422);
  expect(launch).not.toHaveBeenCalled();

  const editable = await startCopy('edit');
  expect(editable.statusCode).toBe(201);
  const copy = editable.json().path as string;
  expect(editable.json().opened).toBe(true);
  expect(launch).toHaveBeenCalledWith(copy, 'docx');
  expect(copy).toContain(join('working-copies', `edit-${editable.json().sessionId}`));
  expect(copy.endsWith(name)).toBe(true);
  expect(await readFile(copy)).toEqual(bytes);
  await writeFile(copy, 'edited outside AtlasDesk');

  launch.mockRejectedValueOnce(new Error('No program associated'));
  const unavailable = await startCopy('edit');
  expect(unavailable.statusCode).toBe(201);
  expect(unavailable.json().opened).toBe(false);
  expect(unavailable.json().path).not.toBe(copy);
  expect(await readFile(unavailable.json().path)).toEqual(bytes);

  const readOnly = await startCopy('read');
  expect(readOnly.statusCode).toBe(201);
  const readPath = readOnly.json().path as string;
  expect(readPath).toContain(join('read-only-copies', 'copy-'));
  expect(await readFile(readPath)).toEqual(bytes);
  expect((await stat(readPath)).mode & 0o200).toBe(0);
  await chmod(readPath, 0o600);

  const exported = await target.inject({ method: 'POST', url: `${nodes}/${id}/export`, headers });
  expect(exported.json()).toEqual({ name });
  expect(await readFile(join(folder.root, 'exports', name))).toEqual(bytes);
  expect(await readFile(join(folder.root, 'assets', `${assetId}.bin`))).toEqual(bytes);
  expect(await readFile(copy, 'utf8')).toBe('edited outside AtlasDesk');
  expect(await readFile(boardPath)).toEqual(before);
});

it('commits a checked edit, retains old versions and safely recovers an occupied or conflicting copy after restart', async () => {
  const launch = vi.fn().mockResolvedValue(undefined);
  let target = await openApp({}, true, undefined, launch);
  const name = '原始预算.xlsx';
  const bytes = Buffer.from('original sheet');
  const created = await target.inject({
    method: 'POST',
    url: `${nodes}/file`,
    ...multipartPayload(bytes, ['meta', 'file'], { ...meta, name }),
  });
  expect(created.statusCode).toBe(201);
  const assetId = created.json().node.asset.id;
  async function startCopy(sourceAssetId = assetId) {
    const response = await target.inject({
      method: 'POST',
      url: `${nodes}/${id}/external-copy`,
      headers,
      payload: { mode: 'edit', assetId: sourceAssetId },
    });
    expect(response.statusCode).toBe(201);
    return response.json<{ sessionId: string; path: string }>();
  }
  async function check(sessionId: string) {
    const response = await target.inject({
      method: 'POST',
      url: `${EXTERNAL_EDITS_PATH}/${sessionId}/check`,
      headers,
    });
    expect(response.statusCode).toBe(200);
    return response.json();
  }
  const apply = (sessionId: string, digest: string, action: 'replace' | 'new-card' = 'replace') =>
    target.inject({
      method: 'POST',
      url: `${EXTERNAL_EDITS_PATH}/${sessionId}/apply`,
      headers,
      payload: { digest, action },
    });

  const first = await startCopy();
  const second = await startCopy();
  const manifest = join(folder.root, 'board.json');
  const before = await readFile(manifest);
  expect(await check(first.sessionId)).toEqual({ outcome: 'unchanged' });
  await writeFile(first.path, 'first draft');
  const initialCheck = await check(first.sessionId);
  expect(initialCheck).toMatchObject({ outcome: 'changed' });
  await writeFile(first.path, 'first revision');
  expect((await apply(first.sessionId, initialCheck.digest)).json()).toEqual({
    outcome: 'stale-check',
  });
  const confirmed = await check(first.sessionId);
  expect(await readFile(manifest)).toEqual(before);

  const lock = join(dirname(first.path), `.~lock.${name}#`);
  await writeFile(lock, 'editor currently owns this file');
  expect((await apply(first.sessionId, confirmed.digest)).json()).toEqual({ outcome: 'busy' });
  await target.close();
  target = await openApp({}, false, undefined, launch);
  const sessions = await target.inject({ url: `${EXTERNAL_EDITS_PATH}?id=${id}`, headers });
  expect(sessions.statusCode).toBe(200);
  expect(sessions.json()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: first.sessionId,
        nodeId: id,
        path: first.path,
        applied: false,
      }),
      expect.objectContaining({
        id: second.sessionId,
        nodeId: id,
        path: second.path,
        applied: false,
      }),
    ]),
  );
  expect(await check(first.sessionId)).toEqual({ outcome: 'busy' });
  await unlink(lock);
  expect(await check(first.sessionId)).toEqual(confirmed);
  await writeFile(second.path, 'alternate edit');
  const alternate = await check(second.sessionId);

  const saved = (await apply(first.sessionId, confirmed.digest)).json();
  expect(saved).toMatchObject({
    outcome: 'saved',
    revision: 2,
    node: {
      id,
      name,
      bytes: 14,
      previousVersions: [{ asset: { id: assetId }, replacedBySession: first.sessionId }],
    },
  });
  expect(saved.node.asset.id).not.toBe(assetId);
  expect(await check(first.sessionId)).toEqual({ outcome: 'applied' });
  const afterSave = await readFile(manifest);
  expect(JSON.parse(afterSave.toString()).schemaVersion).toBe(5);
  expect((await apply(second.sessionId, alternate.digest)).json()).toMatchObject({
    outcome: 'conflict',
  });
  expect(await readFile(manifest)).toEqual(afterSave);
  expect(await readFile(second.path, 'utf8')).toBe('alternate edit');

  await target.close();
  target = await openApp({}, false, undefined, launch);
  expect(await check(second.sessionId)).toMatchObject({ outcome: 'conflict' });
  expect((await apply(second.sessionId, alternate.digest, 'new-card')).json()).toMatchObject({
    outcome: 'saved',
    revision: 3,
    node: { id: second.sessionId, name },
  });
  expect((await apply(second.sessionId, alternate.digest, 'new-card')).json()).toEqual({
    outcome: 'applied',
  });
  const old = await target.inject({
    method: 'POST',
    url: `${nodes}/${id}/versions/${assetId}/export`,
    headers,
  });
  expect(old.statusCode).toBe(201);
  expect(await readFile(join(folder.root, 'exports', old.json().name))).toEqual(bytes);
  expect(await readFile(join(folder.root, 'assets', `${assetId}.bin`))).toEqual(bytes);
  expect(await readFile(join(folder.root, 'assets', `${saved.node.asset.id}.bin`), 'utf8')).toBe(
    'first revision',
  );

  const orphaned = await startCopy(saved.node.asset.id);
  await writeFile(orphaned.path, 'edit after deletion');
  const deletion = await target.inject({
    method: 'DELETE',
    url: `${nodes}/${id}`,
    headers,
    payload: { expectedRevision: 3 },
  });
  expect(deletion.json()).toEqual({ revision: 4, changed: true });
  await target.close();
  target = await openApp({}, false, undefined, launch);
  const recoverable = await check(orphaned.sessionId);
  expect(recoverable).toMatchObject({ outcome: 'deleted' });
  expect((await apply(orphaned.sessionId, recoverable.digest, 'new-card')).json()).toMatchObject({
    outcome: 'saved',
    revision: 5,
    node: { id: orphaned.sessionId, name },
  });
}, 15_000);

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

it('hides legacy image assets in the recycle bin and releases them only after a purge', async () => {
  const target = await openApp();
  const creation = await target.inject({
    method: 'POST',
    url: `${nodes}/image`,
    ...multipartPayload(fixturePng),
  });
  expect(creation.statusCode, creation.body).toBe(201);
  const saved = creation.json();
  expect(saved).toMatchObject({
    revision: 1,
    changed: true,
    node: { id, kind: 'image', x: 45, y: -80, width: 360, height: 240, asset: { ext: 'png' } },
  });
  const file = `${saved.node.asset.id}.png`;
  const original = `${saved.node.originalAsset.id}.bin`;
  const files = [file, original].sort();
  expect((await assetFiles()).sort()).toEqual(files);
  const fileBytes = await readFile(join(folder.root, 'assets', file));
  expect(await readFile(join(folder.root, 'assets', original))).toEqual(fixturePng);
  const originalUrl = assetPath(saved.node.originalAsset.id);
  expect(
    (await target.inject({ url: assetPath(saved.node.asset.id), headers: { host } })).statusCode,
  ).toBe(401);
  expect((await target.inject({ url: originalUrl, headers: { host } })).statusCode).toBe(401);
  const image = await target.inject({ url: assetPath(saved.node.asset.id), headers });
  expect(image.statusCode).toBe(200);
  expect(image.headers).toMatchObject({
    'content-type': 'image/png',
    'content-length': String(fileBytes.length),
    'x-content-type-options': 'nosniff',
  });
  expect(image.rawPayload).toEqual(fileBytes);
  const storedOriginal = await target.inject({ url: originalUrl, headers });
  expect(storedOriginal.headers).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
  });
  expect(storedOriginal.rawPayload).toEqual(fixturePng);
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
  expect((await reopened.inject({ url: originalUrl, headers })).statusCode).toBe(404);
  expect((await assetFiles()).sort()).toEqual(files);
  await reopened.close();
  const restarted = await openApp({}, false);
  const trash = async () =>
    TrashResponse.parse((await restarted.inject({ url: TRASH_PATH, headers })).json());
  const action = async (payload: object) =>
    restarted.inject({ method: 'POST', url: `${TRASH_PATH}/${id}`, headers, payload });
  const {
    revision,
    items: [entry],
  } = await trash();
  expect(
    (await action({ action: 'restore', deletionId: entry!.deletionId, expectedRevision: revision }))
      .statusCode,
  ).toBe(200);
  expect(
    (await restarted.inject({ url: assetPath(saved.node.asset.id), headers })).rawPayload,
  ).toEqual(fileBytes);
  expect((await restarted.inject({ url: originalUrl, headers })).rawPayload).toEqual(fixturePng);
  await restarted.inject({
    method: 'DELETE',
    url: `${nodes}/${id}`,
    headers,
    payload: { expectedRevision: revision + 1 },
  });
  const deleted = await trash();
  expect(deleted.items[0]?.deletionId).not.toBe(entry?.deletionId);
  expect(
    (
      await action({
        action: 'purge',
        confirm: true,
        deletionId: entry!.deletionId,
        expectedRevision: deleted.revision,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await action({
        action: 'purge',
        confirm: true,
        deletionId: deleted.items[0]!.deletionId,
        expectedRevision: deleted.revision,
      })
    ).statusCode,
  ).toBe(200);
  expect(await assetFiles()).toEqual([]);
});

it('uses the normalized asset when exporting a legacy image with no original reference', async () => {
  const target = await openApp();
  const board = (await target.inject({ url: '/api/v1/board', headers })).json();
  await target.close();
  await writeFile(join(folder.root, 'assets', `${id}.png`), fixturePng);
  await writeFile(
    join(folder.root, 'board.json'),
    JSON.stringify({
      ...board,
      nodes: [
        {
          kind: 'image',
          id,
          name: '旧照片.jpeg',
          asset: { id, ext: 'png' },
          x: 0,
          y: 0,
          width: 360,
          height: 240,
          zoneId: null,
        },
      ],
    }),
  );
  const reopened = await openApp({}, false);
  const renamed = await reopened.inject({
    method: 'PUT',
    url: `${nodes}/${id}/display-name`,
    headers,
    payload: { displayName: '项目旧照', expectedRevision: 0 },
  });
  expect(renamed.statusCode).toBe(200);
  const saved = await reopened.inject({ method: 'POST', url: `${nodes}/${id}/export`, headers });
  expect(saved.json()).toEqual({ name: '旧照片.png' });
  expect(await readFile(join(folder.root, 'exports', '旧照片.png'))).toEqual(fixturePng);
});

it('rejects malformed multipart, an oversized upload, unsupported bytes and invalid asset paths without writing', async () => {
  const target = await openApp();
  const upload = (image: ReturnType<typeof multipartPayload>) =>
    target.inject({ method: 'POST', url: `${nodes}/image`, ...image });
  expect((await upload(multipartPayload(fixturePng, ['file', 'meta']))).statusCode).toBe(400);
  const extra = await upload(multipartPayload(fixturePng, ['meta', 'file', 'meta']));
  expect(extra.statusCode).toBe(400);
  expect((await upload(multipartPayload(Buffer.alloc(10 * 1024 * 1024 + 1)))).statusCode).toBe(413);
  expect((await upload(multipartPayload(Buffer.from('<svg/>')))).statusCode).toBe(415);
  expect((await upload(multipartPayload(fixturePng.subarray(0, 25)))).statusCode).toBe(422);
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
    (await target.inject({ method: 'POST', url: `${nodes}/image`, ...multipartPayload(png) }))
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
    node: {
      title: 'Atlas & Cards',
      titles: { page: 'Atlas & Cards', original: 'Different title' },
      description: 'Local link preview',
      favicon: { ext: 'png' },
    },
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
