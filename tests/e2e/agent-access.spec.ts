import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import {
  AGENT_ACCESS_PATH,
  ARRANGE_PATH,
  BOARD_HEADER,
  BOARD_MOVE_PATH,
  PERSISTENT_SHARES_PATH,
  BOARD_PATH,
  BOARDS_PATH,
  CREATE_LINK_PATH,
  CREATE_MARKDOWN_PATH,
  IssueAgentGrant,
  NODES_PATH,
  PAGE_COPY_SUFFIX,
  type CreateAgentGrant,
} from '../../shared/src/index.js';
import { connectMcp, launchMcp } from '../../server/test/mcp-client.js';
import { jsonMeasure } from '../../server/test/tokens/measure.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

type Peer = Awaited<ReturnType<typeof launchMcp>>;
const launcher = new URL('../../server/dist/mcp/main.js', import.meta.url);

async function tool(peer: Peer, name: string, args: Record<string, unknown> = {}) {
  return decodeTool(await peer.client.callTool({ name, arguments: args }));
}

function decodeTool(reply: Awaited<ReturnType<Peer['client']['callTool']>>) {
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

function organizeActions(page: Page) {
  return page
    .getByRole('group', { name: '画布工具栏' })
    .getByRole('button', { name: '整理', exact: true });
}

async function openShareManagement(page: Page) {
  await organizeActions(page).click();
  await page.getByRole('button', { name: /共享管理/ }).click();
}

test('attachment copies require a separate opt-in for each grant', async ({
  page,
  fixtureBoard,
}) => {
  const { origin, token } = fixtureBoard.app;
  await page.goto(origin);
  await connect(page, token);
  await page.getByRole('button', { name: '画布菜单' }).click();
  await page.getByRole('button', { name: '连接 Agent', exact: true }).click();
  await page.getByRole('button', { name: '授权与连接管理' }).click();
  const panel = page.getByRole('region', { name: '授权与连接管理' });
  const copies = panel.getByLabel('允许获取附件副本');
  const role = panel.getByLabel('权限档位');
  const summary = panel.getByRole('status');
  await expect(copies).not.toBeChecked();
  await role.selectOption('manage');
  await expect(panel.getByLabel('正文与图片内容')).toBeChecked();
  await expect(copies).not.toBeChecked();
  await copies.check();
  await role.selectOption('read');
  await expect(copies).toBeChecked();
  await expect(panel.getByLabel('正文与图片内容')).not.toBeChecked();
  await expect(panel.getByLabel('收件箱文件导入')).not.toBeChecked();
  await expect(summary).toContainText('无法收回 Agent 已读或自行复制的内容');
  const issueGrant = async (label: string) => {
    await panel.getByLabel('连接名称').fill(label);
    await panel.getByRole('button', { name: '生成授权配置' }).click();
    const row = panel.getByRole('listitem').filter({ hasText: label });
    await expect(row).toBeVisible();
    return row;
  };
  const allowed = await issueGrant('附件审阅');
  await expect(allowed).toContainText('附件副本');
  await expect(allowed).not.toContainText('正文与图片');
  await expect(allowed).not.toContainText('收件箱');
  await expect(copies).not.toBeChecked();
  await expect(summary).toContainText('不可获取附件副本');
  const ordinary = await issueGrant('普通审阅');
  await expect(ordinary).not.toContainText('附件副本');
});

test('main server reaps an issued attachment copy after an abrupt restart', async ({ request }) => {
  test.setTimeout(45_000);
  const data = await temporaryBoard(false);
  const inbox = await temporaryBoard(false);
  const peers: Peer[] = [];
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(data.root, { init: true, importRoot: inbox.root });
    const file = 'synthetic-items.csv';
    const csv = 'category,count\r\npens,5\r\n';
    await writeFile(join(inbox.root, file), csv);
    const headers = { Authorization: 'Bearer ' + app.token };
    const grant = await issue(request, app.origin, headers, {
      role: 'edit',
      zoneIds: null,
      unassigned: true,
      files: true,
      attachments: true,
    });
    const agent = await grantClient(data.root, grant.token);
    peers.push(agent);
    const imported = await tool(agent, 'import_items', {
      expectedRevision: 0,
      compact: true,
      items: [{ kind: 'file', path: file }],
    });
    const nodeId = (imported.data!.nodeIds as string[])[0]!;
    const response = await tool(agent, 'prepare_files', {
      expectedRevision: imported.data!.revision,
      nodeIds: [nodeId],
    });
    const [{ path, status }] = response.data!.items as [{ path: string; status: string }];
    expect(status).toBe('ready');
    expect(await readFile(path, 'utf8')).toBe(csv);
    const original = join(data.root, 'files', nodeId, file);
    expect(await readFile(original, 'utf8')).toBe(csv);
    await app.stop('SIGKILL');
    app = undefined;
    await expect(readFile(path, 'utf8')).resolves.toBe(csv);
    app = await startBoard(data.root, { importRoot: inbox.root });
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(original, 'utf8')).toBe(csv);
  } finally {
    await Promise.all(peers.map((peer) => peer.close()));
    await app?.stop();
    await inbox.dispose();
    await data.dispose();
  }
});

