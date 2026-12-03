import { link, mkdir, open, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardSnapshot, MAX_ATTACHMENT_BYTES, type BatchArrangeRequest } from '@atlasdesk/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { demoNodeId, demoNote, temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
import { buildApp } from '../src/app.js';
import { LinkPreview } from '../src/media/link-preview.js';
import { schedulePreviews } from '../src/media/preview-queue.js';
import { RasterSlots } from '../src/media/raster.js';
import { createBoardMcp } from '../src/mcp/tools.js';
import { BoardStore } from '../src/storage/board-store.js';
import { allowFileImports, type ImportDirectory } from '../src/storage/import-directory.js';
import { callMcp } from './mcp-client.js';
import { previewResponse } from './preview-response.js';

const host = '127.0.0.1:47321';
const ui = { host, authorization: 'Bearer integration-ui-token' };
const legacy = { host, authorization: 'Bearer integration-agent-token' };
const boardUrl = '/api/v1/board';
const arrangeUrl = '/api/v1/board/layout';
const noteUrl = `/api/v1/nodes/${demoNodeId}/markdown`;
const otherNode = '123e4567-e89b-42d3-a456-426614174003';
const zone = {
  id: '123e4567-e89b-42d3-a456-426614174090',
  title: '当前任务',
  x: 100,
  y: 120,
  width: 600,
  height: 400,
};
const anotherZone = {
  ...zone,
  id: '123e4567-e89b-42d3-a456-426614174091',
  title: '候选任务',
  x: 750,
};
const originalMarkdown =
  '# 任务\n\n[打开资料](https://example.test/private-target)\n\n```\n内部代码只给 UI\n```\n';
const batch: BatchArrangeRequest = {
  expectedRevision: 0,
  zoneOps: [
    { op: 'upsert', zone },
    { op: 'upsert', zone: anotherZone },
  ],
  moves: [
    { nodeId: demoNodeId, x: 144, y: 160, zoneId: zone.id },
    { nodeId: otherNode, x: 770, y: 150, zoneId: anotherZone.id },
  ],
};

let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let imports: Awaited<ReturnType<typeof temporaryBoard>>;
let store: BoardStore;
let app: ReturnType<typeof buildApp>;
let client: Client;
const sessions: (() => Promise<void>)[] = [];
const revealFile = vi.fn<(path: string) => Promise<void>>(async () => {});

