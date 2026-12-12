import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext } from '@playwright/test';
import {
  AGENT_ACCESS_PATH,
  ARRANGE_PATH,
  BOARD_HEADER,
  BOARD_PATH,
  BOARDS_PATH,
  CREATE_LINK_PATH,
  CREATE_MARKDOWN_PATH,
  IssueAgentGrant,
  NODES_PATH,
  type CreateAgentGrant,
} from '../../shared/src/index.js';
import { connectMcp, launchMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

type Peer = Awaited<ReturnType<typeof launchMcp>>;
const launcher = new URL('../../server/dist/mcp/main.js', import.meta.url);

async function tool(peer: Peer, name: string, args: Record<string, unknown> = {}) {
  const reply = await peer.client.callTool({ name, arguments: args });
  if (!Array.isArray(reply.content) || !reply.content[0] || reply.content[0].type !== 'text')
    throw new Error('Expected MCP text response');
  const { text } = reply.content[0];
  if (reply.isError) {
    try {
      return { error: JSON.parse(text) as unknown };
    } catch {
      return { error: text };
    }
  }
  return { data: JSON.parse(text) as Record<string, unknown> };
}

const seedGrant: CreateAgentGrant = {
  label: '受限客户端',
  role: 'read',
  zoneIds: [],
  unassigned: false,
  content: false,
  files: false,
  targets: [],
  minutes: 60,
};

async function issue(
  request: APIRequestContext,
  origin: string,
  headers: Record<string, string>,
  policy: Partial<CreateAgentGrant>,
) {
  const response = await request.post(origin + AGENT_ACCESS_PATH, {
    headers,
    data: { ...seedGrant, ...policy },
  });
  expect(response.status(), await response.text()).toBe(201);
  return IssueAgentGrant.parse(await response.json());
}

async function grantClient(root: string, token: string) {
  return launchMcp({
    command: process.execPath,
    args: [fileURLToPath(launcher), '--data-dir', root, '--grant-token', token],
  });
}

test('two live MCP clients see only authorized objects and cannot reuse cursors or revoked access', async ({
  request,
  page,
}) => {
  test.setTimeout(60_000);
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const peers: Peer[] = [];
  try {
    app = await startBoard(folder.root, { init: true });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    const call = async (path: string, data: object) => {
      const response = await request.post(origin + path, { headers, data });
      expect(response.ok(), await response.text()).toBe(true);
    };
    const visible = {
      id: randomUUID(),
      title: '可见资料区',
      x: 100,
      y: 100,
      width: 800,
      height: 700,
    };
    const hidden = { ...visible, id: randomUUID(), x: 1300, title: '内部项目名称' };
    await call(ARRANGE_PATH, {
      expectedRevision: 0,
      zoneOps: [visible, hidden].map((zone) => ({ op: 'upsert', zone })),
      moves: [],
    });
    const sharedNote = randomUUID();
    const privateNote = randomUUID();
    const secretLink = randomUUID();
    await call(CREATE_MARKDOWN_PATH, {
      expectedRevision: 1,
      id: sharedNote,
      zoneId: visible.id,
      x: 140,
      y: 150,
      name: '公开便签.md',
      markdown: '# 公开的正文\n\n这段原文仍受正文开关保护。',
    });
    await call(CREATE_MARKDOWN_PATH, {
      expectedRevision: 2,
      id: privateNote,
      zoneId: hidden.id,
      x: 1340,
      y: 140,
      name: '私密文件名.md',
      markdown: '未授权的私密正文',
    });
    const sharedLink = randomUUID();
    await call(CREATE_LINK_PATH, {
      expectedRevision: 3,
      id: sharedLink,
      zoneId: visible.id,
      x: 150,
      y: 420,
      title: '公开网页',
      url: 'https://example.test/public',
    });
    await call(CREATE_LINK_PATH, {
      expectedRevision: 4,
      id: secretLink,
      zoneId: hidden.id,
      x: 1350,
      y: 420,
      title: '隐藏的已删网页',
      url: 'https://example.test/private',
    });
    expect(
      (
        await request.delete(`${origin}${NODES_PATH}/${secretLink}`, {
          headers,
          data: { expectedRevision: 5 },
        })
      ).ok(),
    ).toBe(true);
    expect((await request.get(origin + AGENT_ACCESS_PATH)).status()).toBe(401);
    await page.goto(origin);
    await connect(page, token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '连接 Agent', exact: true }).click();
    await page.getByRole('button', { name: '授权与连接管理' }).click();
    const panel = page.getByRole('region', { name: '授权与连接管理' });
    await panel.getByLabel('连接名称').fill('审阅连接');
    await panel.getByRole('checkbox', { name: '所有分区' }).uncheck();
    await panel.getByRole('checkbox', { name: visible.title }).check();
    await panel.getByRole('checkbox', { name: '未分区的卡片' }).uncheck();
    await panel.getByRole('button', { name: '生成授权配置' }).click();
    const configField = panel.getByRole('textbox', { name: '授权 MCP 配置' });
    await expect(configField).toBeVisible();
    const config = JSON.parse(await configField.inputValue()) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const low = await launchMcp(Object.values(config.mcpServers)[0]!);
    peers.push(low);
    const edit = await issue(request, origin, headers, {
      label: '编辑连接',
      role: 'edit',
      zoneIds: [visible.id],
      content: true,
    });
    const high = await grantClient(folder.root, edit.token);
    peers.push(high);
    const response = await request.get(origin + AGENT_ACCESS_PATH, { headers });
    expect(await response.text()).not.toContain(edit.token);
    await expect(panel.getByRole('listitem').filter({ hasText: '编辑连接' }).last()).toBeVisible();

    const discovery = (await low.client.listTools()).tools.map(({ name }) => name);
    expect(discovery).toContain('get');
    expect(discovery).not.toContain('delete_node');
    expect(discovery).not.toContain('update_node');
    const recommendation = { expectedRevision: 6, suggestTags: ['待核对'] };
    expect(
      await tool(low, 'update_node', { ...recommendation, nodeId: sharedNote }),
    ).toHaveProperty('error');
    expect(
      await tool(high, 'update_node', { ...recommendation, nodeId: privateNote }),
    ).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(
      await tool(high, 'update_node', { ...recommendation, nodeId: sharedNote }),
    ).toMatchObject({ data: { revision: 6, proposed: 1, changed: false } });
    expect(discovery).not.toContain('write_markdown');
    expect(discovery).not.toContain('read_markdown');
    expect(discovery).not.toContain('list_import_files');
    expect(
      await tool(low, 'delete_node', { nodeId: sharedNote, expectedRevision: 6 }),
    ).toHaveProperty('error');
    expect(await tool(low, 'revision', { zones: true })).toMatchObject({
      data: {
        nodeCount: 2,
        zoneCount: 1,
        zones: [{ id: visible.id, title: visible.title, count: 2 }],
      },
    });
    expect(await tool(high, 'search', { query: '私密', fullText: true })).toMatchObject({
      data: { total: 0, items: [] },
    });
    expect(await tool(high, 'search', { query: '正文开关', fullText: true })).toMatchObject({
      data: { total: 1, items: [{ id: sharedNote }] },
    });
    expect(await tool(low, 'search', { query: '正文开关', fullText: true })).toMatchObject({
      error: { code: 'AGENT_ACCESS_DENIED' },
    });
    expect(await tool(low, 'search', { query: '私密', countOnly: true })).toMatchObject({
      data: { total: 0 },
    });
    expect(await tool(low, 'get', { nodeId: privateNote })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    expect(await tool(low, 'get', { nodeId: sharedNote, body: true })).toMatchObject({
      error: { code: 'AGENT_ACCESS_DENIED' },
    });
    expect(await tool(high, 'get', { nodeId: sharedNote, body: true })).toMatchObject({
      data: { markdown: expect.stringContaining('正文开关') },
    });
    const snapshot = await tool(low, 'snapshot', { includeSummaries: true });
    expect(snapshot).toMatchObject({ data: { markdownSummaries: [] } });
    expect(JSON.stringify(snapshot)).not.toContain(privateNote);
    expect(JSON.stringify(snapshot)).not.toContain(hidden.title);
    const changes = await tool(low, 'changes_since', { since: 0 });
    expect(changes).toMatchObject({ data: { total: 3, historyAvailable: true } });
    expect(JSON.stringify(changes)).not.toContain(secretLink);
    expect(JSON.stringify(changes)).not.toContain(privateNote);
    expect(await tool(low, 'check_overlap', { zoneId: hidden.id })).toMatchObject({
      error: { code: 'NOT_FOUND' },
    });
    const page1 = await tool(high, 'list', { compact: true, limit: 1 });
    const cursor = page1.data?.nextCursor;
    expect(typeof cursor).toBe('string');
    expect(await tool(high, 'list', { compact: true, limit: 1, cursor })).toMatchObject({
      data: { total: 2 },
    });
    expect(await tool(low, 'list', { compact: true, limit: 1, cursor })).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    });
    const notePage = await tool(high, 'read_markdown', { nodeId: sharedNote, limit: 1 });
    const noteCursor = notePage.data?.nextCursor;
    expect(typeof noteCursor).toBe('string');
    expect(
      await tool(high, 'read_markdown', { nodeId: sharedNote, limit: 1, cursor: noteCursor }),
    ).toHaveProperty('data');
    const parallel = await grantClient(folder.root, edit.token);
    peers.push(parallel);
    expect(
      await tool(parallel, 'read_markdown', { nodeId: sharedNote, limit: 1, cursor: noteCursor }),
    ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    expect(
      await tool(high, 'write_markdown', {
        nodeId: privateNote,
        expectedRevision: 6,
        markdown: '不能写入',
      }),
    ).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(
      await tool(high, 'batch_arrange', {
        expectedRevision: 6,
        moves: [{ nodeId: sharedNote, x: 1420, y: 160, zoneId: hidden.id }],
      }),
    ).toHaveProperty('error');
    expect(
      await tool(high, 'write_markdown', {
        nodeId: sharedNote,
        expectedRevision: 6,
        markdown: '获准更新的正文',
      }),
    ).toMatchObject({ data: { revision: 7 } });
    await expect(
      panel
        .getByRole('listitem')
        .filter({ hasText: '编辑连接' })
        .first()
        .getByRole('button', { name: '撤销授权' }),
    ).toBeEnabled();
    await panel
      .getByRole('listitem')
      .filter({ hasText: '编辑连接' })
      .first()
      .getByRole('button', { name: '撤销授权' })
      .click();
    await expect(panel.getByRole('listitem').filter({ hasText: '编辑连接' })).toHaveCount(0);
    expect(await tool(high, 'get', { nodeId: sharedNote })).toMatchObject({
      error: { code: 'AGENT_ACCESS_DENIED' },
    });
    const arrange = await issue(request, origin, headers, {
      role: 'organize',
      zoneIds: [visible.id],
    });
    const organizer = await grantClient(folder.root, arrange.token);
    peers.push(organizer);
    expect((await organizer.client.listTools()).tools.map(({ name }) => name)).not.toContain(
      'delete_node',
    );
    expect(
      await tool(organizer, 'batch_arrange', {
        expectedRevision: 7,
        moves: [{ nodeId: sharedNote, x: 160, y: 185, zoneId: visible.id }],
      }),
    ).toMatchObject({ data: { revision: 8 } });

    const scoped = await issue(request, origin, headers, {
      label: '仅散卡',
      role: 'edit',
      unassigned: true,
      zoneIds: [],
    });
    const importer = await grantClient(folder.root, scoped.token);
    peers.push(importer);
    const links = [
      'HTTPS://EXAMPLE.test:443/public',
      'https://example.test/public',
      'https://example.test/public?x=1',
      'https://example.test/public#view',
      'https://example.test/other',
      'file:///bad',
    ].map((url) => ({ kind: 'link', url }));
    const batch = { items: links, duplicates: 'skip', expectedRevision: 8, compact: true };
    expect(await tool(importer, 'import_items', batch)).toMatchObject({
      data: {
        revision: 9,
        added: 4,
        skipped: 1,
        failed: 1,
        skippedIndices: [1],
        failedIndices: [5],
      },
    });
    expect(await tool(importer, 'import_items', { ...batch, expectedRevision: 9 })).toMatchObject({
      data: { revision: 9, changed: false, added: 0, skipped: 5, failed: 1 },
    });
    expect(
      await tool(importer, 'import_items', { ...batch, expectedRevision: 9, duplicates: 'keep' }),
    ).toMatchObject({ data: { revision: 10, added: 5, skipped: 0, failed: 1 } });
    const note = '个人收藏理由';
    const responseNote = await request.put(origin + NODES_PATH + '/' + sharedLink + '/link-title', {
      headers,
      data: { expectedRevision: 10, personalDescription: note },
    });
    expect(responseNote.ok()).toBe(true);
    const limited = await tool(organizer, 'get', { nodeId: sharedLink });
    expect(limited).toMatchObject({ data: { id: sharedLink } });
    expect(JSON.stringify(limited)).not.toContain(note);
    const old = await connectMcp(folder.root);
    peers.push(old);
    expect(await tool(old, 'get', { nodeId: sharedLink })).toMatchObject({
      data: { personalDescription: note },
    });
    expect(await tool(old, 'search', { fullText: true, query: note })).toMatchObject({
      data: { total: 1, items: [{ id: sharedLink }] },
    });
    expect(JSON.stringify(await tool(old, 'snapshot', {}))).not.toContain(note);
    expect((await old.client.listTools()).tools).toHaveLength(18);
    const legacy = panel.getByRole('checkbox', { name: '允许旧版连接' });
    await legacy.click();
    await expect(legacy).not.toBeChecked();
    expect(await tool(old, 'revision')).toMatchObject({ error: { code: 'AGENT_ACCESS_DENIED' } });
    await legacy.click();
    await expect(legacy).toBeChecked();
    expect(await tool(old, 'revision')).toMatchObject({ error: { code: 'AGENT_ACCESS_DENIED' } });
  } finally {
    await Promise.allSettled(peers.map((peer) => peer.close()));
    await app?.stop();
    await folder.dispose();
  }
});

