import { readFile, readdir, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { buildApp } from '../src/app.js';
import { BoardStore } from '../src/storage/board-store.js';
import type { ExplorerReveal } from '../src/windows/desktop.js';

const id = '123e4567-e89b-42d3-a456-426614174041';
const nodesUrl = '/api/v1/nodes';
const noteUrl = `${nodesUrl}/${id}/markdown`;
const host = '127.0.0.1:47321';
const headers = { host, authorization: 'Bearer markdown-test-token' };
const initial = {
  id,
  expectedRevision: 0,
  x: -18,
  y: 42,
  markdown: '\uFEFF# 首版 🗺️\r\n\r\n原文\r\n',
};

let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let app: Awaited<ReturnType<typeof buildApp>>;
const reveal = vi
  .fn<(path: string) => Promise<ExplorerReveal | void>>()
  .mockResolvedValue(undefined);

async function openApp(init = false) {
  const store = await BoardStore.open(folder.root, { init });
  return buildApp({
    allowedHosts: [host],
    uiToken: 'markdown-test-token',
    store,
    revealFile: reveal,
  });
}

beforeEach(async () => {
  reveal.mockClear();
  folder = await temporaryBoard(false);
  app = await openApp(true);
});

afterEach(async () => {
  await app?.close();
  await folder?.dispose();
});

const createNote = (payload = initial) =>
  app.inject({ method: 'POST', url: `${nodesUrl}/markdown`, headers, payload });
const readNote = () => app.inject({ url: noteUrl, headers });
const editNote = (markdown: string, expectedRevision = 1) =>
  app.inject({ method: 'PUT', url: noteUrl, headers, payload: { expectedRevision, markdown } });
const directory = () => join(folder.root, 'files', id);
const noteFiles = () =>
  readdir(directory()).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
const rawNote = (name: string) => readFile(join(directory(), name));

it('locates the same Markdown file on each click and protects the endpoint', async () => {
  const name = '会议纪要.md';
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `${nodesUrl}/markdown`,
        headers,
        payload: { ...initial, name: '../escape.md' },
      })
    ).statusCode,
  ).toBe(422);
  const created = await app.inject({
    method: 'POST',
    url: `${nodesUrl}/markdown`,
    headers,
    payload: { ...initial, name },
  });
  expect(created.statusCode).toBe(201);
  expect(created.json()).toMatchObject({ node: { name } });
  const url = `${nodesUrl}/${id}/reveal-file`;
  expect((await app.inject({ method: 'POST', url, headers: { host } })).statusCode).toBe(401);
  const revealed = await Promise.all(
    Array.from({ length: 2 }, () => app.inject({ method: 'POST', url, headers })),
  );
  expect(revealed.map((response) => response.statusCode)).toEqual([204, 204]);
  expect(reveal.mock.calls).toEqual([[join(directory(), name)], [join(directory(), name)]]);
  expect(await rawNote(name)).toEqual(Buffer.from(initial.markdown));
  expect(await noteFiles()).toEqual([name]);
  expect(
    (await app.inject({ method: 'POST', url: `${nodesUrl}/${id}/export`, headers })).statusCode,
  ).toBe(404);
});

