import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BoardSnapshot,
  BoardState,
  CanvasNode,
  MAX_ATTACHMENT_BYTES,
  REGION_SETTINGS_PATH,
  type BatchArrangeRequest,
} from '@atlasdesk/shared';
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
import { diskOperations } from '../src/storage/atomic-write.js';
import { ChangeLog } from '../src/storage/change-log.js';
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

async function testClient(importDirectory?: ImportDirectory, boardStore = store) {
  const mcp = createBoardMcp(boardStore, importDirectory);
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

async function singleJson(reader: Client, name: string, args: Record<string, unknown>) {
  const reply = await reader.callTool({ name, arguments: args });
  expect(reply.isError).toBeFalsy();
  expect(reply).not.toHaveProperty('structuredContent');
  expect(reply.content).toHaveLength(1);
  const [part] = reply.content as { type: string; text: string }[];
  if (part?.type !== 'text') throw new Error('Expected one JSON text');
  return JSON.parse(part.text) as Record<string, unknown>;
}

it('creates, positions, moves and packs zones without reading a snapshot', async () => {
  const snapshotRead = vi.spyOn(store, 'snapshot');
  const space = { near: { x: 160, y: 140 }, width: 500, height: 400, gap: 32 };
  const free = await singleJson(client, 'find_free_space', space);
  expect(free).toMatchObject({ revision: 0, width: 500, height: 400 });
  expect(free).not.toMatchObject(space.near);
  const created = await singleJson(client, 'create_zone', {
    ...space,
    expectedRevision: 0,
    title: '自动',
    color: '#1144dd',
  });
  const target = created.zone as typeof zone;
  expect(target).toMatchObject({ x: free.x, y: free.y, title: '自动', color: '#1144dd' });
  expect(await singleJson(client, 'check_overlap', {})).toMatchObject({ total: 0 });
  expect(
    (await callMcp(client, 'create_zone', { title: 'stale', expectedRevision: 0 })).error?.code,
  ).toBe('REVISION_CONFLICT');
  expect(
    (
      await callMcp(client, 'batch_arrange', {
        expectedRevision: 1,
        moves: [{ nodeId: demoNodeId, placeInZone: target.id }],
      })
    ).data?.revision,
  ).toBe(2);
  const before = store.read();
  const move = { expectedRevision: 2, zoneId: target.id };
  expect(
    (await callMcp(client, 'move_zone', { ...move, to: { x: 12500, y: -8000 } })).error?.code,
  ).toBe('ZONE_NO_SPACE');
  expect(
    (await callMcp(client, 'move_zone', { ...move, to: { x: 999999, y: 0 } })).error?.code,
  ).toBe('VALIDATION_ERROR');
  expect(store.read()).toBe(before);
  expect(
    await singleJson(client, 'move_zone', { ...move, by: { dx: 900, dy: 100 } }),
  ).toMatchObject({ revision: 3, movedNodes: 1, movedZones: 1 });
  expect(store.read().nodes[0]).toMatchObject({
    x: before.nodes[0]!.x + 900,
    y: before.nodes[0]!.y + 100,
    zoneId: target.id,
  });
  // Force a real conflict with the locked zone so the loose card must move.
  await arrange({
    expectedRevision: 3,
    zoneOps: [],
    moves: [{ nodeId: otherNode, x: target.x + 900, y: target.y + 100 }],
  });
  const current = store.read();
  const layout = { expectedRevision: 4, lockedZoneIds: [target.id], mode: 'spacious' };
  expect(await singleJson(client, 'arrange_board', { ...layout, dryRun: true })).toMatchObject({
    revision: 4,
    changed: false,
    nodeCount: 1,
    zoneCount: 0,
  });
  expect(store.read()).toBe(current);
  expect(await singleJson(client, 'arrange_board', layout)).toMatchObject({
    revision: 5,
    changed: true,
    nodeCount: 1,
    zoneCount: 0,
  });
  expect(store.read().zones).toEqual(current.zones);
  expect(store.read().nodes[0]).toEqual(current.nodes[0]);
  expect(await singleJson(client, 'check_overlap', {})).toMatchObject({ total: 0 });
  expect(snapshotRead).not.toHaveBeenCalled();
});

it('moves a group only on explicit request and locks all of its members together', async () => {
  await arrange(batch);
  const group = { id: randomUUID(), title: '编组', zoneIds: [zone.id, anotherZone.id] };
  await store.updateZoneGroups({ op: 'create', expectedRevision: 1, group });
  const opts = { zoneId: zone.id, expectedRevision: 2, to: { x: 800, y: 820 } };
  expect((await callMcp(client, 'move_zone', opts)).error?.code).toBe('ZONE_GROUP_CONFLICT');
  expect(await singleJson(client, 'revision', { zones: true })).toMatchObject({
    zoneGroups: [group],
  });
  expect(await singleJson(client, 'move_zone', { ...opts, wholeGroup: true })).toMatchObject({
    revision: 3,
    movedNodes: 2,
    movedZones: 2,
  });
  expect(store.read().zones[1]).toMatchObject({ x: 1450, y: 820 });
  expect(store.read().nodes[1]).toMatchObject({ x: 1470, y: 850 });
  expect(
    await singleJson(client, 'arrange_board', { expectedRevision: 3, lockedZoneIds: [zone.id] }),
  ).toMatchObject({ revision: 3, changed: false });
  expect(await singleJson(client, 'changes_since', { since: 1 })).toMatchObject({
    total: 5,
    items: expect.arrayContaining([{ revision: 2, type: 'group', id: group.id, op: 'added' }]),
  });
});

it('enforces persistent region locks across Agent layouts and legacy upserts', async () => {
  await arrange(batch);
  const group = { id: randomUUID(), title: '锁定编组', zoneIds: [zone.id, anotherZone.id] };
  await store.updateZoneGroups({ op: 'create', expectedRevision: 1, group });
  const settings = { locked: true, collapsed: true, icon: '📚', description: '研究资料' };
  const update = (expectedRevision: number) =>
    app.inject({
      method: 'POST',
      url: REGION_SETTINGS_PATH,
      headers: ui,
      payload: { expectedRevision, kind: 'group', id: group.id, settings },
    });
  expect((await update(1)).statusCode).toBe(409);
  expect((await update(2)).json()).toEqual({ revision: 3, changed: true });
  expect((await update(3)).json()).toEqual({ revision: 3, changed: false });
  const pinned = store.read();
  await expect(
    store.updateZoneGroups({
      op: 'update',
      expectedRevision: 3,
      group: { ...group, title: '修改' },
    }),
  ).rejects.toMatchObject({ code: 'REGION_LOCKED' });
  await expect(
    store.updateZoneGroups({ op: 'delete', expectedRevision: 3, groupId: group.id }),
  ).rejects.toMatchObject({ code: 'REGION_LOCKED' });
  const move = { nodeId: demoNodeId, x: 250, y: 280, zoneId: anotherZone.id };
  const uiMove = await app.inject({
    method: 'POST',
    url: arrangeUrl,
    headers: ui,
    payload: {
      expectedRevision: 3,
      zoneOps: [],
      moves: [move, { nodeId: otherNode, x: 810, y: 320 }],
    },
  });
  expect(uiMove.statusCode).toBe(409);
  expect(uiMove.json().error.code).toBe('REGION_LOCKED');
  for (const [tool, parameters] of [
    ['batch_arrange', { moves: [move] }],
    ['batch_arrange', { moves: [{ nodeId: demoNodeId, placeInZone: anotherZone.id }] }],
    ['batch_arrange', { layout: 'grid', zoneId: anotherZone.id }],
    ['move_zone', { zoneId: zone.id, wholeGroup: true, by: { dx: 10, dy: 10 } }],
  ] as const) {
    expect((await callMcp(client, tool, { ...parameters, expectedRevision: 3 })).error?.code).toBe(
      'REGION_LOCKED',
    );
  }
  expect(store.read()).toBe(pinned);
  expect(
    await singleJson(client, 'arrange_board', { expectedRevision: 3, dryRun: true }),
  ).toMatchObject({ changed: false, zoneCount: 0, nodeCount: 0 });
  expect(await singleJson(client, 'arrange_board', { expectedRevision: 3 })).toMatchObject({
    changed: false,
    zoneCount: 0,
    nodeCount: 0,
  });
  expect((await snapshot()).board.zoneGroups).toEqual([group]);
  expect(await singleJson(client, 'revision', { zones: true })).toMatchObject({
    zones: [
      { id: zone.id, locked: true },
      { id: anotherZone.id, locked: true },
    ],
  });
  const entry = store.operationHistory().find(({ revision }) => revision === 3);
  expect(entry).toBeDefined();
  await store.applyHistory({ action: 'undo', id: entry!.id, expectedRevision: 3 });
  expect(store.read().zoneGroups).toEqual([group]);
  await store.applyHistory({ action: 'redo', id: entry!.id, expectedRevision: 4 });
  expect(store.read().zoneGroups).toEqual([{ ...group, settings }]);

  const zoneSettings = { collapsed: true, icon: '📌' };
  await store.updateRegionSettings({
    expectedRevision: 5,
    kind: 'zone',
    id: zone.id,
    settings: zoneSettings,
  });
  expect(
    (
      await arrange({
        expectedRevision: 6,
        zoneOps: [{ op: 'upsert', zone: { ...zone, title: '新标题' } }],
        moves: [],
      })
    ).data,
  ).toMatchObject({ changed: true, revision: 7 });
  expect(store.read().zones[0]).toMatchObject({ title: '新标题', settings: zoneSettings });
  expect((await snapshot()).board.zones[0]).toEqual({ ...zone, title: '新标题' });
});

it('scopes overlap pairs, ignores touching and membership, and invalidates stale pages', async () => {
  await arrange(batch);
  expect(await singleJson(client, 'check_overlap', { zoneId: zone.id })).toMatchObject({
    total: 0,
  });
  await arrange({
    expectedRevision: 1,
    zoneOps: [],
    moves: [{ nodeId: otherNode, x: 144, y: 380, zoneId: zone.id }],
  });
  expect(await singleJson(client, 'check_overlap', {})).toMatchObject({ total: 0 });
  await arrange({
    expectedRevision: 2,
    zoneOps: [],
    moves: [{ nodeId: otherNode, x: 144, y: 160, zoneId: null }],
  });
  const opts = { zoneId: zone.id, limit: 1 };
  const page = await singleJson(client, 'check_overlap', opts);
  expect(page).toMatchObject({ total: 2, nextCursor: expect.any(String) });
  expect(await singleJson(client, 'check_overlap', { zoneId: anotherZone.id })).toMatchObject({
    total: 0,
  });
  const second = await singleJson(client, 'check_overlap', { ...opts, cursor: page.nextCursor });
  expect(second.nextCursor).toBeNull();
  expect(second.items).not.toEqual(page.items);
  await singleJson(client, 'move_zone', {
    zoneId: zone.id,
    by: { dx: 1, dy: 0 },
    expectedRevision: 3,
    allowOverlap: true,
  });
  expect(
    (await callMcp(client, 'check_overlap', { ...opts, cursor: page.nextCursor })).error?.code,
  ).toBe('REVISION_CONFLICT');
});

it('tracks cross-client commits, deletion, pagination, restart and bounded history', async () => {
  const other = await testClient();
  await save('private new note');
  const opts = { since: 0, limit: 1 };
  await callMcp(client, 'delete_node', { nodeId: otherNode, expectedRevision: 1 });
  const first = await singleJson(other, 'changes_since', opts);
  expect(first).toMatchObject({
    revision: 2,
    total: 2,
    items: [{ id: demoNodeId, op: 'updated', revision: 1, type: 'node' }],
  });
  expect(JSON.stringify(first)).not.toContain('private');
  const next = { ...opts, cursor: first.nextCursor };
  expect(await singleJson(other, 'changes_since', next)).toMatchObject({
    items: [{ id: otherNode, op: 'deleted', revision: 2 }],
    nextCursor: null,
  });
  expect((await callMcp(other, 'changes_since', { ...next, since: 1 })).error?.code).toBe(
    'VALIDATION_ERROR',
  );
  expect(await singleJson(other, 'changes_since', { since: 2 })).toMatchObject({
    historyAvailable: true,
    total: 0,
  });
  expect((await callMcp(other, 'changes_since', { since: 3 })).error?.code).toBe(
    'REVISION_CONFLICT',
  );
  const base = store.read();
  const log = new ChangeLog();
  for (let i = 1; i <= 65; i++) log.record({ ...base, revision: i - 1 }, { ...base, revision: i });
  expect(log.since(0, 65)).toBeUndefined();
  expect(log.since(1, 65)).toEqual([]);
  await store.close();
  const reopened = await BoardStore.open(folder.root);
  sessions.push(() => reopened.close());
  const reader = await testClient(undefined, reopened);
  expect(await singleJson(reader, 'changes_since', { since: 0 })).toEqual({
    revision: 2,
    historyAvailable: false,
    nextCursor: null,
  });
});

it('bounds discovery, paginates Unicode notes and rejects stale note cursors', async () => {
  expect(client.getInstructions()).toContain('compact:true');
  expect(client.getInstructions()!.length).toBeLessThan(200);
  const read = vi.spyOn(store, 'snapshot');
  const overview = await singleJson(client, 'revision', { overview: true });
  expect(overview).toMatchObject({ revision: 0, nodeCount: 2, zoneCount: 0, unassigned: 2 });
  expect(overview).not.toHaveProperty('zones');
  expect(await singleJson(client, 'list', { countOnly: true, zoneId: null })).toEqual({
    revision: 0,
    total: 2,
  });
  expect(read).not.toHaveBeenCalled();
  await save('甲😀乙丁');
  const opts = { nodeId: demoNodeId, limit: 2 };
  const first = await singleJson(client, 'read_markdown', opts);
  expect(first.markdown).toBe('甲😀');
  const next = { ...opts, cursor: first.nextCursor };
  expect(await singleJson(client, 'read_markdown', next)).toMatchObject({
    markdown: '乙丁',
    nextCursor: null,
  });
  const reply = await app.inject({
    method: 'PUT',
    url: noteUrl,
    headers: ui,
    payload: { expectedRevision: 1, markdown: 'changed' },
  });
  expect(reply.statusCode).toBe(200);
  expect((await callMcp(client, 'read_markdown', next)).error?.code).toBe('VALIDATION_ERROR');
});

it('keeps file outcomes and reusable revisions in compact write receipts', async () => {
  await writeFile(join(imports.root, 'one.txt'), 'one');
  expect(await singleJson(client, 'list_import_files', { compact: true })).toMatchObject({
    entries: [{ path: 'one.txt' }],
  });
  const receipt = await singleJson(client, 'import_items', {
    compact: true,
    expectedRevision: 0,
    items: [
      { kind: 'link', url: 'https://example.org/abc' },
      { kind: 'file', path: 'one.txt' },
    ],
  });
  const [nodeId, fileId] = receipt.nodeIds as string[];
  expect(receipt).not.toHaveProperty('nodes');
  expect(receipt).toMatchObject({ revision: 1, fileMoves: [{ nodeId: fileId, outcome: 'moved' }] });
  expect(
    await singleJson(client, 'update_node', {
      nodeId,
      expectedRevision: receipt.revision,
      title: 'Changed',
      compact: true,
    }),
  ).toEqual({ revision: 2, changed: true });
  expect(await singleJson(client, 'get', { nodeId, compact: true })).toMatchObject({
    title: 'Changed',
  });
  expect(await singleJson(client, 'search', { query: 'changed', countOnly: true })).toEqual({
    revision: 2,
    total: 1,
  });
});

it('projects card fields and fits a complete link-heavy layout within 25 KB', async () => {
  const fixture = await temporaryBoard();
  sessions.push(fixture.dispose);
  const manifest = join(fixture.root, 'board.json');
  const original = BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
  const zones = Array.from({ length: 40 }, (_, index) => ({
    ...zone,
    id: randomUUID(),
    title: `项目分区 ${index}`,
    x: 100 + index * 670,
  }));
  const favicon = { id: randomUUID(), ext: 'png' as const };
  await writeFile(join(fixture.root, 'assets', `${favicon.id}.png`), fixturePng);
  const description = '这是一段用于验证链接预览裁剪的摘要。'.repeat(8);
  const links = Array.from({ length: 385 }, (_, index) => ({
    id: randomUUID(),
    kind: 'link' as const,
    title: `项目资料 ${index}`,
    url: `https://example.org/resources/${index}`,
    x: 160,
    y: 140,
    width: 250,
    height: 140,
    zoneId: zones[index % zones.length]!.id,
    description,
    favicon,
  }));
  await writeFile(
    manifest,
    JSON.stringify({ ...original, nodes: [...original.nodes, ...links], zones }),
  );
  const fixtureStore = await BoardStore.open(fixture.root);
  sessions.push(() => fixtureStore.close());
  const reader = await testClient(undefined, fixtureStore);
  const example = links[0]!;
  const info = await singleJson(reader, 'revision', { zones: true });
  expect(info).toMatchObject({
    nodeCount: 387,
    zoneCount: 40,
    kinds: { link: 385 },
    zones: expect.arrayContaining([{ id: example.zoneId, title: zones[0]!.title, count: 10 }]),
  });
  const check = await reader.callTool({ name: 'revision', arguments: { overview: true } });
  expect(Buffer.byteLength(JSON.stringify(check))).toBeLessThan(300);
  const brief = await singleJson(reader, 'list', { compact: true, kind: 'link' });
  expect(brief.items).toHaveLength(10);
  expect(brief).toMatchObject({ total: 385, revision: 0, nextCursor: expect.any(String) });
  expect(Object.keys((brief.items as object[])[0]!)).toEqual(['id', 'name']);
  const next = await singleJson(reader, 'list', {
    compact: true,
    kind: 'link',
    cursor: brief.nextCursor,
  });
  expect(next.items).not.toEqual(brief.items);
  const projectedLayout = await singleJson(reader, 'snapshot', {
    compact: true,
    fields: ['id', 'x'],
    zoneIds: [example.zoneId],
  });
  expect(projectedLayout.board).toMatchObject({
    nodes: expect.arrayContaining([{ id: example.id, x: example.x }]),
  });
  const scope = { zoneIds: [example.zoneId], includeCoordinates: false, includeSummaries: false };
  const defaultSnapshot = await callMcp(reader, 'snapshot', scope);
  expect(defaultSnapshot.data).toMatchObject({
    board: {
      nodes: expect.arrayContaining([
        expect.objectContaining({ id: example.id, description, favicon }),
      ]),
    },
  });
  const withoutDescriptions = await callMcp(reader, 'snapshot', {
    ...scope,
    includeDescriptions: false,
  });
  expect(JSON.stringify(withoutDescriptions.data)).not.toContain('description');
  expect(JSON.stringify(withoutDescriptions.data)).toContain('favicon');
  const withoutFavicons = await callMcp(reader, 'snapshot', { ...scope, includeFavicons: false });
  expect(JSON.stringify(withoutFavicons.data)).not.toContain('favicon');
  expect(JSON.stringify(withoutFavicons.data)).toContain('description');

  const fields = ['id', 'title', 'url', 'zoneId'];
  const projected = {
    id: example.id,
    title: example.title,
    url: example.url,
    zoneId: example.zoneId,
  };
  expect(
    (await callMcp(reader, 'search', { query: example.url + ' ', limit: 1, fields })).data,
  ).toMatchObject({
    items: expect.arrayContaining([projected]),
  });
  const first = await callMcp(reader, 'list', { limit: 1, zoneId: example.zoneId, fields });
  expect(first.data?.items).toEqual([
    expect.objectContaining({ title: expect.any(String), url: expect.any(String) }),
  ]);
  expect(JSON.stringify(first.data)).not.toMatch(/"kind"|"name"|"description"|"favicon"/);
  expect(
    (
      await callMcp(reader, 'list', {
        zoneId: example.zoneId,
        fields: ['id'],
        cursor: first.data?.nextCursor,
      })
    ).error,
  ).toMatchObject({ code: 'VALIDATION_ERROR' });
  const flags = {
    includeCoordinates: false,
    includeSummaries: false,
    includeDescriptions: false,
    includeFavicons: false,
  };
  const selected = await callMcp(reader, 'snapshot', {
    ...scope,
    ...flags,
    fields: [...fields, 'description', 'favicon', 'x'],
  });
  expect(selected.data).toMatchObject({ board: { nodes: expect.arrayContaining([projected]) } });
  expect(JSON.stringify(selected.data)).not.toMatch(/"description"|"favicon"|"x"|"nodeFields"/);
  expect((await callMcp(reader, 'get', { nodeId: example.id })).data).toMatchObject({
    description,
    favicon,
    x: 160,
  });

  const reply = await reader.callTool({ name: 'snapshot', arguments: flags });
  expect(await reader.callTool({ name: 'snapshot', arguments: { compact: true } })).toEqual(reply);
  expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(25_000);
  expect(reply).not.toHaveProperty('structuredContent');
  const content = Array.isArray(reply.content) && reply.content[0];
  if (!content || content.type !== 'text') throw new Error('Expected a compact JSON text payload');
  const compact = JSON.parse(content.text);
  expect(compact.markdownSummaries).toEqual([]);
  expect(compact.nextCursor).toBeNull();
  expect(compact.board.nodeFields).toEqual(['id', 'kindIndex', 'zoneIndex']);
  expect(compact.board.nodes).toHaveLength(387);
  expect(compact.board.zones).toHaveLength(40);
  const target = compact.board.zones.findIndex(({ id }: { id: string }) => id === example.zoneId);
  expect(compact.board.nodes).toContainEqual([
    example.id,
    compact.board.nodeKinds.indexOf('link'),
    target,
  ]);
  expect(compact.board.nodes).toContainEqual([
    demoNodeId,
    compact.board.nodeKinds.indexOf('markdown'),
    null,
  ]);
  const newZone = { ...zone, id: randomUUID() };
  expect(
    (
      await callMcp(reader, 'batch_arrange', {
        expectedRevision: compact.board.revision,
        zoneOps: [{ op: 'upsert', zone: newZone }],
        moves: [{ nodeId: example.id, placeInZone: newZone.id }],
      })
    ).data,
  ).toEqual({ revision: 1, changed: true });
  expect((await callMcp(reader, 'get', { nodeId: example.id })).data).toMatchObject({
    zoneId: newZone.id,
    description,
    favicon,
  });
});

it('finds card metadata without reading summaries and paginates against the selected revision', async () => {
  await writeFile(join(imports.root, 'Case Study.DOCX'), 'document');
  const imported = await callMcp(client, 'import_items', {
    expectedRevision: 0,
    items: [
      { kind: 'link', title: '宅方社', url: 'https://example.org/UniquePath' },
      { kind: 'file', path: 'Case Study.DOCX' },
    ],
  });
  const [link, file] = CanvasNode.array().parse(imported.data?.nodes);
  expect(link?.kind).toBe('link');
  expect(file?.kind).toBe('file');
  if (!link || !file) throw new Error('Missing imported cards');
  const readSnapshot = vi.spyOn(store, 'snapshot');
  const search = await client.callTool({ name: 'search', arguments: { query: '宅方社' } });
  expect(search.structuredContent).toEqual({
    items: [
      {
        id: link.id,
        zoneId: null,
        kind: 'link',
        name: '宅方社',
        url: 'https://example.org/UniquePath',
      },
    ],
    nextCursor: null,
  });
  expect(Buffer.byteLength(JSON.stringify(search))).toBeLessThan(2_000);
  expect((await callMcp(client, 'search', { query: 'uniquepath', kind: 'link' })).data).toEqual(
    search.structuredContent,
  );
  expect((await callMcp(client, 'search', { query: 'study.docx', kind: 'file' })).data).toEqual({
    items: [{ id: file.id, kind: 'file', name: 'Case Study.DOCX', zoneId: null }],
    nextCursor: null,
  });
  expect((await callMcp(client, 'get', { nodeId: file.id })).data).toMatchObject({
    x: file.x,
    zoneId: null,
    name: 'Case Study.DOCX',
    bytes: 8,
    ext: 'docx',
    asset: { ext: 'bin' },
  });
  expect((await callMcp(client, 'get', { nodeId: demoNodeId })).data).not.toHaveProperty(
    'markdown',
  );
  expect((await callMcp(client, 'get', { nodeId: demoNodeId, body: true })).data).toMatchObject({
    markdown: originalMarkdown,
    ext: 'md',
    bytes: Buffer.byteLength(originalMarkdown),
  });

  const ids = [demoNodeId, otherNode, link.id, file.id].sort();
  const first = await callMcp(client, 'list', { limit: 1, zoneId: null });
  expect(first.data).toMatchObject({ items: [{ id: ids[0] }], nextCursor: expect.any(String) });
  const cursor = first.data?.nextCursor;
  expect((await callMcp(client, 'list', { cursor, zoneId: null })).data).toMatchObject({
    items: ids.slice(1).map((id) => ({ id })),
    nextCursor: null,
  });
  expect((await callMcp(client, 'list', { cursor, kind: 'link' })).error).toMatchObject({
    code: 'VALIDATION_ERROR',
  });
  expect((await callMcp(client, 'revision')).data).toEqual({ revision: 1 });
  expect(readSnapshot).not.toHaveBeenCalled();
  readSnapshot.mockRestore();

  const updated = await callMcp(client, 'update_node', {
    nodeId: link.id,
    expectedRevision: 1,
    title: '新标题',
  });
  expect(updated.data).toMatchObject({ revision: 2, node: { title: '新标题' } });
  expect((await callMcp(client, 'search', { query: '新标题' })).data).toMatchObject({
    items: [{ id: link.id }],
  });
  expect((await callMcp(client, 'list', { cursor, zoneId: null })).error).toMatchObject({
    code: 'REVISION_CONFLICT',
    currentRevision: 2,
  });
  expect(
    (
      await callMcp(client, 'update_node', {
        nodeId: file.id,
        expectedRevision: 2,
        name: 'Renamed.DOCX',
      })
    ).data,
  ).toMatchObject({ revision: 3 });
  expect(await readFile(join(folder.root, 'files', file.id, 'Renamed.DOCX'), 'utf8')).toBe(
    'document',
  );
  expect(
    (await callMcp(client, 'delete_node', { nodeId: file.id, expectedRevision: 2 })).error,
  ).toMatchObject({ code: 'REVISION_CONFLICT', currentRevision: 3 });
  expect(
    (await callMcp(client, 'delete_node', { nodeId: file.id, expectedRevision: 3 })).data,
  ).toMatchObject({ revision: 4 });
  await expect(readFile(join(folder.root, 'files', file.id, 'Renamed.DOCX'))).rejects.toMatchObject(
    { code: 'ENOENT' },
  );
});

it('keeps legacy snapshot output and saves over half the response bytes on the long-note fixture', async () => {
  const originalCount = store.read().nodes.length;
  const items = Array.from({ length: 32 }, (_, index) => ({
    kind: 'file',
    path: `资料-${index}.md`,
  }));
  await Promise.all(
    items.map(({ path }) => writeFile(join(imports.root, path), '项目知识与实验记录。'.repeat(32))),
  );
  expect(
    (await callMcp(client, 'import_items', { expectedRevision: 0, items })).error,
  ).toBeUndefined();
  const full = await client.callTool({ name: 'snapshot' });
  expect(BoardSnapshot.parse(full.structuredContent).markdownSummaries).toHaveLength(
    items.length + originalCount,
  );
  const compact = await client.callTool({
    name: 'snapshot',
    arguments: { includeSummaries: false },
  });
  expect(compact.structuredContent).toMatchObject({ markdownSummaries: [], nextCursor: null });
  expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThan(
    Buffer.byteLength(JSON.stringify(full)) / 2,
  );

  const options = { limit: 2, includeCoordinates: false, includeSummaries: true };
  const first = await callMcp(client, 'snapshot', options);
  expect(first.data).toMatchObject({
    markdownSummaries: [expect.any(Object), expect.any(Object)],
    nextCursor: expect.any(String),
  });
  expect(first.data?.board).toMatchObject({ nodes: [expect.any(Object), expect.any(Object)] });
  expect(JSON.stringify(first.data)).not.toMatch(/"(?:x|y|width|height)":/);
  const second = await callMcp(client, 'snapshot', { ...options, cursor: first.data?.nextCursor });
  expect(second.data?.board).not.toEqual(first.data?.board);
});

it('appends cards, grows and colors zones, and compacts a grid in a single commit', async () => {
  const target = { ...zone, width: 325, height: 100, color: '#b04e66' };
  const imported = await callMcp(client, 'import_items', {
    expectedRevision: 0,
    items: [{ kind: 'link', url: 'https://example.org' }],
  });
  const link = CanvasNode.array().parse(imported.data?.nodes)[0];
  if (!link) throw new Error('Missing imported link');
  const moved = await callMcp(client, 'batch_arrange', {
    expectedRevision: 1,
    zoneOps: [{ op: 'upsert', zone: target }],
    moves: [
      { nodeId: demoNodeId, placeInZone: zone.id },
      { nodeId: link.id, placeInZone: zone.id },
    ],
  });
  expect(moved.data).toEqual({ revision: 2, changed: true });
  const legacy = await snapshot();
  expect(legacy.board.zones[0]).not.toHaveProperty('color');
  expect(legacy.board.zones[0]?.height).toBeGreaterThan(target.height);
  expect(legacy.board.nodes.find(({ id }) => id === link.id)?.y).toBeGreaterThan(
    legacy.board.nodes[0]!.y,
  );
  expect(
    (await callMcp(client, 'snapshot', { zoneIds: [zone.id], includeCoordinates: false })).data,
  ).toMatchObject({
    board: { zones: [{ id: zone.id, color: target.color }] },
    markdownSummaries: [],
  });
  expect((await callMcp(client, 'snapshot', { zoneIds: [anotherZone.id] })).data).toMatchObject({
    board: { nodes: [], zones: [] },
  });

  const note = legacy.board.nodes[0]!;
  expect(
    (
      await arrange({
        expectedRevision: 2,
        zoneOps: [],
        moves: [{ nodeId: note.id, x: note.x + 25, y: note.y }],
      })
    ).data,
  ).toMatchObject({ revision: 3 });
  expect(
    (
      await callMcp(client, 'batch_arrange', {
        expectedRevision: 3,
        layout: 'grid',
        zoneId: zone.id,
      })
    ).data,
  ).toEqual({ revision: 4, changed: true });
  expect((await snapshot()).board.nodes[0]).toMatchObject({ x: note.x, y: note.y });
  expect(
    (
      await callMcp(client, 'batch_arrange', {
        expectedRevision: 4,
        layout: 'grid',
        zoneId: zone.id,
      })
    ).data,
  ).toEqual({ revision: 4, changed: false });
  const rejected = await callMcp(client, 'batch_arrange', {
    expectedRevision: 4,
    moves: [{ nodeId: note.id, placeInZone: anotherZone.id }],
  });
  expect(rejected.error).toMatchObject({ code: 'NOT_FOUND' });
  expect((await callMcp(client, 'revision')).data).toEqual({ revision: 4 });
});

it('rejects grid growth that increases an overlap but preserves room for existing intentional overlaps', async () => {
  const small = { ...zone, width: 400, height: 180 };
  const below = { ...anotherZone, x: zone.x, y: 370 };
  const side = { ...anotherZone, id: randomUUID(), x: 460, y: 150, height: 80 };
  const upsert = (value: typeof zone) => ({ op: 'upsert' as const, zone: value });
  expect(
    (
      await arrange({
        expectedRevision: 0,
        zoneOps: [upsert(small), upsert(below), upsert(side)],
        moves: [{ nodeId: demoNodeId, x: 160, y: 180, zoneId: zone.id }],
      })
    ).data,
  ).toMatchObject({ revision: 1 });
  const before = store.read();
  const grid = { layout: 'grid', zoneId: zone.id };
  expect(await callMcp(client, 'batch_arrange', { expectedRevision: 1, ...grid })).toMatchObject({
    error: { code: 'ZONE_NO_SPACE' },
  });
  expect(store.read()).toEqual(before);
  const clear = { ...below, y: 404 };
  expect(
    await callMcp(client, 'batch_arrange', {
      expectedRevision: 1,
      ...grid,
      zoneOps: [upsert(clear)],
    }),
  ).toMatchObject({ data: { revision: 2, changed: true } });
  expect(store.read().zones).toEqual([{ ...small, height: 284 }, clear, side]);
  expect(store.read().nodes[0]).toMatchObject({ x: 116, y: 168, zoneId: zone.id });
});

it('only retries a stale import with explicit permission and moves each source once', async () => {
  await writeFile(join(imports.root, 'incoming.txt'), 'payload');
  const stale = { expectedRevision: 0, items: [{ kind: 'file', path: 'incoming.txt' }] };
  expect(
    (
      await callMcp(client, 'import_items', {
        expectedRevision: 0,
        items: [{ kind: 'link', url: 'https://example.org' }],
      })
    ).data,
  ).toMatchObject({ revision: 1 });
  expect((await callMcp(client, 'import_items', stale)).error).toMatchObject({
    code: 'REVISION_CONFLICT',
    currentRevision: 1,
  });
  expect(await readdir(imports.root)).toEqual(['incoming.txt']);
  expect(
    (await callMcp(client, 'import_items', { ...stale, retryOnConflict: true })).data,
  ).toMatchObject({ revision: 2, fileMoves: [{ path: 'incoming.txt', outcome: 'moved' }] });
  expect(await readdir(imports.root)).toEqual([]);
});

it('exposes the MCP tools, limits snapshot data and removes Agent HTTP access', async () => {
  const tools = (await client.listTools()).tools;
  expect(tools.map(({ name }) => name).sort()).toEqual([
    'arrange_board',
    'batch_arrange',
    'changes_since',
    'check_overlap',
    'create_zone',
    'delete_node',
    'find_free_space',
    'get',
    'import_items',
    'list',
    'list_import_files',
    'move_zone',
    'read_image',
    'read_markdown',
    'revision',
    'search',
    'snapshot',
    'update_node',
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
  expect(await client.callTool({ name: 'snapshot', arguments: {} })).toEqual(response);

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
  const rawBefore = store.read();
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
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(rawBefore);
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
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(store.read());
  expect(JSON.parse(await readFile(backup, 'utf8'))).toEqual(rawBefore);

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
  expect(JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'))).toEqual(store.read());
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
  await writeFile(join(folder.root, 'files', saved.id, saved.name!), Buffer.from([0xff]));
  expect((await callMcp(client, 'snapshot')).error).toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
});

it('moves a nested file while saving a webpage, serves the attachment and rejects a stale import', async () => {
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
  if (file?.kind !== 'file') throw new Error('Expected file node');
  expect(result.data).toMatchObject({
    fileMoves: [{ path: '资料/归档.html', nodeId: file.id, outcome: 'moved' }],
  });
  await expect(readFile(join(imports.root, '资料', '归档.html'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(JSON.stringify(state)).not.toContain('资料/');
  expect(JSON.stringify(state)).not.toContain('attachment only');
  expect(await readFile(join(folder.root, 'files', file.id, file.name))).toEqual(bytes);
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
  ).toBe(204);
  const revealed = await app.inject({ method: 'POST', url: revealUrl, headers: ui });
  expect(revealed.statusCode).toBe(204);
  expect(revealed.body).toBe('');
  const managed = join(folder.root, 'files', file.id, '归档.html');
  expect(revealFile).toHaveBeenLastCalledWith(managed);
  expect(revealFile).toHaveBeenCalledTimes(2);
  expect(await readFile(managed)).toEqual(bytes);
  const current = await snapshot();
  expect(current.board.revision).toBe(1);
  expect((await callMcp(client, 'import_items', request)).error).toMatchObject({
    code: 'REVISION_CONFLICT',
    currentRevision: current.board.revision,
  });
  expect(await snapshot()).toEqual(current);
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
  expect(await readFile(source, 'utf8')).toBe('valid input before a failing item');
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
  expect(await readFile(join(folder.root, 'files', note.id, note.name!), 'utf8')).toBe(markdown);
  expect(await readdir(imports.root)).toEqual([]);
  expect(await readdir(folder.root)).not.toContain('notes');
  expect(store.read().schemaVersion).toBe(9);
  expect(current.board.schemaVersion).toBe(1);
  expect(image.originalAsset).toBeUndefined();
  expect(await readFile(join(folder.root, 'files', image.id, image.name!))).toEqual(fixturePng);
  expect(await readFile(join(folder.root, 'files', attachment.id, attachment.name), 'utf8')).toBe(
    'other data',
  );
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

it('rejects invalid UTF-8 without committing earlier notes in the batch', async () => {
  await writeFile(join(imports.root, 'valid.md'), 'valid');
  await writeFile(join(imports.root, 'invalid.md'), Buffer.from([255]));
  const before = await snapshot();
  const savedNotes = await readdir(join(folder.root, 'files'));
  const savedAssets = await readdir(join(folder.root, 'assets'));
  const result = await callMcp(client, 'import_items', {
    expectedRevision: before.board.revision,
    items: [
      { kind: 'file', path: 'valid.md' },
      { kind: 'file', path: 'invalid.md' },
    ],
  });
  expect(result.error).toMatchObject({
    code: 'VALIDATION_ERROR',
    message: expect.stringContaining('Item 2:'),
  });
  expect(await snapshot()).toEqual(before);
  expect(await readdir(join(folder.root, 'files'))).toEqual(savedNotes);
  expect(await readdir(join(folder.root, 'assets'))).toEqual(savedAssets);
  expect(await readFile(join(imports.root, 'valid.md'), 'utf8')).toBe('valid');
  expect(await readFile(join(imports.root, 'invalid.md'))).toEqual(Buffer.from([255]));
});

it.each(['source-changed', 'source-unavailable'] as const)(
  'keeps the successfully imported card and reports an original it could not remove: %s',
  async (outcome) => {
    const name = '验收原件.txt';
    const path = join(imports.root, name);
    const original = '保存前的原稿';
    const later = '导入过程中更新的文件';
    await writeFile(path, original);
    const directory = await allowFileImports(imports.root, folder.root);
    const guarded = await testClient({
      ...directory,
      async read(requested, remaining) {
        const source = await directory.read(requested, remaining);
        return {
          ...source,
          async removeOriginal() {
            const persisted = JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'));
            const node = persisted.nodes.at(-1);
            expect(persisted.revision).toBe(1);
            expect(node).toMatchObject({ name, managed: expect.anything() });
            expect(await readFile(join(folder.root, 'files', node.id, node.name), 'utf8')).toBe(
              original,
            );
            if (outcome === 'source-unavailable') return outcome;
            await writeFile(path, later);
            return source.removeOriginal();
          },
        };
      },
    });
    const imported = await callMcp(guarded, 'import_items', {
      expectedRevision: 0,
      items: [{ kind: 'file', path: name }],
    });
    expect(imported.error).toBeUndefined();
    expect(imported.data).toMatchObject({
      revision: 1,
      nodes: [{ name }],
      fileMoves: [{ path: name, nodeId: expect.any(String), outcome }],
    });
    expect(await readFile(path, 'utf8')).toBe(outcome === 'source-changed' ? later : original);
    await expect(
      callMcp(guarded, 'import_items', {
        expectedRevision: 0,
        items: [{ kind: 'file', path: name }],
      }),
    ).resolves.toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect((await snapshot()).board.revision).toBe(1);
  },
);

it('rejects a repeated file in the same batch before writing or removing any files', async () => {
  const name = '不能重复.md';
  await writeFile(join(imports.root, name), '# 一个原件');
  const before = await snapshot();
  const result = await callMcp(client, 'import_items', {
    expectedRevision: before.board.revision,
    items: [
      { kind: 'file', path: name },
      { kind: 'file', path: name },
    ],
  });
  expect(result.error).toMatchObject({
    code: 'VALIDATION_ERROR',
    message: expect.stringContaining('Item 2:'),
  });
  expect(await snapshot()).toEqual(before);
  expect(await readFile(join(imports.root, name), 'utf8')).toBe('# 一个原件');
});

it.each(['replace', 'sync'] as const)(
  'keeps Inbox originals if the board cannot confirm a commit at %s',
  async (failure) => {
    const data = await temporaryBoard(false);
    const name = '故障测试.md';
    const contents = '# 应保留的原文';
    await writeFile(join(imports.root, name), contents);
    const manifest = join(data.root, 'board.json');
    let editing = false;
    let mainReplaced = false;
    let main: BoardStore | undefined;
    try {
      main = await BoardStore.open(data.root, {
        init: true,
        disk: {
          ...diskOperations,
          async rename(from, to) {
            if (editing && to === manifest && failure === 'replace')
              throw new Error('Import board write failed');
            await diskOperations.rename(from, to);
            if (editing && to === manifest) mainReplaced = true;
          },
          async syncDirectory(directory) {
            if (mainReplaced && directory === data.root && failure === 'sync')
              throw new Error('Import board sync failed');
            await diskOperations.syncDirectory(directory);
          },
        },
      });
      const directory = await allowFileImports(imports.root, data.root);
      editing = true;
      await expect(
        main.importItems(
          { expectedRevision: 0, items: [{ kind: 'file', path: name }] },
          directory.read,
        ),
      ).rejects.toMatchObject({
        code: failure === 'replace' ? 'STORAGE_UNAVAILABLE' : 'COMMIT_UNCERTAIN',
      });
      expect(await readFile(join(imports.root, name), 'utf8')).toBe(contents);
      await main.close();
      main = await BoardStore.open(data.root);
      if (failure === 'sync') {
        const node = main.read().nodes[0]!;
        expect(await readFile(await main.managedPath(node.id), 'utf8')).toBe(contents);
      } else {
        expect(main.read().nodes).toEqual([]);
        expect(await readdir(join(data.root, 'files'))).toEqual([]);
      }
    } finally {
      await main?.close();
      await data.dispose();
    }
  },
);

it('preserves a named import as an attachment when a safe thumbnail cannot be produced', async () => {
  const path = '损坏图片.png';
  const bytes = fixturePng.subarray(0, 25);
  await writeFile(join(imports.root, path), bytes);
  const imported = await callMcp(client, 'import_items', {
    expectedRevision: 0,
    items: [{ kind: 'file', path }],
  });
  expect(imported.data).toMatchObject({
    revision: 1,
    nodes: [{ kind: 'file', name: path, bytes: bytes.length }],
  });
  const node = (await snapshot()).board.nodes.find((entry) => entry.kind === 'file');
  if (!node) throw new Error('Expected a raw attachment');
  const content = await app.inject({ url: `/api/v1/assets/${node.asset.id}`, headers: ui });
  expect(content.headers['content-disposition']).toBe('attachment');
  expect(content.rawPayload).toEqual(bytes);
});

it('moves a PDF larger than the ordinary attachment limit', async () => {
  const name = '大文件.pdf';
  const source = join(imports.root, name);
  const size = MAX_ATTACHMENT_BYTES + 1;
  const original = await open(source, 'wx');
  try {
    await original.write('%PDF-1.7');
    await original.truncate(size);
  } finally {
    await original.close();
  }
  const result = await callMcp(client, 'import_items', {
    expectedRevision: 0,
    items: [{ kind: 'file', path: name }],
  });
  expect(result.error).toBeUndefined();
  expect(result.data).toMatchObject({
    nodes: [{ kind: 'file', name, bytes: size }],
    fileMoves: [{ path: name, outcome: 'moved' }],
  });
  const node = store.read().nodes.at(-1)!;
  const managed = await open(await store.managedPath(node.id), 'r');
  try {
    const header = Buffer.alloc(8);
    await managed.read(header);
    expect(header.toString()).toBe('%PDF-1.7');
    expect((await managed.stat()).size).toBe(size);
  } finally {
    await managed.close();
  }
  await expect(readFile(source)).rejects.toMatchObject({ code: 'ENOENT' });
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
  expect((await callMcp(client, 'list_import_files')).data).toEqual({
    importDirectory: imports.root,
    exists: true,
    entries: [],
    nextAfter: null,
  });
  expect((await callMcp(client, 'list_import_files', { directory: 'missing' })).data).toEqual({
    importDirectory: imports.root,
    exists: false,
    entries: [],
    nextAfter: null,
  });
  expect(
    (
      await callMcp(client, 'import_items', {
        expectedRevision: 0,
        items: [{ kind: 'file', path: '../outside.txt' }],
      })
    ).error,
  ).toMatchObject({ code: 'VALIDATION_ERROR', message: expect.stringContaining(imports.root) });
  await mkdir(join(imports.root, 'a'));
  await writeFile(join(imports.root, 'a', 'nested.txt'), 'abc');
  await writeFile(join(imports.root, 'b.txt'), 'abcde');
  await symlink(folder.root, join(imports.root, 'elsewhere'), 'junction');
  expect((await callMcp(client, 'list_import_files', { limit: 1 })).data).toEqual({
    importDirectory: imports.root,
    exists: true,
    entries: [{ kind: 'directory', path: 'a' }],
    nextAfter: 'a',
  });
  expect((await callMcp(client, 'list_import_files', { limit: 1, after: 'a' })).data).toEqual({
    importDirectory: imports.root,
    exists: true,
    entries: [{ kind: 'file', path: 'b.txt', bytes: 5 }],
    nextAfter: null,
  });
  expect((await callMcp(client, 'list_import_files', { directory: 'a' })).data).toEqual({
    importDirectory: imports.root,
    exists: true,
    entries: [{ kind: 'file', path: 'a/nested.txt', bytes: 3 }],
    nextAfter: null,
  });
  expect(
    (await callMcp(client, 'list_import_files', { directory: 'elsewhere' })).error,
  ).toMatchObject({ code: 'VALIDATION_ERROR' });
});

it('refreshes imported links automatically and keeps Agent-provided titles in the existing MCP response', async () => {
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
      items: [
        { kind: 'link', url: 'https://example.org/' },
        { kind: 'link', url: 'https://example.org/saved', title: 'Agent 收藏标题' },
      ],
    });
    expect(imported.data).toMatchObject({
      revision: 1,
      nodes: [{ title: null }, { title: 'Agent 收藏标题' }],
    });
    expect(imported.data).not.toHaveProperty('nodes.1.titles');
    await expect
      .poll(async () => (await snapshot()).board.nodes.at(-1))
      .toMatchObject({
        kind: 'link',
        title: 'Agent 收藏标题',
        description: 'A public description',
        favicon: { ext: 'png' },
      });
    const agentBoard = (await snapshot()).board;
    expect(agentBoard.schemaVersion).toBe(1);
    expect(agentBoard.nodes.at(-2)).toMatchObject({ title: 'Public example' });
    expect(agentBoard.nodes.at(-1)).not.toHaveProperty('titles');
    expect(store.read().schemaVersion).toBe(9);
    expect(store.read().nodes.at(-1)).toMatchObject({
      titles: { custom: 'Agent 收藏标题', page: 'Public example' },
    });
  } finally {
    await worker.close();
  }
});

it('binds batch continuations to the connection and board version', async () => {
  const markdown = '中🧪'.repeat(1800);
  expect((await save(markdown)).statusCode).toBe(200);
  const args = { nodeIds: [demoNodeId], body: true };
  const first = await singleJson(client, 'get', args);
  expect(first).toMatchObject({
    total: 1,
    items: [{ offset: 0, more: true }],
    nextCursor: expect.any(String),
  });
  const next = { ...args, cursor: first.nextCursor };
  const second = await singleJson(client, 'get', next);
  expect(second).toMatchObject({ items: [{ offset: 3000, more: false }], nextCursor: null });
  const other = await testClient();
  expect((await other.callTool({ name: 'get', arguments: next })).isError).toBe(true);
  await store.updateMarkdown(demoNodeId, { expectedRevision: 1, markdown: '新版' });
  expect((await client.callTool({ name: 'get', arguments: next })).isError).toBe(true);
  expect(await singleJson(client, 'get', args)).toMatchObject({ items: [{ markdown: '新版' }] });
});
