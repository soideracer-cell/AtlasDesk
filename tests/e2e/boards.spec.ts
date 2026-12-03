import { randomUUID } from 'node:crypto';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AGENT_SETUP_PATH,
  AgentSetup,
  BOARD_HEADER,
  BOARD_PATH,
  BOARDS_PATH,
  BoardList,
  BoardState,
  BoardSummary,
  CREATE_LINK_PATH,
  MAX_NODES,
} from '../../shared/src/index.js';
import { expect } from '@playwright/test';
import { launchMcp } from '../../server/test/mcp-client.js';
import { demoNodeId, temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

test('creates named boards, keeps notes and MCP board-specific, and reopens the copied collection', async ({
  page,
  request,
}) => {
  const legacy = await temporaryBoard();
  const source = await temporaryBoard(false);
  const destination = await temporaryBoard(false);
  const root = join(source.root, 'Board');
  const inbox = join(source.root, 'Inbox');
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await cp(legacy.root, root, { recursive: true });
    await mkdir(inbox);
    app = await startBoard(root, { importRoot: inbox });
    await page.goto(app.origin);
    await connect(page, app.token);
    const selector = page.getByRole('combobox', { name: '画布', exact: true });
    const legacyCard = page.locator(`[data-node-id="${demoNodeId}"]`);
    await expect(legacyCard).toBeVisible();
    const defaultId = await selector.inputValue();

    async function create(title: string) {
      await page.getByRole('button', { name: '新建画布' }).click();
      await page.getByRole('textbox', { name: '画布名称' }).fill(title);
      await page.getByRole('button', { name: '创建画布', exact: true }).click();
      await expect(selector.locator('option:checked')).toHaveText(title);
      await expect(page.getByText(`0 / ${MAX_NODES} 张卡片`)).toBeVisible();
      return selector.inputValue();
    }

    const study = await create('学习资料');
    await expect(legacyCard).toHaveCount(0);
    await page.getByRole('button', { name: '新建便签' }).click();
    await page.getByRole('textbox', { name: 'Markdown 原文' }).fill('# 学习计划');
    await page.getByRole('button', { name: '保存便签' }).click();
    await expect(page.getByRole('heading', { name: '学习计划' })).toBeVisible();

    const reference = await create('网站收藏');
    await expect(page.getByRole('heading', { name: '学习计划' })).toHaveCount(0);

    const headers = { Authorization: `Bearer ${app.token}`, [BOARD_HEADER]: reference };
    const setupResponse = await request.get(`${app.origin}${AGENT_SETUP_PATH}`, { headers });
    const setup = AgentSetup.parse(await setupResponse.json());
    expect(setup.args.at(-1)).toBe(join(root, 'boards', reference));
    const mcp = await launchMcp(setup);
    try {
      const imported = await mcp.importItems({
        expectedRevision: 0,
        items: [{ kind: 'link', title: '收藏测试', url: 'https://example.test/multi-board' }],
      });
      expect(imported.data).toMatchObject({ revision: 1 });
      const snapshot = await mcp.snapshot();
      expect(snapshot.board).toMatchObject({
        boardId: reference,
        nodes: [{ kind: 'link', title: '收藏测试' }],
      });
      await expect(page.getByRole('link', { name: '收藏测试' })).toBeVisible();
    } finally {
      await mcp.close();
    }

    await selector.selectOption(study);
    await expect(page.getByRole('heading', { name: '学习计划' })).toBeVisible();
    await expect(page.getByRole('link', { name: '收藏测试' })).toHaveCount(0);
    await selector.selectOption(defaultId);
    await expect(legacyCard).toBeVisible();
    await app.stop('SIGKILL');
    app = undefined;
    // The fixture kills the Windows process. Remove its known stale locks before copying.
    await Promise.all(
      [root, join(root, 'boards', study), join(root, 'boards', reference)].map(clearTestLock),
    );
    await cp(source.root, destination.root, { recursive: true });

    app = await startBoard(join(destination.root, 'Board'), {
      importRoot: join(destination.root, 'Inbox'),
    });
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(selector.locator('option')).toHaveCount(3);
    await selector.selectOption(study);
    await expect(page.getByRole('heading', { name: '学习计划' })).toBeVisible();
    await selector.selectOption(reference);
    await expect(page.getByRole('link', { name: '收藏测试' })).toBeVisible();
    await selector.selectOption(defaultId);
    await expect(legacyCard).toBeVisible();
  } finally {
    await app?.stop();
    await Promise.all([legacy.dispose(), source.dispose(), destination.dispose()]);
  }
});

test('applies the node limit to one board without consuming the next board’s allowance', async ({
  request,
}) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await Promise.all([mkdir(join(folder.root, 'notes')), mkdir(join(folder.root, 'assets'))]);
    const defaultId = randomUUID();
    const nodes = Array.from({ length: MAX_NODES }, (_, index) => ({
      id: randomUUID(),
      kind: 'link',
      zoneId: null,
      x: index * 32,
      y: 0,
      width: 320,
      height: 112,
      url: `https://example.test/item/${index}`,
      title: null,
      favicon: null,
    }));
    await writeFile(
      join(folder.root, 'board.json'),
      JSON.stringify({ schemaVersion: 1, boardId: defaultId, revision: 0, nodes, zones: [] }),
    );
    app = await startBoard(folder.root);
    const { origin, token } = app;
    const auth = { Authorization: `Bearer ${token}` };
    expect((await request.get(`${origin}${BOARDS_PATH}`)).status()).toBe(401);
    const list = await request.get(`${origin}${BOARDS_PATH}`, { headers: auth });
    expect(BoardList.parse(await list.json())).toMatchObject({
      defaultBoardId: defaultId,
      boards: [{ id: defaultId }],
    });

    const addLink = (headers: Record<string, string>) =>
      request.post(`${origin}${CREATE_LINK_PATH}`, {
        headers,
        data: {
          id: randomUUID(),
          expectedRevision: 0,
          x: 10,
          y: 12,
          url: 'https://example.test/new',
        },
      });
    const full = await addLink(auth);
    expect(full.status()).toBe(422);
    expect(await full.json()).toMatchObject({ error: { code: 'BOARD_LIMIT_EXCEEDED' } });
    const created = await request.post(`${origin}${BOARDS_PATH}`, {
      headers: auth,
      data: { title: '新资料' },
    });
    expect(created.status()).toBe(201);
    const second = BoardSummary.parse(await created.json());
    expect((await addLink({ ...auth, [BOARD_HEADER]: second.id })).status()).toBe(201);
    const original = await request.get(`${origin}${BOARD_PATH}`, { headers: auth });
    expect(BoardState.parse(await original.json()).nodes).toHaveLength(MAX_NODES);
    const other = await request.get(`${origin}${BOARD_PATH}`, {
      headers: { ...auth, [BOARD_HEADER]: second.id },
    });
    expect(BoardState.parse(await other.json()).nodes).toHaveLength(1);
    expect(
      (
        await request.get(`${origin}${BOARD_PATH}`, {
          headers: { ...auth, [BOARD_HEADER]: '../notes' },
        })
      ).status(),
    ).toBe(422);
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});