test('authorized Markdown creation survives restart and undoes separately from replacement', async ({
  request,
  page,
}) => {
  test.setTimeout(60000);
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const peers: Peer[] = [];
  try {
    app = await startBoard(folder.root, { init: true });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    const zone = { id: randomUUID(), title: '总结区', x: 0, y: 0, width: 800, height: 600 };
    expect(
      (
        await request.post(origin + ARRANGE_PATH, {
          headers,
          data: { expectedRevision: 0, moves: [], zoneOps: [{ op: 'upsert', zone }] },
        })
      ).ok(),
    ).toBe(true);
    const client = async (policy: Partial<CreateAgentGrant>) => {
      const grant = await issue(request, origin, headers, { zoneIds: [zone.id], ...policy });
      const peer = await grantClient(folder.root, grant.token);
      peers.push(peer);
      return peer;
    };
    const markdown = '# 中文总结 🌱\n\n```js\nconst 结果 = 42;\n```';
    const args = {
      expectedRevision: 1,
      id: randomUUID(),
      zoneId: zone.id,
      x: 125,
      y: 151,
      markdown,
    };
    for (const peer of [await client({ content: true }), await client({ role: 'edit' })]) {
      const reply = await tool(peer, 'create_markdown', args);
      expect(reply).toHaveProperty('error');
      expect(JSON.stringify(reply)).not.toContain('中文总结');
    }
    const edit = await client({ role: 'edit', content: true });
    for (const override of [{ zoneId: null, x: -500 }, { zoneId: randomUUID() }]) {
      expect(await tool(edit, 'create_markdown', { ...args, ...override })).toMatchObject({
        error: { code: 'AGENT_ACCESS_DENIED' },
      });
    }
    expect(await tool(edit, 'create_markdown', { ...args, x: 600 })).toMatchObject({
      error: { code: 'ZONE_NO_SPACE', message: expect.stringContaining('content area') },
    });
    expect(await tool(edit, 'revision')).toMatchObject({ data: { revision: 1 } });
    const created = await edit.client.callTool({ name: 'create_markdown', arguments: args });
    expect(created.content).toEqual([
      { type: 'text', text: JSON.stringify({ revision: 2, nodeId: args.id }) },
    ]);
    expect(created.structuredContent).toBeUndefined();
    expect(await tool(edit, 'create_markdown', args)).toMatchObject({
      error: { code: 'REVISION_CONFLICT' },
    });
    expect(await tool(edit, 'create_markdown', { ...args, expectedRevision: 2 })).toMatchObject({
      error: { code: 'ID_EXISTS' },
    });
    const nodeId = args.id;
    const body = { nodeId, body: true };
    expect(await tool(edit, 'get', body)).toMatchObject({
      data: { markdown, zoneId: zone.id, x: args.x, y: args.y },
    });
    const file = join(folder.root, 'files', nodeId, `便签-${nodeId.slice(0, 8)}.md`);
    expect(await readFile(file, 'utf8')).toBe(markdown);
    expect(
      await tool(edit, 'write_markdown', { nodeId, expectedRevision: 2, markdown: '更新总结' }),
    ).toEqual({ data: { revision: 3, changed: true } });
    await Promise.all(peers.splice(0).map((peer) => peer.close()));
    await app.stop();
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const note = page.locator('article.canvas-node-markdown');
    await expect(note).toHaveCount(1);
    await expect(note).toContainText('更新总结');
    await page.keyboard.press('Control+z');
    await expect(note).toContainText('中文总结');
    expect(await readFile(file, 'utf8')).toBe(markdown);
    const auth = { Authorization: `Bearer ${app.token}` };
    const path = app.origin + NODES_PATH + '/' + nodeId + '/markdown';
    expect(await (await request.get(path, { headers: auth })).json()).toMatchObject({ markdown });
    await page.keyboard.press('Control+z');
    await expect(note).toHaveCount(0);
    await page.keyboard.press('Control+y');
    await expect(note).toContainText('中文总结');
    const access = await issue(request, app.origin, auth, {
      role: 'edit',
      content: true,
      unassigned: true,
      zoneIds: [zone.id],
    });
    const next = await grantClient(folder.root, access.token);
    peers.push(next);
    expect(
      (
        await request.put(path, {
          headers: auth,
          data: { expectedRevision: 6, markdown: '用户私有改动' },
        })
      ).ok(),
    ).toBe(true);
    const stale = await tool(next, 'write_markdown', {
      nodeId,
      expectedRevision: 6,
      markdown: '过期覆盖',
    });
    expect(stale).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect(JSON.stringify(stale)).not.toContain('用户私有改动');
    expect(await tool(next, 'get', body)).toMatchObject({ data: { markdown: '用户私有改动' } });
    const existing = randomUUID();
    const directory = join(folder.root, 'files', existing);
    await mkdir(directory);
    const original = join(directory, `便签-${existing.slice(0, 8)}.md`);
    await writeFile(original, '保留原件');
    const collision = await tool(next, 'create_markdown', {
      ...args,
      id: existing,
      x: 460,
      expectedRevision: 7,
    });
    expect(await readFile(original, 'utf8')).toBe('保留原件');
    expect(collision).toMatchObject({ error: { code: 'ID_EXISTS' } });
    const outside = { ...args, id: randomUUID(), zoneId: null, expectedRevision: 7 };
    expect(await tool(next, 'create_markdown', outside)).toHaveProperty('error');
    expect(await tool(next, 'create_markdown', { ...outside, x: -500 })).toEqual({
      data: { revision: 8, nodeId: outside.id },
    });
    const overlap = { ...outside, id: randomUUID(), expectedRevision: 8, x: -500 };
    expect(await tool(next, 'create_markdown', overlap)).toEqual({
      data: { revision: 9, nodeId: overlap.id },
    });
    const persisted = JSON.parse(await readFile(join(folder.root, 'board.json'), 'utf8'));
    expect(persisted.nodes.slice(-2)).toMatchObject(
      [outside.id, overlap.id].map((id) => ({ id, x: -500, y: outside.y, zoneId: null })),
    );
  } finally {
    await Promise.allSettled(peers.map((peer) => peer.close()));
    await app?.stop();
    await folder.dispose();
  }
});