test('only an explicitly listed destination accepts Agent cross-board moves', async ({
  request,
}) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let peer: Peer | undefined;
  try {
    app = await startBoard(folder.root, { init: true });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    async function board(title: string) {
      const response = await request.post(origin + BOARDS_PATH, { headers, data: { title } });
      expect(response.ok()).toBe(true);
      return (await response.json()).id as string;
    }
    const destination = await board('明确授权的目标');
    const denied = await board('其他画布');
    const note = randomUUID();
    expect(
      (
        await request.post(origin + CREATE_MARKDOWN_PATH, {
          headers,
          data: {
            id: note,
            expectedRevision: 0,
            name: '可移动.md',
            x: 160,
            y: 150,
            markdown: '跨画布保持原文',
          },
        })
      ).ok(),
    ).toBe(true);
    const grant = await issue(request, origin, headers, {
      label: '转移连接',
      role: 'manage',
      zoneIds: null,
      unassigned: true,
      content: true,
      targets: [destination],
    });
    peer = await grantClient(folder.root, grant.token);
    const selection = {
      targetBoardId: destination,
      targetZoneId: null,
      nodeIds: [note],
      sourceRevision: 1,
      sourceLayout: 'keep',
    };
    expect(
      await tool(peer, 'preview_transfer', { ...selection, targetBoardId: denied }),
    ).toMatchObject({ error: { code: 'AGENT_ACCESS_DENIED' } });
    expect(await tool(peer, 'preview_transfer', selection)).toMatchObject({
      data: { targetRevision: 0 },
    });
    const moved = await tool(peer, 'transfer_cards', {
      ...selection,
      targetRevision: 0,
      operationId: randomUUID(),
      savedOnly: false,
      mode: 'move',
    });
    expect(moved).toMatchObject({ data: { outcome: 'moved', targetBoardId: destination } });
    const { mappings } = moved.data as { mappings: { targetNodeId: string }[] };
    const result = await request.get(
      `${origin}${NODES_PATH}/${mappings[0]!.targetNodeId}/markdown`,
      {
        headers: { ...headers, [BOARD_HEADER]: destination },
      },
    );
    expect(await result.json()).toMatchObject({ markdown: '跨画布保持原文' });
    const original = await request.get(origin + BOARD_PATH, { headers });
    expect((await original.json()).nodes).toEqual([]);
    expect(
      await request
        .get(origin + AGENT_ACCESS_PATH, { headers: { ...headers, [BOARD_HEADER]: destination } })
        .then((response) => response.ok()),
    ).toBe(true);
    expect(await tool(peer, 'revision', { overview: true })).toMatchObject({
      data: { nodeCount: 0 },
    });
    await expect(
      grantClient(join(folder.root, 'boards', destination), grant.token),
    ).rejects.toThrow();
  } finally {
    await peer?.close();
    await app?.stop();
    await folder.dispose();
  }
});

