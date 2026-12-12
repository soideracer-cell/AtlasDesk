import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect } from '@playwright/test';
import {
  AGENT_DIAGNOSTICS_PATH,
  AgentSetup,
  BoardState,
  type AgentDiagnosticReport,
} from '../../shared/src/index.js';
import { endpointPath, readConnection } from '../../server/src/mcp/connection.js';
import { connectMcp, launchMcp } from '../../server/test/mcp-client.js';
import { demoNodeId, temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

const zone = {
  id: '123e4567-e89b-42d3-a456-426614174094',
  title: '本周任务',
  x: 385,
  y: 137,
  width: 365,
  height: 300,
};
const secondZone = {
  ...zone,
  id: '123e4567-e89b-42d3-a456-426614174095',
  title: '稍后处理',
  x: 745,
};
const secondId = '123e4567-e89b-42d3-a456-426614174003';

test('copies a connection prompt and a working MCP configuration from the authorized browser', async ({
  page,
  request,
}) => {
  const directory = await temporaryBoard(false);
  const root = join(directory.root, '项目 资料');
  try {
    const app = await startBoard(root, { init: true });
    try {
      const setupUrl = `${app.origin}/api/v1/agent-setup`;
      const headers = { Authorization: `Bearer ${app.token}` };
      expect((await request.get(setupUrl)).status()).toBe(401);
      expect(
        (
          await request.get(setupUrl, { headers: { ...headers, Origin: 'http://untrusted.test' } })
        ).status(),
      ).toBe(403);
      const setup = await request.get(setupUrl, { headers });
      expect(setup.headers()['cache-control']).toBe('private, no-store');
      const discovery = await readConnection(root);
      const setupText = await setup.text();
      for (const secret of [app.token, discovery.capability, discovery.endpoint])
        expect(setupText).not.toContain(secret);

      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'clipboard', {
          value: {
            writeText: async (value: string) => {
              sessionStorage.setItem('test-copy', value);
            },
          },
        });
      });
      await page.goto(app.origin);
      await connect(page, app.token);
      await expect(page.getByRole('button', { name: '连接 Agent' })).toHaveCount(0);
      await page.getByRole('button', { name: '画布菜单' }).click();
      await page
        .getByRole('group', { name: '画布操作' })
        .getByRole('button', { name: '连接 Agent' })
        .click();
      const dialog = page.getByRole('dialog', { name: '连接 Agent' });
      await expect(dialog).toContainText('--import-root');
      await dialog.getByRole('button', { name: '复制给 Agent' }).click();
      const prompt = await page.evaluate(() => sessionStorage.getItem('test-copy'));
      expect(prompt).not.toContain('codex mcp add');
      expect(prompt).toContain('先只验证连接');
      expect(prompt).toContain('revision({"overview":true})');
      expect(prompt).not.toContain('snapshot');
      expect(prompt).toContain('changes_since');
      expect(prompt).toContain('create_zone');
      await dialog.getByLabel('客户端').selectOption('codex');
      await expect(dialog.getByRole('textbox', { name: '给 Agent 的连接指令' })).toHaveValue(
        /codex mcp add/,
      );
      await dialog.getByLabel('客户端').selectOption('generic');
      await dialog.getByRole('button', { name: 'MCP 配置' }).click();
      await dialog.getByRole('button', { name: '复制配置' }).click();
      const configText = await dialog.getByRole('textbox', { name: 'MCP JSON 配置' }).inputValue();
      expect(await page.evaluate(() => sessionStorage.getItem('test-copy'))).toBe(configText);
      expect(prompt).toContain(configText);
      const config = JSON.parse(configText) as {
        mcpServers: Record<string, { command: string; args: string[]; type: string }>;
      };
      const registrations = Object.entries(config.mcpServers);
      expect(registrations).toHaveLength(1);
      const registration = registrations[0];
      if (!registration) throw new Error('Missing AtlasDesk MCP registration');
      const [name, launch] = registration;
      expect(name).toMatch(/^atlasdesk-[0-9a-f]{12}$/);
      expect(launch.type).toBe('stdio');
      expect(launch.args.at(-1)).toContain('项目 资料');
      const mcp = await launchMcp(launch);
      try {
        expect(mcp.client.getInstructions()).toContain('compact:true');
        const check = await mcp.client.callTool({
          name: 'revision',
          arguments: { overview: true },
        });
        expect(check.content).toEqual([
          { type: 'text', text: expect.stringContaining('"nodeCount":0') },
        ]);
        expect((await mcp.snapshot()).board).toMatchObject({ revision: 0, nodes: [] });
      } finally {
        await mcp.close();
      }
      await dialog.getByLabel('工具集').selectOption('organize');
      const lightConfig = JSON.parse(
        await dialog.getByRole('textbox', { name: 'MCP JSON 配置' }).inputValue(),
      ) as typeof config;
      const lightLaunch = lightConfig.mcpServers[`${name}-organize`]!;
      expect(lightLaunch.args.slice(-2)).toEqual(['--tool-set', 'organize']);
      const light = await launchMcp(lightLaunch);
      try {
        const tools = (await light.client.listTools()).tools.map(({ name }) => name);
        expect(tools).toHaveLength(12);
        expect(tools).toContain('arrange_board');
        expect(tools).not.toContain('snapshot');
        expect(light.client.getInstructions()).toContain('full tool set');
        const unavailable = await light.client.callTool({ name: 'snapshot' });
        expect(unavailable.isError).toBe(true);
        expect(JSON.stringify(unavailable.content)).toContain('disabled');
      } finally {
        await light.close();
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    } finally {
      await app.stop();
    }
  } finally {
    await directory.dispose();
  }
});