test('automatic placement does not grow into an unauthorized adjacent zone', async ({
  request,
}) => {
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Peer | undefined;
  try {
    app = await startBoard(fixture.root, { init: true });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    const zone = { id: randomUUID(), title: 'Summary', x: 0, y: 0, width: 400, height: 180 };
    const hidden = { ...zone, id: randomUUID(), title: 'Private neighbor', y: 240 };
    const note = randomUUID();
    const upsert = (value: typeof zone) => ({ op: 'upsert', zone: value });
    const post = async (path: string, data: object) => {
      const response = await request.post(origin + path, { headers, data });
      expect(response.ok(), await response.text()).toBe(true);
    };
    await post(ARRANGE_PATH, {
      expectedRevision: 0,
      zoneOps: [upsert(zone), upsert(hidden)],
      moves: [],
    });
    await post(CREATE_MARKDOWN_PATH, {
      expectedRevision: 1,
      id: note,
      name: 'summary.md',
      x: 500,
      y: 40,
      markdown: '# Summary',
    });
    const grant = await issue(request, origin, headers, {
      role: 'edit',
      content: true,
      zoneIds: [zone.id],
      unassigned: true,
    });
    agent = await grantClient(fixture.root, grant.token);
    const before = await readFile(join(fixture.root, 'board.json'), 'utf8');
    const move = { moves: [{ nodeId: note, placeInZone: zone.id }] };
    const rejected = await tool(agent, 'batch_arrange', { ...move, expectedRevision: 2 });
    expect(rejected).toMatchObject({ error: { code: 'ZONE_NO_SPACE' } });
    expect(JSON.stringify(rejected)).not.toContain(hidden.id);
    expect(JSON.stringify(rejected)).not.toContain(hidden.title);
    expect(await readFile(join(fixture.root, 'board.json'), 'utf8')).toBe(before);
    await post(ARRANGE_PATH, {
      expectedRevision: 2,
      zoneOps: [upsert({ ...hidden, y: 284 })],
      moves: [],
    });
    expect(await tool(agent, 'batch_arrange', { ...move, expectedRevision: 3 })).toMatchObject({
      data: { revision: 4, changed: true },
    });
    const after = JSON.parse(await readFile(join(fixture.root, 'board.json'), 'utf8'));
    expect(after.zones).toContainEqual({ ...zone, height: 284 });
    expect(after.zones).toContainEqual({ ...hidden, y: 284 });
    expect(after.nodes).toContainEqual(
      expect.objectContaining({ id: note, zoneId: zone.id, x: 16, y: 48 }),
    );
  } finally {
    await agent?.close();
    await app?.stop();
    await fixture.dispose();
  }
});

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
    const level = panel.getByLabel('权限档位');
    const content = panel.getByLabel('正文与图片内容');
    await expect(content).not.toBeChecked();
    await level.selectOption('manage');
    await expect(content).toBeChecked();
    await expect(panel.getByRole('status')).toContainText('可删除卡片');
    await panel.locator('form').screenshot({ path: 'test-results/access.png' });
    await level.selectOption('organize');
    await expect(content).not.toBeChecked();
    await level.selectOption('edit');
    await expect(content).toBeChecked();
    await content.uncheck();
    await level.selectOption('manage');
    await expect(content).not.toBeChecked();
    await expect(panel.getByRole('status')).toContainText('不能读写正文或新建便签');
    await level.selectOption('read');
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
    const tools = (await high.client.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('create_markdown');
    expect(tools).not.toContain('delete_node');
    expect(
      await tool(high, 'delete_node', { nodeId: sharedNote, expectedRevision: 6 }),
    ).toHaveProperty('error');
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
    expect((await peer.client.listTools()).tools.map((t) => t.name)).toContain('delete_node');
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

test('protects a saved page through the Windows browser UI and MCP stdio transfer', async ({
  page,
  request,
}) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let peer: Peer | undefined;
  try {
    app = await startBoard(folder.root, { init: true, offline: true });
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    const nodeId = randomUUID();
    const url = 'https://example.com/offline';
    const pagePath = `${NODES_PATH}/${nodeId}${PAGE_COPY_SUFFIX}`;
    const post = async (path: string, data: object) => {
      const result = await request.post(origin + path, { headers, data });
      expect(result.ok(), await result.text()).toBe(true);
      return result.json();
    };
    const { id: targetBoardId } = await post(BOARDS_PATH, { title: '资料副本' });
    await post(CREATE_LINK_PATH, { id: nodeId, expectedRevision: 0, url, x: 100, y: 100 });
    const saved = await post(pagePath, {
      action: 'upload',
      data: fixturePng.toString('base64'),
      version: null,
      expectedRevision: 1,
    });
    const sourceBefore = await readFile(join(folder.root, 'board.json'));
    const targetFile = join(folder.root, 'boards', targetBoardId, 'board.json');
    const targetBefore = await readFile(targetFile);
    await page.goto(origin);
    await connect(page, token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '移动到画布', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '移动到画布' });
    await expect(dialog).toContainText('网页链接的离线正文和截图不会随行');
    await dialog.getByRole('checkbox', { name: /example\.com/ }).check();
    await dialog.getByRole('button', { name: '预览落位' }).click();
    await expect(dialog.getByRole('alert')).toContainText('请保留源卡');
    expect(await readFile(targetFile)).toEqual(targetBefore);
    await dialog.getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '复制到画布', exact: true }).click();
    const copyDialog = page.getByRole('dialog', { name: '复制到画布' });
    await expect(copyDialog).toContainText('请保留源卡，以便继续访问');

    const grant = await issue(request, origin, headers, {
      role: 'manage',
      zoneIds: null,
      unassigned: true,
      content: true,
      targets: [targetBoardId],
    });
    peer = await grantClient(folder.root, grant.token);
    const selection = {
      targetBoardId,
      targetZoneId: null,
      nodeIds: [nodeId],
      sourceRevision: 1,
      sourceLayout: 'keep',
    };
    expect(await tool(peer, 'preview_transfer', selection)).toMatchObject({
      data: { targetRevision: 0 },
    });
    const input = {
      ...selection,
      targetRevision: 0,
      savedOnly: false,
      operationId: randomUUID(),
      mode: 'move',
    };
    const blocked = await peer.client.callTool({ name: 'transfer_cards', arguments: input });
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toEqual([
      { type: 'text', text: expect.stringContaining('MOVE_PAGE_COPY_BLOCKED') },
    ]);
    expect(jsonMeasure(blocked).tokens).toBeLessThan(80);
    expect(await readFile(targetFile)).toEqual(targetBefore);
    const copied = await tool(peer, 'transfer_cards', {
      ...input,
      operationId: randomUUID(),
      mode: 'copy',
    });
    expect(copied).toMatchObject({ data: { outcome: 'copied' } });
    const { mappings } = copied.data as { mappings: { targetNodeId: string }[] };
    const destination = await request.get(
      `${origin}${NODES_PATH}/${mappings[0]!.targetNodeId}${PAGE_COPY_SUFFIX}`,
      {
        headers: { ...headers, [BOARD_HEADER]: targetBoardId },
      },
    );
    expect(await destination.json()).toEqual({ source: url, version: null });
    expect(await readFile(join(folder.root, 'board.json'))).toEqual(sourceBefore);
    expect(await (await request.get(origin + pagePath, { headers })).json()).toEqual(saved);
    const catalog = await peer.client.listTools();
    const baselineLauncher = process.env.ATLASDESK_E2E_MCP_BASELINE;
    if (baselineLauncher) {
      const baseline = await launchMcp({
        command: process.execPath,
        args: [baselineLauncher, '--data-dir', folder.root, '--grant-token', grant.token],
      });
      try {
        expect(JSON.stringify(catalog)).toBe(JSON.stringify(await baseline.client.listTools()));
      } finally {
        await baseline.close();
      }
    }
    test.info().annotations.push({
      type: 'MCP o200k_base',
      description: JSON.stringify({
        catalog: jsonMeasure(catalog),
        blocked: jsonMeasure(blocked),
        baselineCompared: Boolean(baselineLauncher),
      }),
    });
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