test('the Inbox switch controls both file discovery and direct import', async ({ request }) => {
  const folder = await temporaryBoard(false);
  const inbox = await temporaryBoard(false);
  const peers: Peer[] = [];
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const name = '隔离收件箱.txt';
    const path = join(inbox.root, name);
    await writeFile(path, '合成文本');
    app = await startBoard(folder.root, { init: true, importRoot: inbox.root });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    const policy = { role: 'edit', zoneIds: null, unassigned: true } as const;
    const limited = await issue(request, origin, headers, policy);
    const permitted = await issue(request, origin, headers, { ...policy, files: true });
    const low = await grantClient(folder.root, limited.token);
    peers.push(low);
    const high = await grantClient(folder.root, permitted.token);
    peers.push(high);
    const input = { expectedRevision: 0, compact: true, items: [{ kind: 'file', path: name }] };
    expect(await tool(low, 'list_import_files', { compact: true })).toHaveProperty('error');
    expect(await tool(low, 'import_items', input)).toMatchObject({
      error: { code: 'AGENT_ACCESS_DENIED' },
    });
    expect(await readFile(path, 'utf8')).toBe('合成文本');
    expect(await tool(low, 'revision')).toMatchObject({ data: { revision: 0 } });
    expect(await tool(high, 'list_import_files', { compact: true })).toMatchObject({
      data: { entries: [{ path: name }] },
    });
    expect(await tool(high, 'import_items', input)).toMatchObject({
      data: { revision: 1, fileMoves: [{ outcome: 'moved' }] },
    });
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await Promise.allSettled(peers.map((peer) => peer.close()));
    await app?.stop();
    await Promise.all([folder.dispose(), inbox.dispose()]);
  }
});