test('accounts for stdio bytes, discovery, conflicts and pagination, with a redacted browser export', async ({
  page,
  request,
  fixtureBoard: { app, root },
}) => {
  const headers = { Authorization: `Bearer ${app.token}` };
  const url = `${app.origin}${AGENT_DIAGNOSTICS_PATH}`;
  expect((await request.get(url)).status()).toBe(401);
  expect((await request.delete(url)).status()).toBe(401);
  const setup = AgentSetup.parse(
    await (await request.get(`${app.origin}/api/v1/agent-setup`, { headers })).json(),
  );
  const child = spawn(setup.command, setup.args, { windowsHide: true });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const responseLines = lines[Symbol.asyncIterator]();
  const measurements: { operation: string; requestBytes: number; responseBytes: number }[] = [];
  let id = 0;
  async function exchange(method: string, params: Record<string, unknown> = {}) {
    const frame = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    child.stdin.write(frame + '\n');
    const { value: response, done } = await responseLines.next();
    if (done) throw new Error('STDIO exited before responding');
    const message = JSON.parse(response) as {
      id: number;
      result: { content?: { text: string }[]; isError?: boolean };
    };
    expect(message.id).toBe(id);
    measurements.push({
      operation: String(params.name ?? method),
      requestBytes: Buffer.byteLength(frame),
      responseBytes: Buffer.byteLength(response),
    });
    return message.result;
  }
  const call = (name: string, args: Record<string, unknown> = {}) =>
    exchange('tools/call', { name, arguments: args });
  try {
    await exchange('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'unexported-client-name', version: '1' },
    });
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await exchange('tools/list');
    const snapshot = await call('snapshot');
    expect(snapshot.isError).toBeFalsy();
    const revision = (JSON.parse(snapshot.content![0]!.text) as { board: { revision: number } })
      .board.revision;
    const stale = { expectedRevision: revision + 1, nodeId: demoNodeId, title: '不导出🧪' };
    expect((await call('update_node', stale)).isError).toBe(true);
    expect((await call('update_node', stale)).isError).toBe(true);
    const imported = await call('import_items', {
      expectedRevision: revision + 1,
      retryOnConflict: true,
      compact: true,
      items: [{ kind: 'link', url: 'https://example.invalid/diagnostic-import' }],
    });
    expect(imported.isError).toBeFalsy();
    const pageArgs = { compact: true, limit: 1 };
    const first = await call('list', pageArgs);
    const { nextCursor } = JSON.parse(first.content![0]!.text) as { nextCursor: string };
    expect(nextCursor).toBeTruthy();
    await call('list', pageArgs);
    await call('list', { ...pageArgs, cursor: nextCursor });
    const report = (await (await request.get(url, { headers })).json()) as AgentDiagnosticReport;
    expect(report.byteScope).toBe('json-rpc-utf8-without-newline');
    expect(report.connections).toHaveLength(1);
    const active = report.connections[0]!;
    expect(active.active).toBe(true);
    for (const row of active.operations) {
      const captured = measurements.filter(({ operation }) => operation === row.operation);
      expect(row.calls).toBe(captured.length);
      expect(row.requestBytes).toBe(captured.reduce((sum, value) => sum + value.requestBytes, 0));
      expect(row.responseBytes).toBe(captured.reduce((sum, value) => sum + value.responseBytes, 0));
      expect(row.maxResponseBytes).toBe(
        Math.max(...captured.map(({ responseBytes }) => responseBytes)),
      );
      expect(row.elapsedMs).toBeGreaterThanOrEqual(0);
    }
    expect(active.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'tools/list', calls: 1 }),
        expect.objectContaining({ operation: 'initialize', calls: 1 }),
        expect.objectContaining({ operation: 'snapshot', fullSnapshots: 1 }),
        expect.objectContaining({ operation: 'update_node', errors: 2, retries: 1, repeats: 0 }),
        expect.objectContaining({
          operation: 'import_items',
          calls: 1,
          errors: 0,
          internalRetries: 1,
        }),
        expect.objectContaining({ operation: 'list', calls: 3, retries: 0, repeats: 1 }),
      ]),
    );
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '连接 Agent' }).click();
    await page.getByRole('button', { name: '消耗诊断' }).click();
    await expect(page.getByRole('rowheader', { name: 'tools/list' })).toBeVisible();
    const downloadEvent = page.waitForEvent('download');
    await page.getByRole('button', { name: '导出脱敏统计' }).click();
    const download = await downloadEvent;
    const raw = await readFile(await download.path(), 'utf8');
    expect(JSON.parse(raw)).toEqual(report);
    for (const secret of [
      app.token,
      root,
      demoNodeId,
      nextCursor,
      '不导出',
      'unexported-client-name',
      'https://',
    ]) {
      expect(raw).not.toContain(secret);
    }
    await page.getByRole('button', { name: '清空统计' }).click();
    await expect(page.getByText('当前没有调用记录。')).toBeVisible();
    await call('list', pageArgs);
    await page.getByRole('button', { name: '刷新统计' }).click();
    await expect(page.getByRole('rowheader', { name: 'list', exact: true })).toBeVisible();
    expect(
      ((await (await request.get(url, { headers })).json()) as AgentDiagnosticReport)
        .connections[0]!.operations[0],
    ).toMatchObject({
      operation: 'list',
      calls: 1,
      repeats: 0,
    });
  } finally {
    child.kill();
    lines.close();
    await closed;
  }
});