test('an old-style window share still expires when its window changes boards', async ({
  page,
  request,
}) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const peers: Peer[] = [];
  try {
    app = await startBoard(folder.root, { init: true, offline: true });
    const { origin, token } = app;
    const noteId = randomUUID();
    const result = await request.post(origin + CREATE_MARKDOWN_PATH, {
      headers: { Authorization: 'Bearer ' + token },
      data: { id: noteId, expectedRevision: 0, x: 100, y: 160, markdown: '# 临时旧版资料' },
    });
    expect(result.ok()).toBe(true);
    for (const name of ['full', 'organize']) {
      peers.push(
        await launchMcp({
          command: process.execPath,
          args: [fileURLToPath(launcher), '--data-dir', folder.root, '--tool-set', name],
        }),
      );
    }
    const [legacy, other] = peers;
    await page.goto(origin);
    await connect(page, token);
    const card = page.locator('article.canvas-node-markdown').filter({ hasText: '临时旧版资料' });
    await expect(card).toBeVisible();
    const rect = (await card.boundingBox())!;
    await page.getByRole('button', { name: '框选', exact: true }).click();
    await page.mouse.move(rect.x - 8, rect.y - 8);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width + 8, rect.y + rect.height + 8, { steps: 5 });
    await page.mouse.up();
    await page.getByRole('button', { name: '共享选区' }).click();
    await page
      .getByRole('dialog', { name: '共享选区' })
      .getByRole('button', {
        name: /旧版完整连接.*临时在线/,
      })
      .click();
    await expect(page.getByRole('dialog', { name: '共享选区' })).not.toBeVisible();
    expect(await tool(legacy!, 'revision', { selection: true })).toEqual({
      data: { revision: 1, nodeIds: [noteId] },
    });
    expect(await tool(other!, 'revision', { selection: 'list' })).toMatchObject({
      data: { shares: [] },
    });
    await page.getByRole('button', { name: '新建画布' }).click();
    await page.getByRole('textbox', { name: '画布名称' }).fill('换板');
    await page.getByRole('button', { name: '创建画布', exact: true }).click();
    await expect
      .poll(() => tool(legacy!, 'revision', { selection: 'list' }))
      .toMatchObject({
        data: { shares: [] },
      });
    expect(await tool(legacy!, 'revision', { overview: true })).toMatchObject({
      data: { nodeCount: 1 },
    });
  } finally {
    await Promise.allSettled(peers.map((p) => p.close()));
    await app?.stop();
    await folder.dispose();
  }
});