async function testClient(importDirectory?: ImportDirectory) {
  const mcp = createBoardMcp(store, importDirectory);
  const local = new Client({ name: 'mcp-integration-tests', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  sessions.push(
    () => mcp.close(),
    () => local.close(),
  );
  await local.connect(clientTransport);
  return local;
}

beforeEach(async () => {
  folder = await temporaryBoard();
  imports = await temporaryBoard(false);
  await writeFile(join(folder.root, 'notes', demoNote), originalMarkdown);
  store = await BoardStore.open(folder.root);
  revealFile.mockClear();
  app = buildApp({ allowedHosts: [host], store, uiToken: 'integration-ui-token', revealFile });
  client = await testClient(await allowFileImports(imports.root, folder.root));
});

afterEach(async () => {
  for (const close of sessions.splice(0).reverse()) await close();
  await app?.close();
  await folder?.dispose();
  await imports?.dispose();
});

const save = (markdown: string) =>
  app.inject({
    method: 'PUT',
    url: noteUrl,
    headers: ui,
    payload: { expectedRevision: 0, markdown },
  });
const snapshot = async () => BoardSnapshot.parse((await callMcp(client, 'snapshot')).data);
const arrange = (request: BatchArrangeRequest) => callMcp(client, 'batch_arrange', request);

it('exposes the MCP tools, limits snapshot data and removes Agent HTTP access', async () => {
  const tools = (await client.listTools()).tools;
  expect(tools.map(({ name }) => name).sort()).toEqual([
    'batch_arrange',
    'import_items',
    'list_import_files',
    'read_image',
    'read_markdown',
    'snapshot',
  ]);
  const response = await client.callTool({ name: 'snapshot' });
  const data = BoardSnapshot.parse(response.structuredContent);
  expect(data.board.revision).toBe(0);
  expect(data.markdownSummaries.map(({ nodeId }) => nodeId)).toEqual(
    data.board.nodes.map(({ id }) => id),
  );
  expect(data.markdownSummaries[0]).toEqual({ nodeId: demoNodeId, text: '任务 打开资料' });
  expect(JSON.stringify(response)).not.toMatch(/private-target|内部代码/);
  expect(JSON.stringify(response)).not.toContain(folder.root);

  const formerSnapshot = await app.inject({ url: '/api/v1/snapshot', headers: ui });
  expect(formerSnapshot.statusCode).toBe(404);
  expect(
    (
      await app.inject({
        method: 'POST',
        url: '/api/v1/batch-arrange',
        headers: ui,
        payload: batch,
      })
    ).statusCode,
  ).toBe(404);
  expect((await app.inject({ url: noteUrl, headers: ui })).json().markdown).toBe(originalMarkdown);
  for (const [method, url] of [
    ['GET', boardUrl],
    ['GET', noteUrl],
    ['PUT', noteUrl],
    ['POST', '/api/v1/nodes/markdown'],
    ['POST', '/api/v1/nodes/image'],
    ['POST', '/api/v1/nodes/link'],
    ['POST', arrangeUrl],
    ['POST', `/api/v1/nodes/${demoNodeId}/refresh-preview`],
    ['DELETE', `/api/v1/nodes/${demoNodeId}`],
    ['GET', `/api/v1/assets/${zone.id}`],
  ] as const) {
    const denied = await app.inject({ method, url, headers: { ...legacy, 'if-none-match': '*' } });
    expect(denied.statusCode, `${method} ${url}`).toBe(401);
    expect(denied.headers['www-authenticate']).toBe('Bearer');
  }
});

it('commits all zone and node changes once, handles a no-op and checks final zone references', async () => {
  const before = await snapshot();
  expect((await arrange(batch)).data).toEqual({ revision: 1, changed: true });
  const current = await snapshot();
  expect(current.board).toMatchObject({
    revision: 1,
    zones: [zone, anotherZone],
    nodes: [
      { id: demoNodeId, x: 144, y: 160, zoneId: zone.id },
      { id: otherNode, x: 770, y: 150, zoneId: anotherZone.id },
    ],
  });
  expect(current.markdownSummaries).toEqual(before.markdownSummaries);
  const cached = await app.inject({ url: boardUrl, headers: ui });
  const backup = join(folder.root, 'board.json.bak');
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(before.board);
  expect((await arrange({ ...batch, expectedRevision: 1 })).data).toEqual({
    revision: 1,
    changed: false,
  });

  const dropZone = { op: 'delete', zoneId: zone.id } as const;
  expect(
    (await arrange({ expectedRevision: 1, zoneOps: [dropZone], moves: [] })).error,
  ).toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(
    (await app.inject({ url: boardUrl, headers: { ...ui, 'if-none-match': cached.headers.etag } }))
      .statusCode,
  ).toBe(304);
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(
    current.board,
  );
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(before.board);

  const updated = await arrange({
    expectedRevision: 1,
    zoneOps: [dropZone, { op: 'upsert', zone: { ...anotherZone, title: '后续收件区' } }],
    moves: [{ nodeId: demoNodeId, x: 144, y: 160, zoneId: null }],
  });
  expect(updated.data).toEqual({ revision: 2, changed: true });
  expect((await snapshot()).board).toMatchObject({
    zones: [{ id: anotherZone.id, title: '后续收件区' }],
    nodes: [{ zoneId: null }, { zoneId: anotherZone.id }],
  });
});

it('serializes a competing UI edit and MCP arrangement and publishes only the winner', async () => {
  const [remote, local] = await Promise.all([arrange(batch), save('# 浏览器更新')]);
  const state = await snapshot();
  if (remote.data) {
    expect(local.statusCode).toBe(409);
    expect(local.json()).toMatchObject({
      error: { code: 'REVISION_CONFLICT', currentRevision: 1 },
    });
    expect(state.board.zones).toEqual([zone, anotherZone]);
    expect(state.markdownSummaries[0]?.text).toBe('任务 打开资料');
  } else {
    expect(remote.error).toMatchObject({ code: 'REVISION_CONFLICT', currentRevision: 1 });
    expect(local.statusCode).toBe(200);
    expect(state.board.zones).toEqual([]);
    expect(state.markdownSummaries[0]?.text).toBe('浏览器更新');
  }
  expect(state.board.revision).toBe(1);
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(state.board);
});

it('keeps the captured Markdown revision during an overlapping edit and rejects unreadable content', async () => {
  const [before, result] = await Promise.all([store.snapshot(), save('# 新版内容')]);
  expect(result.statusCode).toBe(200);
  expect(before.board.revision).toBe(0);
  expect(before.markdownSummaries[0]?.text).toBe('任务 打开资料');
  const after = await snapshot();
  expect(after.board.revision).toBe(1);
  expect(after.markdownSummaries[0]?.text).toBe('新版内容');
  const saved = after.board.nodes[0];
  if (saved?.kind !== 'markdown') throw new Error('Expected Markdown node');
  await writeFile(join(folder.root, 'notes', `${saved.contentId}.md`), Buffer.from([0xff]));
  expect((await callMcp(client, 'snapshot')).error).toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
});

it('copies a nested file and webpage atomically, serves an authenticated attachment and rejects a stale import', async () => {
  await mkdir(join(imports.root, '资料'));
  const bytes = Buffer.from('<title>attachment only</title>');
  await writeFile(join(imports.root, '资料', '归档.html'), bytes);
  const request = {
    expectedRevision: 0,
    items: [
      { kind: 'link', url: 'https://example.com', title: '参考网页' },
      { kind: 'file', path: '资料/归档.html' },
    ],
  };
  const result = await callMcp(client, 'import_items', request);
  expect(result.data).toMatchObject({
    revision: 1,
    changed: true,
    nodes: [
      { kind: 'link', url: 'https://example.com/', title: '参考网页', favicon: null },
      { kind: 'file', name: '归档.html', bytes: bytes.length, asset: { ext: 'bin' } },
    ],
  });
  const state = await snapshot();
  const file = state.board.nodes.find((node) => node.kind === 'file');
  if (!file) throw new Error('Expected file node');
  expect(JSON.stringify(state)).not.toContain('资料/');
  expect(JSON.stringify(state)).not.toContain('attachment only');
  expect(await readFile(join(folder.root, 'assets', `${file.asset.id}.bin`))).toEqual(bytes);
  const url = `/api/v1/assets/${file.asset.id}`;
  expect((await app.inject({ url, headers: legacy })).statusCode).toBe(401);
  const downloaded = await app.inject({ url, headers: ui });
  expect(downloaded.statusCode).toBe(200);
  expect(downloaded.headers).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition': 'attachment',
    'x-content-type-options': 'nosniff',
  });
  expect(downloaded.rawPayload).toEqual(bytes);
  const revealUrl = `/api/v1/nodes/${file.id}/reveal-file`;
  expect((await app.inject({ method: 'POST', url: revealUrl, headers: legacy })).statusCode).toBe(
    401,
  );
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `/api/v1/nodes/${demoNodeId}/reveal-file`,
        headers: ui,
      })
    ).statusCode,
  ).toBe(404);
  const revealed = await app.inject({ method: 'POST', url: revealUrl, headers: ui });
  expect(revealed.statusCode).toBe(204);
  expect(revealed.body).toBe('');
  expect(revealFile).toHaveBeenCalledExactlyOnceWith(
    join(folder.root, 'assets', `${file.asset.id}.bin`),
  );
  expect((await callMcp(client, 'import_items', request)).error).toMatchObject({
    code: 'REVISION_CONFLICT',
    currentRevision: 1,
  });
  expect(await snapshot()).toEqual(state);
});

