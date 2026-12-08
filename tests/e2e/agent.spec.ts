import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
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
        expect((await mcp.snapshot()).board).toMatchObject({ revision: 0, nodes: [] });
      } finally {
        await mcp.close();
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

test('a stdio MCP client groups and moves nodes, the browser animates, and the layout survives restart', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const client = await connectMcp(root);
  try {
    expect((await client.client.listTools()).tools.map(({ name }) => name).sort()).toEqual([
      'batch_arrange',
      'delete_node',
      'get',
      'import_items',
      'list',
      'list_import_files',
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
    expect(persisted.schemaVersion).toBe(9);
    const agentNodes = persisted.nodes.map((node) => {
      if (node.kind !== 'markdown' || !node.managed) throw new Error('Expected managed Markdown');
      const agentNode = { ...node };
      delete agentNode.managed;
      return agentNode;
    });
    expect(saved.board).toEqual({ ...persisted, schemaVersion: 1, nodes: agentNodes });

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