test('shared notes survive cancelled draft, confirmed summary and undo', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let peer: Peer | undefined;
  try {
    app = await startBoard(folder.root, { init: true });
    const { origin, token } = app;
    const headers = { Authorization: 'Bearer ' + token };
    const sources = Array.from({ length: 15 }, (_, i) => ({
      id: randomUUID(),
      name: '观察' + i + '.md',
      x: 150 + 350 * (i % 5),
      y: 180 + 250 * Math.floor(i / 5),
      markdown: ['步行', '骑行', '公交'][i % 3] + '通勤 ' + (10 + i) + ' 分钟',
    }));
    for (const [expectedRevision, source] of sources.entries()) {
      const response = await request.post(origin + CREATE_MARKDOWN_PATH, {
        headers,
        data: { ...source, expectedRevision },
      });
      expect(response.ok(), await response.text()).toBe(true);
    }
    const manifest = () => readFile(join(folder.root, 'board.json'), 'utf8');
    const original = await manifest();
    const files = () =>
      Promise.all(sources.map((s) => readFile(join(folder.root, 'files', s.id, s.name), 'utf8')));
    const before = await files();
    const grant = await issue(request, origin, headers, {
      label: '通勤总结',
      role: 'edit',
      content: true,
      unassigned: true,
    });
    const client = await grantClient(folder.root, grant.token);
    peer = client;
    await page.setViewportSize({ width: 2400, height: 1100 });
    await page.goto(origin);
    await connect(page, token);
    const cards = page.locator('article.canvas-node-markdown');
    await expect(cards).toHaveCount(15);
    const bounds = (await page.getByRole('region', { name: '画布' }).boundingBox())!;
    await page.getByRole('button', { name: '框选', exact: true }).click();
    await page.mouse.move(bounds.x + 110, bounds.y + 150);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 1880, bounds.y + 930, { steps: 5 });
    await page.mouse.up();
    async function draft() {
      await page.getByRole('button', { name: '共享选区' }).click({ timeout: 3000 });
      await page
        .getByRole('dialog', { name: '共享选区' })
        .getByRole('button', { name: /通勤总结/ })
        .click();
      await organizeActions(page).click();
      await expect(page.getByText('已共享 15 张', { exact: false })).toBeVisible();
      await organizeActions(page).click();
      const { data } = await tool(client, 'revision', { selection: true });
      expect(data).toEqual({ revision: 15, nodeIds: sources.map((s) => s.id) });
      const lines = [];
      for (const nodeId of data!.nodeIds as string[]) {
        const reply = await tool(client, 'get', { nodeId, body: true, compact: true });
        lines.push(reply.data!.markdown);
      }
      expect(lines).toEqual(before);
      return { expectedRevision: data!.revision, markdown: '# 通勤总结\n\n' + lines.join('\n') };
    }
    const first = await draft();
    await openShareManagement(page);
    await page.getByRole('button', { name: '停止共享' }).click();
    await page
      .getByRole('dialog', { name: '共享管理' })
      .getByRole('button', { name: '关闭', exact: true })
      .click();
    expect(await manifest()).toBe(original);
    expect(await files()).toEqual(before);
    const confirmed = await draft();
    expect(confirmed).toEqual(first);
    const id = randomUUID();
    expect(
      await tool(client, 'create_markdown', { ...confirmed, id, x: 1950, y: 180, zoneId: null }),
    ).toEqual({ data: { revision: 16, nodeId: id } });
    await expect(cards).toHaveCount(16);
    const summary = cards.filter({ hasText: '通勤总结' });
    await expect(summary).toBeVisible();
    const created = JSON.parse(await manifest()) as { nodes: { id: string }[] };
    expect(created.nodes.find((n) => n.id === id)).toMatchObject({ x: 1950, y: 180, zoneId: null });
    expect(
      await readFile(join(folder.root, 'files', id, '便签-' + id.slice(0, 8) + '.md'), 'utf8'),
    ).toBe(confirmed.markdown);
    await page.keyboard.press('Control+z');
    await expect(cards).toHaveCount(15);
    await expect(summary).toHaveCount(0);
    const restored = JSON.parse(await manifest()) as { nodes: unknown[]; revision: number };
    expect(restored.revision).toBe(17);
    expect(await tool(client, 'revision', { selection: true })).toEqual({
      data: { revision: 17, nodeIds: sources.map((s) => s.id) },
    });
    expect(restored.nodes).toEqual((JSON.parse(original) as { nodes: unknown[] }).nodes);
    expect(await files()).toEqual(before);
  } finally {
    await peer?.close();
    await app?.stop();
    await folder.dispose();
  }
});

