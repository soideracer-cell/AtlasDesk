import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardSnapshot } from '@atlasdesk/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { demoNodeId, demoNote, temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { buildApp } from '../src/app.js';
import { BoardStore } from '../src/storage/board-store.js';

const host = '127.0.0.1:47321';
const ui = { host, authorization: 'Bearer integration-ui-token' };
const agent = { host, authorization: 'Bearer integration-agent-token' };
const boardUrl = '/api/v1/board';
const snapshotUrl = '/api/v1/snapshot';
const arrangeUrl = '/api/v1/batch-arrange';
const noteUrl = `/api/v1/nodes/${demoNodeId}/markdown`;
const otherNode = '123e4567-e89b-42d3-a456-426614174003';
const firstZone = {
  id: '123e4567-e89b-42d3-a456-426614174090',
  title: '当前任务',
  x: 100,
  y: 120,
  width: 600,
  height: 400,
};
const secondZone = {
  ...firstZone,
  id: '123e4567-e89b-42d3-a456-426614174091',
  title: '候选任务',
  x: 750,
};
const originalMarkdown =
  '# 任务\n\n[打开资料](https://example.test/private-target)\n\n```\n内部代码只给 UI\n```\n';
const batch = {
  expectedRevision: 0,
  zoneOps: [
    { op: 'upsert', zone: firstZone },
    { op: 'upsert', zone: secondZone },
  ],
  moves: [
    { nodeId: demoNodeId, x: 144, y: 160, zoneId: firstZone.id },
    { nodeId: otherNode, x: 770, y: 150, zoneId: secondZone.id },
  ],
};

let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let store: BoardStore;
let app: ReturnType<typeof buildApp>;

beforeEach(async () => {
  folder = await temporaryBoard();
  await writeFile(join(folder.root, 'notes', demoNote), originalMarkdown);
  store = await BoardStore.open(folder.root);
  app = buildApp({
    allowedHosts: [host],
    store,
    uiToken: 'integration-ui-token',
    agentToken: 'integration-agent-token',
  });
});
afterEach(async () => {
  await app?.close();
  await folder?.dispose();
});

const save = (markdown: string) =>
  app.inject({
    method: 'PUT',
    url: noteUrl,
    headers: ui,
    payload: { expectedRevision: 0, markdown },
  });
const snapshot = () => app.inject({ url: snapshotUrl, headers: agent });

it('allows either credential to read summaries and grants privileged APIs only to the UI credential', async () => {
  for (const headers of [{ host }, { host, authorization: 'Bearer invalid' }]) {
    const noAccess = await app.inject({ url: snapshotUrl, headers });
    expect(noAccess.statusCode).toBe(401);
    expect(noAccess.headers['www-authenticate']).toBe('Bearer');
    expect(
      (await app.inject({ method: 'POST', url: arrangeUrl, headers, payload: batch })).statusCode,
    ).toBe(401);
  }
  const available = await snapshot();
  expect(available.statusCode).toBe(200);
  expect(available.headers['cache-control']).toBe('private, no-store');
  const data = BoardSnapshot.parse(available.json());
  expect(data.board.revision).toBe(0);
  expect(data.markdownSummaries.map(({ nodeId }) => nodeId)).toEqual(
    data.board.nodes.map(({ id }) => id),
  );
  expect(data.markdownSummaries[0]).toEqual({ nodeId: demoNodeId, text: '任务 打开资料' });
  expect(available.body).not.toContain('private-target');
  expect(available.body).not.toContain('内部代码');
  expect(available.body).not.toContain(folder.root);
  expect((await app.inject({ url: snapshotUrl, headers: ui })).json()).toEqual(data);
  expect((await app.inject({ url: noteUrl, headers: ui })).json().markdown).toBe(originalMarkdown);

  for (const [method, url] of [
    ['GET', boardUrl],
    ['GET', noteUrl],
    ['PUT', noteUrl],
    ['POST', '/api/v1/nodes/markdown'],
    ['POST', '/api/v1/nodes/image'],
    ['POST', '/api/v1/nodes/link'],
    ['POST', `/api/v1/nodes/${demoNodeId}/refresh-preview`],
    ['DELETE', `/api/v1/nodes/${demoNodeId}`],
    ['GET', `/api/v1/assets/${firstZone.id}`],
  ] as const) {
    const forbidden = await app.inject({
      method,
      url,
      headers: { ...agent, 'if-none-match': '*' },
    });
    expect(forbidden.statusCode, `${method} ${url}`).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  }
  expect(
    (await app.inject({ url: snapshotUrl, headers: { ...agent, origin: 'http://untrusted.test' } }))
      .statusCode,
  ).toBe(403);
});