it('rejects missing, unsafe, linked or oversized files and publishes none of the batch', async () => {
  const outside = join(folder.root, 'board.json');
  const source = join(imports.root, 'valid.txt');
  await writeFile(source, 'valid input before a failing item');
  await symlink(folder.root, join(imports.root, 'external'), 'junction');
  await writeFile(join(imports.root, 'original.txt'), 'hard linked');
  await link(join(imports.root, 'original.txt'), join(imports.root, 'linked.txt'));
  const large = await open(join(imports.root, 'large.bin'), 'w');
  await large.truncate(MAX_ATTACHMENT_BYTES + 1);
  await large.close();
  const dataBefore = await readFile(outside);
  const assetsBefore = await readdir(join(folder.root, 'assets'));
  const expected = [
    ['missing.txt', 'NOT_FOUND'],
    ['../board.json', 'VALIDATION_ERROR'],
    [outside, 'VALIDATION_ERROR'],
    ['external/board.json', 'VALIDATION_ERROR'],
    ['valid.txt:stream', 'VALIDATION_ERROR'],
    ['linked.txt', 'VALIDATION_ERROR'],
    ['large.bin', 'PAYLOAD_TOO_LARGE'],
  ];
  for (const [path, code] of expected) {
    const result = await callMcp(client, 'import_items', {
      expectedRevision: 0,
      items: [
        { kind: 'file', path: 'valid.txt' },
        { kind: 'link', url: 'https://example.org/' },
        { kind: 'file', path },
      ],
    });
    expect(result.error, path).toMatchObject({ code, message: expect.stringContaining('Item 3:') });
    expect(result.error?.message).not.toContain(folder.root);
  }
  expect((await snapshot()).board.revision).toBe(0);
  expect(await readFile(outside)).toEqual(dataBefore);
  expect(await readdir(join(folder.root, 'assets'))).toEqual(assetsBefore);
});