test('five then three shared notes stay live while editing and selecting', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const folder = await temporaryBoard(false);
  const app = await startBoard(folder.root, { init: true });
  const peers: Peer[] = [];
  try {
    const { origin, token } = app;
    const headers = { Authorization: 'Bearer ' + token };
    const ids = Array.from({ length: 8 }, () => randomUUID());
    for (const [i, id] of ids.entries()) {
      const data = {
        id,
        expectedRevision: i,
        x: 150 + 350 * (i % 5),
        y: i < 5 ? 180 : 460,
        markdown: '原文' + i,
      };
      const reply = await request.post(origin + CREATE_MARKDOWN_PATH, { headers, data });
      expect(reply.ok(), await reply.text()).toBe(true);
    }
    for (const label of ['甲组', '乙组']) {
      const auth = await issue(request, origin, headers, {
        label,
        role: 'edit',
        content: true,
        unassigned: true,
      });
      peers.push(await grantClient(folder.root, auth.token));
    }
    const a = peers[0]!,
      b = peers[1]!;
    const read = (selection: string | true) => tool(a, 'revision', { selection });
    async function measure(selection: string | true) {
      const params = { name: 'revision', arguments: { selection } };
      const response = await a.client.callTool(params);
      const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
      console.log(
        'share bytes',
        selection === true ? 'auto' : selection === 'list' ? 'list' : 'id',
        bytes(params),
        bytes(response),
      );
      expect(bytes(response)).toBeLessThan(500);
    }
    await measure(true);
    await page.setViewportSize({ width: 2100, height: 1050 });
    await page.goto(origin);
    await connect(page, token);
    const canvas = (await page.getByRole('region', { name: '画布' }).boundingBox())!;
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const manager = page.getByRole('button', { name: /共享管理/ });
    const toggle = button('框选');
    async function share(y: number, count: number) {
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
      await page.mouse.move(canvas.x + 110, canvas.y + y);
      await page.mouse.down();
      await page.mouse.move(canvas.x + 1830, canvas.y + y + 230, { steps: 6 });
      await page.mouse.up();
      await expect(page.getByRole('group', { name: '选区工具栏' })).toContainText(
        '已选 ' + count + ' 张',
      );
      await button('共享选区').click();
      const dialog = page.getByRole('dialog', { name: '共享选区' });
      if (count === 5) await dialog.screenshot({ path: 'test-results/share.png' });
      await dialog.getByLabel('共享名称').fill('资料');
      await dialog.getByRole('button', { name: /甲组/ }).click();
      await organizeActions(page).click();
      await expect(manager).toContainText('已共享 ' + count + ' 张');
      await organizeActions(page).click();
      await button('清空选区').click();
      if ((await toggle.getAttribute('aria-pressed')) === 'true') await toggle.click();
      await page.mouse.click(canvas.x + 1200, canvas.y + 770);
    }
    await share(145, 5);
    await measure(true);
    expect(await read(true)).toEqual({ data: { revision: 8, nodeIds: ids.slice(0, 5) } });
    await page
      .locator('article.canvas-node-markdown')
      .filter({ hasText: '原文0' })
      .dblclick({ position: { x: 100, y: 90 } });
    await button('分栏').click();
    await page.getByLabel('Markdown 原文').fill('用户最新正文');
    await button('保存便签').click();
    await expect(
      page.locator('article.canvas-node-markdown').filter({ hasText: '用户最新正文' }),
    ).toBeVisible();
    const moved = await page
      .locator('article.canvas-node-markdown')
      .filter({ hasText: '原文1' })
      .boundingBox();
    const x = moved!.x + 5,
      y = moved!.y + moved!.height - 5;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 25, y + 12, { steps: 5 });
    await page.mouse.up();
    await expect
      .poll(() => read(true))
      .toEqual({ data: { revision: 10, nodeIds: ids.slice(0, 5) } });
    await organizeActions(page).click();
    await manager.screenshot({ path: 'test-results/manager-button.png' });
    await organizeActions(page).click();
    await share(430, 3);
    await measure(true);
    await measure('list');
    const list = await read('list');
    expect(list.data).toMatchObject({
      shares: [
        { name: '资料', count: 5 },
        { name: '资料', count: 3 },
      ],
    });
    const [first, second] = (list.data!.shares as { id: string }[]).map((s) => s.id) as [
      string,
      string,
    ];
    await measure(first);
    const batch = await tool(a, 'get', { shareId: first, body: true });
    expect(batch.data).toMatchObject({
      total: 5,
      nextCursor: null,
      items: ids.slice(0, 5).map((id) => ({ id })),
    });
    expect((batch.data!.items as unknown[])[0]).toMatchObject({ markdown: '用户最新正文' });
    expect(await tool(b, 'get', { shareId: first })).toHaveProperty('error');
    expect(await read(first)).toEqual({ data: { revision: 10, nodeIds: ids.slice(0, 5) } });
    expect(await read(second)).toEqual({ data: { revision: 10, nodeIds: ids.slice(5) } });
    for (const i of [0, 5]) {
      expect(await tool(a, 'get', { nodeId: ids[i], body: true, compact: true })).toMatchObject({
        data: { markdown: i ? '原文5' : '用户最新正文' },
      });
    }
    expect(
      await tool(a, 'write_markdown', { expectedRevision: 8, nodeId: ids[0], markdown: '旧写' }),
    ).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect(await tool(b, 'revision', { selection: first })).toHaveProperty('error');
    expect(await tool(b, 'revision', { selection: 'list' })).toMatchObject({
      data: { shares: [] },
    });
    await openShareManagement(page);
    const dialog = page.getByRole('dialog', { name: '共享管理' });
    await dialog.getByLabel('共享名称').first().fill('已审阅');
    await button('保存名称').first().click();
    await expect
      .poll(() => read('list'))
      .toMatchObject({ data: { shares: [{ name: '已审阅' }, { name: '资料' }] } });
    await dialog.screenshot({ path: 'test-results/manage.png' });
    await button('定位到来源板').first().click();
    await expect(page.getByRole('group', { name: '选区工具栏' })).toContainText('已选 5 张');
    await openShareManagement(page);
    await button('停止共享').first().click();
    await expect.poll(() => read(first)).toHaveProperty('error');
    expect(await read(second)).toEqual({ data: { revision: 10, nodeIds: ids.slice(5) } });
    const removed = await request.delete(origin + NODES_PATH + '/' + ids[5], {
      headers,
      data: { expectedRevision: 10 },
    });
    expect(removed.ok(), await removed.text()).toBe(true);
    expect(await read(second)).toEqual({
      data: { revision: 11, nodeIds: ids.slice(6), available: 2, initial: 3 },
    });
    await button('刷新共享').click();
    await expect(dialog).toContainText('可用 2 / 原 3 张');
    await button('全部停止本画布授权共享').click();
    await expect.poll(() => read(second)).toHaveProperty('error');
    expect(await tool(a, 'get', { shareId: second })).toHaveProperty('error');
  } finally {
    await Promise.allSettled(peers.map((p) => p.close()));
    await app.stop();
    await folder.dispose();
  }
});