test('rejects a local IPC connection without the running board credential', async ({
  fixtureBoard,
}) => {
  const { endpoint } = await readConnection(fixtureBoard.root);
  const socket = createConnection(endpointPath(endpoint));
  const rejection = await new Promise<{ received: number; hadError: boolean }>((resolve) => {
    let received = 0;
    socket.setTimeout(5000, () => socket.destroy(new Error('Timed out waiting for IPC rejection')));
    socket.once('connect', () => socket.write(Buffer.alloc(32)));
    socket.on('data', (chunk: Buffer) => {
      received += chunk.length;
    });
    socket.on('error', () => undefined);
    socket.once('close', (hadError) => resolve({ received, hadError }));
  });
  expect(rejection).toEqual({ received: 0, hadError: false });
});

test('organizes a board over stdio with six small receipts and no snapshot', async ({
  page,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const connection = await connectMcp(root);
  try {
    await page.goto(app.origin);
    await connect(page, app.token);
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await connection.client.callTool({ name, arguments: args });
      expect(response.isError).toBeFalsy();
      expect(response).not.toHaveProperty('structuredContent');
      expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThan(1500);
      const [part] = response.content as { type: string; text: string }[];
      if (part?.type !== 'text') throw new Error('Missing JSON');
      return JSON.parse(part.text) as Record<string, unknown>;
    };
    const opts = { near: { x: 530, y: 100 }, width: 400, height: 340 };
    const free = await call('find_free_space', opts);
    const created = await call('create_zone', {
      ...opts,
      title: 'Agent 自动区',
      expectedRevision: free.revision,
    });
    const zoneId = (created.zone as { id: string }).id;
    await expect(page.getByRole('group', { name: 'Agent 自动区' })).toBeVisible();
    const placed = await connection.client.callTool({
      name: 'batch_arrange',
      arguments: {
        expectedRevision: created.revision,
        moves: [{ nodeId: demoNodeId, placeInZone: zoneId }],
      },
    });
    expect(placed.structuredContent).toMatchObject({ revision: 2, changed: true });
    const moved = await call('move_zone', { expectedRevision: 2, zoneId, by: { dx: 50, dy: 20 } });
    await expect(page.locator(`[data-node-id="${demoNodeId}"]`)).toHaveCSS(
      'transform',
      'matrix(1, 0, 0, 1, 596, 168)',
    );
    const arranged = await call('arrange_board', { expectedRevision: moved.revision });
    expect(arranged.changed).toBe(true);
    expect(await call('check_overlap', {})).toMatchObject({
      revision: arranged.revision,
      total: 0,
    });
    expect(await call('changes_since', { since: moved.revision })).toMatchObject({
      revision: arranged.revision,
      historyAvailable: true,
      items: expect.arrayContaining([expect.objectContaining({ id: zoneId, op: 'updated' })]),
    });
    const persisted = BoardState.parse(
      JSON.parse(await readFile(join(root, 'board.json'), 'utf8')),
    );
    expect(persisted.revision).toBe(arranged.revision);
    expect(persisted.nodes[0]?.zoneId).toBe(zoneId);
  } finally {
    await connection.close();
  }
});