it('reports Explorer outcomes and missing originals without passing an unsafe fallback', async () => {
  const created = await createNote();
  const { node } = created.json();
  const path = join(directory(), node.name);
  const open = () =>
    app.inject({ method: 'POST', url: nodesUrl + '/' + id + '/reveal-file', headers });
  reveal.mockResolvedValueOnce({ action: 'file', foreground: true });
  expect((await open()).statusCode).toBe(204);
  for (const result of [
    { action: 'file', foreground: false },
    { action: 'folder', foreground: true },
    { action: 'folder', foreground: false },
  ] as const) {
    reveal.mockResolvedValueOnce(result);
    const response = await open();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(result);
  }
  expect(reveal.mock.calls).toEqual(Array.from({ length: 4 }, () => [path]));
  await rename(path, path + '.outside-move');
  const missing = await open();
  expect(missing.statusCode).toBe(404);
  expect(missing.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(reveal).toHaveBeenCalledTimes(4);
  expect(await readFile(path + '.outside-move')).toEqual(Buffer.from(initial.markdown));
});

it('refuses to reveal a managed directory redirected outside the board', async () => {
  const outside = await temporaryBoard(false);
  try {
    expect((await createNote()).statusCode).toBe(201);
    await rename(directory(), join(folder.root, 'files', 'held'));
    await symlink(outside.root, directory(), 'junction');
    expect(
      (await app.inject({ method: 'POST', url: `${nodesUrl}/${id}/reveal-file`, headers }))
        .statusCode,
    ).toBeGreaterThanOrEqual(400);
    expect(reveal).not.toHaveBeenCalled();
    expect(await readdir(outside.root)).toEqual([]);
  } finally {
    await outside.dispose();
  }
});

it('creates and reads exact UTF-8, then saves to the same file and reopens it', async () => {
  const created = await createNote();
  expect(created.statusCode).toBe(201);
  const first = created.json();
  expect(first).toMatchObject({
    revision: 1,
    changed: true,
    node: {
      id,
      x: -18,
      y: 42,
      width: 320,
      height: 220,
      zoneId: null,
      kind: 'markdown',
    },
  });
  expect((await readNote()).json()).toEqual({
    contentId: first.node.contentId,
    markdown: initial.markdown,
  });
  expect(await rawNote(first.node.name)).toEqual(Buffer.from(initial.markdown));

  const unchanged = await editNote(initial.markdown);
  expect(unchanged.json()).toMatchObject({ revision: 1, changed: false, node: first.node });
  expect(await noteFiles()).toHaveLength(1);

  const markdown = '## 重启后读回 🎉\n\n- 保留格式\n';
  const saved = (await editNote(markdown)).json();
  expect(saved).toMatchObject({ revision: 2, changed: true, node: { id } });
  expect(saved.node.contentId).not.toBe(first.node.contentId);
  expect(saved.node.name).toBe(first.node.name);
  expect(await rawNote(saved.node.name)).toEqual(Buffer.from(markdown));
  expect(await noteFiles()).toEqual([saved.node.name]);
  const backup = JSON.parse(await readFile(join(folder.root, 'board.json.bak'), 'utf8'));
  expect(backup).toMatchObject({ revision: 1, nodes: [first.node] });

  await app.close();
  app = await openApp();
  expect((await readNote()).json()).toEqual({ contentId: saved.node.contentId, markdown });
});

it('deletes both the node and its managed file', async () => {
  const created = (await createNote()).json();
  const deleted = await app.inject({
    method: 'DELETE',
    url: `${nodesUrl}/${id}`,
    headers,
    payload: { expectedRevision: 1 },
  });
  expect(deleted.json()).toEqual({ revision: 2, changed: true });
  expect((await readNote()).statusCode).toBe(404);
  await expect(rawNote(created.node.name)).rejects.toMatchObject({ code: 'ENOENT' });
  const backup = JSON.parse(await readFile(join(folder.root, 'board.json.bak'), 'utf8'));
  expect(backup).toMatchObject({ revision: 1, nodes: [created.node] });
  expect((await app.inject({ url: '/api/v1/board', headers })).json()).toMatchObject({
    revision: 2,
    nodes: [],
  });
});

it('rejects unauthorized reads and writes, invalid IDs, duplicate IDs, and oversized UTF-8', async () => {
  for (const method of ['GET', 'PUT', 'DELETE'] as const) {
    const url = method === 'DELETE' ? `${nodesUrl}/${id}` : noteUrl;
    expect((await app.inject({ method, url, headers: { host } })).statusCode).toBe(401);
  }
  expect(
    (
      await app.inject({
        method: 'POST',
        url: `${nodesUrl}/markdown`,
        headers: { host },
        payload: initial,
      })
    ).statusCode,
  ).toBe(401);
  expect((await app.inject({ url: `${nodesUrl}/..%5Coutside/markdown`, headers })).statusCode).toBe(
    422,
  );
  expect((await createNote({ ...initial, id: '../outside' })).statusCode).toBe(422);
  expect((await createNote({ ...initial, markdown: '\uD800' })).statusCode).toBe(422);
  expect((await createNote({ ...initial, markdown: '中'.repeat(44_000) })).statusCode).toBe(413);
  expect(await noteFiles()).toEqual([]);
  expect((await createNote({ ...initial, markdown: '' })).statusCode).toBe(201);
  const duplicate = await createNote({ ...initial, expectedRevision: 1 });
  expect(duplicate.statusCode).toBe(409);
  expect(duplicate.json()).toEqual({
    error: { code: 'ID_EXISTS', message: 'Node ID already exists' },
  });
  expect((await editNote('🎉'.repeat(32_769))).statusCode).toBe(413);
  expect(await noteFiles()).toHaveLength(1);
});

it('serializes two edits from the same revision and leaves only the winning Markdown version', async () => {
  expect((await createNote()).statusCode).toBe(201);
  const markdown = ['第一个草稿', '第二个草稿'];
  const results = await Promise.all(markdown.map((text) => editNote(text)));
  expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
  const loser = results.find((result) => result.statusCode === 409);
  expect(loser?.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT', currentRevision: 2 } });
  const winner = results.findIndex((result) => result.statusCode === 200);
  expect((await readNote()).json().markdown).toBe(markdown[winner]);
  expect(await noteFiles()).toHaveLength(1);
});