test('offline grants survive short STDIO sessions, board switches and a cold restart', async ({
  page,
  request,
}) => {
  test.setTimeout(100_000);
  const folder = await temporaryBoard(false);
  const peers: Peer[] = [];
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(folder.root, { init: true, offline: true });
    const rootAuth = { Authorization: 'Bearer ' + app.token };
    const boardRequest = await request.get(app.origin + BOARD_PATH, { headers: rootAuth });
    const { boardId: home } = await boardRequest.json();
    const post = async (path: string, data: object, headers = rootAuth) => {
      const response = await request.post(app!.origin + path, { headers, data });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json();
    };
    const { id: source } = await post(BOARDS_PATH, { title: '资料画布' });
    const { id: unused } = await post(BOARDS_PATH, { title: '未打开画布' });
    const sourceRoot = join(folder.root, 'boards', source);
    const author = { ...rootAuth, [BOARD_HEADER]: source };
    const zone = { id: randomUUID(), title: '工作区', x: 40, y: 60, width: 1050, height: 700 };
    await post(
      ARRANGE_PATH,
      { expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] },
      author,
    );
    const notes = [randomUUID(), randomUUID()];
    for (const [index, name] of ['资料一', '资料二'].entries()) {
      await post(
        CREATE_MARKDOWN_PATH,
        {
          id: notes[index],
          expectedRevision: index + 1,
          name: name + '.md',
          markdown: '# ' + name + '\n\n' + (index === 0 ? '样本 '.repeat(1300) : '第二份'),
          x: 96 + 430 * index,
          y: 165,
          zoneId: zone.id,
        },
        author,
      );
    }
    const scope = {
      label: '同名助手',
      role: 'edit',
      content: true,
      zoneIds: [zone.id],
      attachments: true,
    } as const;
    const a = await issue(request, app.origin, author, { ...scope, zoneIds: [zone.id] });
    const b = await issue(request, app.origin, author, { ...scope, zoneIds: [zone.id] });
    const homeGrant = await issue(request, app.origin, rootAuth, {
      label: '同名助手',
      unassigned: true,
    });
    const peer = async (root: string, token: string) => {
      const handle = await grantClient(root, token);
      peers.push(handle);
      return handle;
    };
    const once = async <T>(action: (client: Peer) => Promise<T>) => {
      const client = await peer(sourceRoot, a.token);
      try {
        return await action(client);
      } finally {
        await client.close();
        peers.splice(peers.indexOf(client), 1);
      }
    };

    await page.setViewportSize({ width: 1440, height: 920 });
    await page.goto(app.origin);
    await connect(page, app.token);
    const picker = page.getByRole('combobox', { name: '画布', exact: true });
    await picker.selectOption(source);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    for (const [index, title] of ['资料一', '资料二'].entries()) {
      const card = page.locator('article.canvas-node-markdown').filter({
        has: page.getByRole('heading', { name: title, exact: true }),
      });
      await expect(card).toBeVisible();
      const rect = (await card.boundingBox())!;
      if ((await button('框选').getAttribute('aria-pressed')) !== 'true')
        await button('框选').click();
      await page.mouse.move(rect.x - 8, rect.y - 8);
      await page.mouse.down();
      await page.mouse.move(rect.x + rect.width + 8, rect.y + rect.height + 8, { steps: 5 });
      await page.mouse.up();
      await expect(page.getByRole('group', { name: '选区工具栏' })).toContainText('已选 1 张');
      await button('共享选区').click();
      const share = page.getByRole('dialog', { name: '共享选区' });
      await share.getByLabel('共享名称').fill('持久共享 ' + (index + 1));
      const offline = share.getByRole('button', {
        name: new RegExp(a.grant.id.slice(0, 8) + '.*离线'),
      });
      await expect(offline).toBeVisible({ timeout: 2500 });
      await offline.click();
      await expect(share).not.toBeVisible();
      await button('清空选区').click();
    }
    await picker.selectOption(home);
    await button('新建便签').click();
    await button('源码').click();
    await page.getByRole('textbox', { name: 'Markdown 原文' }).fill('# 用户继续工作');
    await button('保存便签').click();
    await expect(page.getByRole('heading', { name: '用户继续工作' })).toBeVisible();
    const homeBefore = await readFile(join(folder.root, 'board.json'));

    const measure: Record<string, unknown> = {};
    const listed = await once(async (client) => {
      const tools = await client.client.listTools();
      measure.catalog = jsonMeasure(tools);
      expect(jsonMeasure(tools).tokens).toBeLessThanOrEqual(5500);
      const args = { selection: 'list' };
      const response = await client.client.callTool({ name: 'revision', arguments: args });
      measure.list = [jsonMeasure({ name: 'revision', arguments: args }), jsonMeasure(response)];
      return decodeTool(response).data!;
    });
    const found = listed.shares as { id: string; name: string; count: number }[];
    expect(found).toMatchObject([
      { name: '持久共享 1', count: 1 },
      { name: '持久共享 2', count: 1 },
    ]);
    const [first, second] = found.map((share) => share.id);
    expect(
      (
        await request.get(app.origin + PERSISTENT_SHARES_PATH, {
          headers: { Authorization: 'Bearer ' + a.token },
        })
      ).status(),
    ).toBe(401);
    const getArgs = { shareId: first!, body: true };
    const read = await once(async (client) => {
      const response = await client.client.callTool({ name: 'get', arguments: getArgs });
      measure.read = [jsonMeasure({ name: 'get', arguments: getArgs }), jsonMeasure(response)];
      return decodeTool(response).data!;
    });
    expect(read).toMatchObject({
      total: 1,
      items: [{ id: notes[0] }],
      nextCursor: expect.any(String),
    });
    const other = await peer(sourceRoot, b.token);
    expect(await tool(other, 'revision', { selection: 'list' })).toMatchObject({
      data: { shares: [] },
    });
    expect(await tool(other, 'get', { shareId: first! })).toHaveProperty('error');
    const wrongBoard = await peer(folder.root, homeGrant.token);
    expect(await tool(wrongBoard, 'get', { shareId: first! })).toHaveProperty('error');
    const continuous = await peer(sourceRoot, a.token);
    expect(await tool(continuous, 'get', { ...getArgs, cursor: read.nextCursor })).toHaveProperty(
      'error',
    );
    const resultId = randomUUID();
    await once(async (client) => {
      expect(
        await tool(client, 'create_markdown', {
          id: resultId,
          zoneId: zone.id,
          expectedRevision: read.revision,
          x: 100,
          y: 470,
          markdown: '# 写回资料画布',
        }),
      ).toMatchObject({ data: { nodeId: resultId } });
    });
    expect(await readFile(join(folder.root, 'board.json'))).toEqual(homeBefore);
    const sourceState = JSON.parse(await readFile(join(sourceRoot, 'board.json'), 'utf8'));
    expect(sourceState.nodes).toContainEqual(
      expect.objectContaining({ id: resultId, zoneId: zone.id }),
    );
    expect(await tool(continuous, 'get', { shareId: second! })).toMatchObject({
      data: { items: [{ id: notes[1] }] },
    });
    await page.reload();
    await connect(page, app.token);
    await expect(picker).toHaveValue(home);
    await openShareManagement(page);
    const manager = page.getByRole('dialog', { name: '共享管理' });
    const sourceGroup = manager.getByRole('region', { name: '资料画布' });
    await expect(sourceGroup.getByRole('textbox', { name: '共享名称' })).toHaveCount(2);
    await sourceGroup.getByRole('textbox', { name: '共享名称' }).last().fill('资料二改名');
    await sourceGroup.getByRole('button', { name: '保存名称' }).last().click();
    await expect
      .poll(async () => (await tool(continuous, 'revision', { selection: 'list' })).data)
      .toMatchObject({ shares: [{ id: first }, { id: second, name: '资料二改名' }] });
    await Promise.all(peers.splice(0).map((client) => client.close()));
    const context = page.context();
    await page.close();
    const port = Number(new URL(app.origin).port);
    await app.stop();
    app = await startBoard(folder.root, { offline: true, port });
    await expect(
      readFile(join(folder.root, 'boards', unused, '.atlasdesk.lock', 'mcp.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    const baselineLauncher = process.env.ATLASDESK_E2E_MCP_BASELINE;
    const resumed = baselineLauncher
      ? await launchMcp({
          command: process.execPath,
          args: [baselineLauncher, '--data-dir', sourceRoot, '--grant-token', a.token],
        })
      : await grantClient(sourceRoot, a.token);
    try {
      expect(await tool(resumed, 'revision', { selection: 'list' })).toMatchObject({
        data: {
          shares: [
            { id: first, count: 1 },
            { id: second, name: '资料二改名', count: 1 },
          ],
        },
      });
    } finally {
      await resumed.close();
    }
    const live = await peer(sourceRoot, a.token);
    const ownCursor = (await tool(live, 'get', getArgs)).data!.nextCursor;
    expect(ownCursor).toEqual(expect.any(String));
    const restoredPage = await context.newPage();
    await restoredPage.goto(app.origin);
    await connect(restoredPage, app.token);
    const restoredPicker = restoredPage.getByRole('combobox', { name: '画布', exact: true });
    await expect(restoredPicker).toHaveValue(home);
    await openShareManagement(restoredPage);
    const restoredGroup = restoredPage
      .getByRole('dialog', { name: '共享管理' })
      .getByRole('region', { name: '资料画布' });
    await expect(restoredGroup.getByRole('textbox', { name: '共享名称' })).toHaveCount(2);
    await restoredGroup.getByRole('button', { name: '停止共享' }).first().click();
    await expect(restoredGroup.getByRole('textbox', { name: '共享名称' })).toHaveCount(1);
    expect(await tool(live, 'get', { ...getArgs, cursor: ownCursor })).toHaveProperty('error');
    expect(await tool(live, 'get', { nodeId: notes[0]! })).toHaveProperty('data');
    expect(await tool(live, 'get', { shareId: second! })).toMatchObject({ data: { total: 1 } });
    await restoredGroup.getByRole('button', { name: '管理来源板授权' }).click();
    await expect(restoredPicker).toHaveValue(source);
    await expect(restoredPage.getByRole('region', { name: '授权与连接管理' })).toBeVisible();
    const restoredHeaders = { Authorization: 'Bearer ' + app.token, [BOARD_HEADER]: source };
    const move = {
      operationId: randomUUID(),
      sourceRevision: sourceState.revision,
      targetRevision: 0,
      targetBoardId: unused,
      targetZoneId: null,
      nodeIds: [notes[1]],
      sourceLayout: 'keep',
      savedOnly: false,
    };
    const staged = await post(BOARD_MOVE_PATH, move, restoredHeaders);
    expect(staged.outcome).toBe('target-saved');
    const moved = await post(
      BOARD_MOVE_PATH + '/finish',
      { request: move, disposition: 'move' },
      restoredHeaders,
    );
    expect(moved.outcome).toBe('moved');
    expect(await tool(live, 'get', { shareId: second! })).toMatchObject({
      data: { items: [], total: 0, initial: 1 },
    });
    expect(await tool(live, 'get', { nodeId: staged.mappings[0].targetNodeId })).toHaveProperty(
      'error',
    );
    const revoke = await request.delete(app.origin + AGENT_ACCESS_PATH + '/' + a.grant.id, {
      headers: { Authorization: 'Bearer ' + app.token, [BOARD_HEADER]: source },
    });
    expect(revoke.ok()).toBe(true);
    expect(await tool(live, 'get', { shareId: second! })).toMatchObject({
      error: { code: 'AGENT_ACCESS_DENIED' },
    });
    await expect(grantClient(sourceRoot, a.token)).rejects.toThrow();
    test
      .info()
      .annotations.push({ type: 'MCP o200k_base #100-07a', description: JSON.stringify(measure) });
  } finally {
    await Promise.allSettled(peers.map((client) => client.close()));
    await app?.stop();
    await folder.dispose();
  }
});