test('a stdio MCP client groups and moves nodes, the browser animates, and the layout survives restart', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const client = await connectMcp(root);
  try {
    expect((await client.client.listTools()).tools.map(({ name }) => name).sort()).toEqual([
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
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).hostname === '127.0.0.1') await route.continue();
      else await route.abort();
    });
    await page.goto(app.origin);
    await connect(page, app.token);
    const node = page.locator(`[data-node-id="${demoNodeId}"]`);
    const arrivingNode = page.locator(`[data-node-id="${secondId}"]`);
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 160, 140)');
    await expect(arrivingNode).toHaveCount(0);
    const initial = await client.snapshot();
    expect(initial.markdownSummaries).toHaveLength(2);
    expect(
      (
        await request.get(`${app.origin}/api/v1/snapshot`, {
          headers: { Authorization: `Bearer ${app.token}` },
        })
      ).status(),
    ).toBe(404);

    const playing = page.waitForFunction(
      (id) =>
        [...document.querySelectorAll('[data-node-id]')]
          .find((node) => node.getAttribute('data-node-id') === id)
          ?.getAnimations()
          .some((animation) => animation.playState === 'running'),
      demoNodeId,
    );
    const committed = await client.arrange({
      expectedRevision: initial.board.revision,
      zoneOps: [
        { op: 'upsert', zone },
        { op: 'upsert', zone: secondZone },
      ],
      moves: [
        { nodeId: demoNodeId, x: 405, y: 165, zoneId: zone.id },
        { nodeId: secondId, x: 765, y: 175, zoneId: secondZone.id },
      ],
    });
    expect(committed).toEqual({ revision: 1, changed: true });
    await playing;
    await expect(node).toHaveCSS('transition-duration', '0.22s');
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
    await expect(node).toHaveAttribute('data-zone-id', zone.id);
    await expect(arrivingNode).toHaveAttribute('data-zone-id', secondZone.id);
    await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
    await expect(page.getByRole('group', { name: secondZone.title })).toBeVisible();
    const saved = await client.snapshot();
    const persisted = BoardState.parse(
      JSON.parse(await readFile(join(root, 'board.json'), 'utf8')),
    );
    expect(persisted.schemaVersion).toBe(11);
    const { regionActivity, ...legacyBoard } = persisted;
    expect(regionActivity).toEqual({
      zones: { [zone.id]: expect.any(String), [secondZone.id]: expect.any(String) },
      groups: {},
    });
    const agentNodes = persisted.nodes.map((node) => {
      if (node.kind !== 'markdown' || !node.managed) throw new Error('Expected managed Markdown');
      const agentNode = { ...node };
      delete agentNode.managed;
      return agentNode;
    });
    expect(saved.board).toEqual({ ...legacyBoard, schemaVersion: 1, nodes: agentNodes });

    await page.reload();
    await connect(page, app.token);
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
    await app.stop('SIGKILL');
    await expect(client.snapshot()).rejects.toThrow();
    await clearTestLock(root);
    const restarted = await startBoard(root);
    const current = await connectMcp(root);
    try {
      expect(restarted.token).not.toBe(app.token);
      const expired = await request.get(`${restarted.origin}/api/v1/board`, {
        headers: { Authorization: `Bearer ${app.token}` },
      });
      expect(expired.status()).toBe(401);
      expect(await current.snapshot()).toEqual(saved);
      await page.goto(restarted.origin);
      await connect(page, restarted.token);
      await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
      await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
      await expect(node).toHaveAttribute('data-zone-id', zone.id);
    } finally {
      await current.close();
      await restarted.stop();
    }
  } finally {
    await client.close();
  }
});

test('honors reduced motion for a remotely arranged node', async ({ page, fixtureBoard }) => {
  const { app, root } = fixtureBoard;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(app.origin);
  await connect(page, app.token);
  const node = page.locator(`[data-node-id="${demoNodeId}"]`);
  await expect(node).toHaveCSS('transition-duration', '0s');
  const client = await connectMcp(root);
  try {
    const arranged = await client.arrange({
      expectedRevision: 0,
      zoneOps: [{ op: 'upsert', zone }],
      moves: [{ nodeId: demoNodeId, x: 400, y: 155, zoneId: zone.id }],
    });
    expect(arranged).toEqual({ revision: 1, changed: true });
  } finally {
    await client.close();
  }
  await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 400, 155)');
  expect(await node.evaluate((element) => element.getAnimations().length)).toBe(0);
});