it('imports editable Markdown and raster images with filenames, and exposes typed content for grouping', async () => {
  const markdown = '\uFEFF# 展示审阅\r\n\r\n请检查展板颜色。\r\n';
  await writeFile(join(imports.root, '展板笔记.md'), markdown);
  await writeFile(join(imports.root, '展板图片.png'), fixturePng);
  await writeFile(join(imports.root, '背景资料.txt'), 'other data');
  const saved = await callMcp(client, 'import_items', {
    expectedRevision: 0,
    items: ['展板笔记.md', '展板图片.png', '背景资料.txt'].map((path) => ({ kind: 'file', path })),
  });
  expect(saved.error).toBeUndefined();
  expect(saved.data).toMatchObject({
    revision: 1,
    nodes: [
      { kind: 'markdown', name: '展板笔记.md' },
      { kind: 'image', name: '展板图片.png', asset: { ext: 'png' } },
      { kind: 'file', name: '背景资料.txt' },
    ],
  });
  const current = await snapshot();
  const [note, image, attachment] = current.board.nodes.slice(-3);
  if (note?.kind !== 'markdown' || image?.kind !== 'image' || attachment?.kind !== 'file')
    throw new Error('Imported content types were not populated');
  expect(current.markdownSummaries).toContainEqual({
    nodeId: note.id,
    text: '展示审阅 请检查展板颜色。',
  });
  expect(await readFile(join(folder.root, 'notes', `${note.contentId}.md`), 'utf8')).toBe(markdown);
  expect(await readFile(join(imports.root, '展板图片.png'))).toEqual(fixturePng);
  expect((await callMcp(client, 'read_markdown', { nodeId: note.id })).data).toEqual({
    nodeId: note.id,
    name: note.name,
    contentId: note.contentId,
    markdown,
  });
  expect((await callMcp(client, 'read_markdown', { nodeId: image.id })).error).toMatchObject({
    code: 'NOT_FOUND',
  });

  const preview = await client.callTool({ name: 'read_image', arguments: { nodeId: image.id } });
  expect(preview.structuredContent).toEqual({
    nodeId: image.id,
    name: image.name,
    width: 16,
    height: 12,
  });
  if (!('content' in preview) || !Array.isArray(preview.content))
    throw new Error('Missing image response');
  const raster = preview.content.find((item) => item.type === 'image');
  expect(raster?.mimeType).toBe('image/jpeg');
  expect(Buffer.from(raster?.data ?? '', 'base64').subarray(0, 3)).toEqual(
    Buffer.from([255, 216, 255]),
  );
  expect(String(raster?.data)).not.toContain(folder.root);
  expect((await callMcp(client, 'read_image', { nodeId: attachment.id })).error).toMatchObject({
    code: 'NOT_FOUND',
  });
});