it('commits all zone and node changes once, handles a no-op and checks the final zone references', async () => {
  const before = await snapshot();
  const original = before.json().board;
  const commit = await app.inject({
    method: 'POST',
    url: arrangeUrl,
    headers: agent,
    payload: batch,
  });
  expect(commit.json()).toEqual({ revision: 1, changed: true });
  const current = (await snapshot()).json();
  expect(current.board).toMatchObject({
    revision: 1,
    zones: [firstZone, secondZone],
    nodes: [
      { id: demoNodeId, x: 144, y: 160, zoneId: firstZone.id },
      { id: otherNode, x: 770, y: 150, zoneId: secondZone.id },
    ],
  });
  expect(current.markdownSummaries).toEqual(before.json().markdownSummaries);
  const cached = await app.inject({ url: boardUrl, headers: ui });
  const backup = join(folder.root, 'board.json.bak');
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(original);
  const unchanged = await app.inject({
    method: 'POST',
    url: arrangeUrl,
    headers: agent,
    payload: { ...batch, expectedRevision: 1 },
  });
  expect(unchanged.json()).toEqual({ revision: 1, changed: false });

  const dropZone = [{ op: 'delete', zoneId: firstZone.id }];
  const incomplete = await app.inject({
    method: 'POST',
    url: arrangeUrl,
    headers: agent,
    payload: { expectedRevision: 1, zoneOps: dropZone, moves: [] },
  });
  expect(incomplete.statusCode).toBe(422);
  expect(
    (await app.inject({ url: boardUrl, headers: { ...ui, 'if-none-match': cached.headers.etag } }))
      .statusCode,
  ).toBe(304);
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(
    current.board,
  );
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(original);

  const updated = await app.inject({
    method: 'POST',
    url: arrangeUrl,
    headers: agent,
    payload: {
      expectedRevision: 1,
      zoneOps: [...dropZone, { op: 'upsert', zone: { ...secondZone, title: '后续收件区' } }],
      moves: [{ nodeId: demoNodeId, x: 144, y: 160, zoneId: null }],
    },
  });
  expect(updated.json()).toEqual({ revision: 2, changed: true });
  expect((await snapshot()).json().board).toMatchObject({
    zones: [{ id: secondZone.id, title: '后续收件区' }],
    nodes: [{ zoneId: null }, { zoneId: secondZone.id }],
  });
});

it('serializes a competing UI edit and Agent arrangement and publishes only the winner', async () => {
  const responses = await Promise.all([
    app.inject({ method: 'POST', url: arrangeUrl, headers: agent, payload: batch }),
    save('# 浏览器更新'),
  ]);
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  expect(responses.find(({ statusCode }) => statusCode === 409)?.json()).toMatchObject({
    error: { code: 'REVISION_CONFLICT', currentRevision: 1 },
  });
  const state = (await snapshot()).json();
  if (responses[0].statusCode === 200) {
    expect(state.board.zones).toEqual([firstZone, secondZone]);
    expect(state.markdownSummaries[0].text).toBe('任务 打开资料');
  } else {
    expect(state.board.zones).toEqual([]);
    expect(state.markdownSummaries[0].text).toBe('浏览器更新');
  }
  expect(state.board.revision).toBe(1);
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(state.board);
});

it('keeps the captured Markdown revision when an edit overlaps and fails the whole snapshot for unreadable content', async () => {
  const captured = store.snapshot();
  const saving = save('# 新版内容');
  const [before, result] = await Promise.all([captured, saving]);
  expect(result.statusCode).toBe(200);
  expect(before.board.revision).toBe(0);
  expect(before.markdownSummaries[0]?.text).toBe('任务 打开资料');
  const after = BoardSnapshot.parse((await snapshot()).json());
  expect(after.board.revision).toBe(1);
  expect(after.markdownSummaries[0]?.text).toBe('新版内容');
  const savedNode = after.board.nodes[0];
  if (savedNode?.kind !== 'markdown') throw new Error('Expected Markdown node');
  await writeFile(join(folder.root, 'notes', `${savedNode.contentId}.md`), Buffer.from([0xff]));
  const failure = await snapshot();
  expect(failure.statusCode).toBe(503);
  expect(failure.json()).toMatchObject({ error: { code: 'STORAGE_UNAVAILABLE' } });
});
