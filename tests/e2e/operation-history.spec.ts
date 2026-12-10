import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BoardState,
  OPERATION_HISTORY_PATH,
  OperationHistoryResponse,
  type LinkNode,
} from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('persists a 37-card Agent batch and reverses it through the browser history', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const directory = await temporaryBoard();
  const manifest = join(directory.root, 'board.json');
  const disk = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
  const cards = Array.from({ length: 37 }, (_, i): LinkNode => ({
    id: randomUUID(),
    kind: 'link',
    x: 1000 + i * 300,
    y: -3000,
    zoneId: null,
    width: 200,
    height: 110,
    url: `https://example.test/card-${i}`,
    title: `示例 ${i + 1}`,
    favicon: null,
  }));
  const original = await disk();
  await writeFile(manifest, JSON.stringify({ ...original, nodes: [...original.nodes, ...cards] }));
  const boardPositions = async () =>
    (await disk()).nodes.filter(({ kind }) => kind === 'link').map(({ y }) => y);
  const openHistory = async () => {
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '操作历史', exact: true }).click();
    return page.getByRole('dialog', { name: '操作历史' });
  };

  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(directory.root);
    const mcp = await connectMcp(directory.root);
    try {
      const result = await mcp.arrange({
        expectedRevision: original.revision,
        zoneOps: [],
        moves: cards.map(({ id, x }) => ({ nodeId: id, x, y: -2600 })),
      });
      expect(result.revision).toBe(original.revision + 1);
    } finally {
      await mcp.close();
    }
    await app.stop();
    app = await startBoard(directory.root);
    const headers = { Authorization: `Bearer ${app.token}` };
    const path = app.origin + OPERATION_HISTORY_PATH;
    expect((await request.get(path)).status()).toBe(401);
    const history = OperationHistoryResponse.parse(
      await (await request.get(path, { headers })).json(),
    );
    expect(history.items).toEqual([
      expect.objectContaining({ source: 'agent', nodes: 37, state: 'applied' }),
    ]);
    await page.goto(app.origin);
    await connect(page, app.token);
    const dialog = await openHistory();
    await expect(dialog.getByRole('listitem')).toHaveCount(1);
    await expect(dialog.getByRole('listitem')).toContainText('37 张卡片');
    await dialog.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText('已撤销。');
    expect(await boardPositions()).toEqual(Array<number>(37).fill(-3000));
    await dialog.getByRole('button', { name: '重做', exact: true }).click();
    await expect(dialog.getByRole('status')).toHaveText('已重做。');
    expect(await boardPositions()).toEqual(Array<number>(37).fill(-2600));
    await expect(dialog.getByRole('button', { name: '撤销', exact: true })).toBeEnabled();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();

    const refreshed = page.waitForResponse(
      (response) =>
        response.url() === app!.origin + '/api/v1/board' &&
        Boolean(response.headers().etag?.includes(`.${original.revision + 4}`)),
    );
    await page.keyboard.press('Control+z');
    await expect(page.getByText('已撤销。', { exact: true })).toBeVisible();
    expect(await boardPositions()).toEqual(Array<number>(37).fill(-3000));
    await refreshed;
    await page.keyboard.press('Control+y');
    await expect(page.getByText('已重做。', { exact: true })).toBeVisible();
    expect(await boardPositions()).toEqual(Array<number>(37).fill(-2600));

    const { revision } = await disk();
    await page
      .locator('article.canvas-node-markdown')
      .first()
      .dblclick({ position: { x: 100, y: 90 } });
    await page.getByRole('button', { name: '源码' }).click();
    const input = page.getByLabel('Markdown 原文');
    const before = await input.inputValue();
    await input.press('End');
    await input.pressSequentially('X');
    await expect(input).not.toHaveValue(before);
    await input.press('Control+z');
    await expect(input).toHaveValue(before);
    expect((await disk()).revision).toBe(revision);
    await page.getByRole('button', { name: '放弃' }).click();

    const moved = await request.post(app.origin + ARRANGE_PATH, {
      headers,
      data: {
        expectedRevision: revision,
        zoneOps: [],
        moves: [{ nodeId: cards[0]!.id, x: 1100, y: -2300 }],
      },
    });
    expect(moved.ok()).toBe(true);
    const current = await openHistory();
    const entry = current.getByRole('listitem').filter({ hasText: '37 张卡片' });
    await entry.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(current.getByRole('alert')).toHaveText(
      '受影响的对象或位置已有变化，已保留当前画布。',
    );
    expect((await disk()).nodes.find(({ id }) => id === cards[0]!.id)).toMatchObject({
      x: 1100,
      y: -2300,
    });
  } finally {
    await app?.stop();
    await directory.dispose();
  }
});