it('rejects invalid UTF-8 and corrupt images without committing earlier notes in the batch', async () => {
  await writeFile(join(imports.root, 'valid.md'), 'valid');
  await writeFile(join(imports.root, 'invalid.md'), Buffer.from([255]));
  await writeFile(join(imports.root, 'invalid.png'), 'invalid');
  const before = await snapshot();
  const savedNotes = await readdir(join(folder.root, 'notes'));
  const savedAssets = await readdir(join(folder.root, 'assets'));
  for (const [path, code] of [
    ['invalid.md', 'VALIDATION_ERROR'],
    ['invalid.png', 'UNSUPPORTED_MEDIA'],
  ]) {
    const result = await callMcp(client, 'import_items', {
      expectedRevision: before.board.revision,
      items: [
        { kind: 'file', path: 'valid.md' },
        { kind: 'file', path },
      ],
    });
    expect(result.error).toMatchObject({ code, message: expect.stringContaining('Item 2:') });
  }
  expect(await snapshot()).toEqual(before);
  expect(await readdir(join(folder.root, 'notes'))).toEqual(savedNotes);
  expect(await readdir(join(folder.root, 'assets'))).toEqual(savedAssets);
});

it('requires an authorized directory for local files but imports URLs with no directory configured', async () => {
  const linksOnly = await testClient();
  const item = { kind: 'link', url: 'https://example.org/' };
  expect((await callMcp(linksOnly, 'list_import_files')).error).toMatchObject({
    code: 'FILE_IMPORT_DISABLED',
  });
  expect(
    (
      await callMcp(linksOnly, 'import_items', {
        expectedRevision: 0,
        items: [item, { kind: 'file', path: 'any.txt' }],
      })
    ).error,
  ).toMatchObject({ code: 'FILE_IMPORT_DISABLED' });
  expect((await snapshot()).board.revision).toBe(0);
  expect(
    (await callMcp(linksOnly, 'import_items', { expectedRevision: 0, items: [item] })).data,
  ).toMatchObject({ revision: 1 });
});

it('paginates authorized file names and skips links that leave the import directory', async () => {
  await mkdir(join(imports.root, 'a'));
  await writeFile(join(imports.root, 'a', 'nested.txt'), 'abc');
  await writeFile(join(imports.root, 'b.txt'), 'abcde');
  await symlink(folder.root, join(imports.root, 'elsewhere'), 'junction');
  expect((await callMcp(client, 'list_import_files', { limit: 1 })).data).toEqual({
    entries: [{ kind: 'directory', path: 'a' }],
    nextAfter: 'a',
  });
  expect((await callMcp(client, 'list_import_files', { limit: 1, after: 'a' })).data).toEqual({
    entries: [{ kind: 'file', path: 'b.txt', bytes: 5 }],
    nextAfter: null,
  });
  expect((await callMcp(client, 'list_import_files', { directory: 'a' })).data).toEqual({
    entries: [{ kind: 'file', path: 'a/nested.txt', bytes: 3 }],
    nextAfter: null,
  });
  expect(
    (await callMcp(client, 'list_import_files', { directory: 'elsewhere' })).error,
  ).toMatchObject({ code: 'VALIDATION_ERROR' });
});

it('updates an agent batch link automatically with text and a declared SVG icon', async () => {
  const worker = schedulePreviews(
    store,
    new LinkPreview(
      {
        resolve: async () => ['93.184.216.34'],
        transport: async ({ url }) =>
          url.hostname === 'icons.example.org'
            ? previewResponse(
                200,
                { 'content-type': 'image/svg+xml' },
                Buffer.from(
                  '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="red"/></svg>',
                ),
              )
            : previewResponse(
                200,
                { 'content-type': 'text/html' },
                Buffer.from(
                  '<title>Public example</title><meta name="description" content="A public description"><link rel="icon" href="https://icons.example.org/example.svg">',
                ),
              ),
      },
      new RasterSlots(),
    ),
    true,
  );
  try {
    const imported = await callMcp(client, 'import_items', {
      expectedRevision: 0,
      items: [{ kind: 'link', url: 'https://example.org/' }],
    });
    expect(imported.data).toMatchObject({ revision: 1 });
    await expect
      .poll(async () => (await snapshot()).board.nodes.at(-1))
      .toMatchObject({
        kind: 'link',
        title: 'Public example',
        description: 'A public description',
        favicon: { ext: 'png' },
      });
  } finally {
    await worker.close();
  }
});
