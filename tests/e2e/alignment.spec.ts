import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState, type LinkNode } from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('snaps back to an Agent row before grid at 80%, restarts, undoes and distributes the selection', async ({
  page,
}, testInfo) => {
  test.setTimeout(60000);
  const fixture = await temporaryBoard(false);
  const manifest = join(fixture.root, 'board.json');
  const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const card = (index: number) => page.locator('[data-node-id="' + nodes[index]!.id + '"]');
  const nodes: LinkNode[] = [105, 365, 725].map((x, i) => ({
    id: randomUUID(),
    kind: 'link',
    title: '对齐 ' + i,
    url: 'https://example.test/' + i,
    favicon: null,
    x,
    y: 300 + i * 10,
    width: 180,
    height: 120,
    zoneId: null,
  }));
  const row = 137.5;
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  async function revision(n: number) {
    await expect.poll(async () => (await read()).revision).toBe(n);
    await expect(button('新建便签')).toBeEnabled();
    return (await read()).nodes;
  }
  async function drag(dx: number, dy: number, alt = false) {
    const box = (await card(1).boundingBox())!;
    const x = box.x + 5,
      y = box.y + 12;
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (alt) await page.keyboard.down('Alt');
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    const line = page.locator('.alignment-guide[data-axis=y]');
    if (alt) await expect(page.locator('.alignment-guide')).toHaveCount(0);
    else {
      await expect(line).toBeVisible();
      expect((await line.boundingBox())!.y).toBeCloseTo((await card(0).boundingBox())!.y, 1);
      await page.screenshot({ path: testInfo.outputPath('guide.png') });
    }
    await page.mouse.up();
    if (alt) await page.keyboard.up('Alt');
    await expect(page.locator('.alignment-guide')).toHaveCount(0);
  }
  try {
    await Promise.all(['notes', 'assets'].map((dir) => mkdir(join(fixture.root, dir))));
    await writeFile(
      manifest,
      JSON.stringify(
        BoardState.parse({
          schemaVersion: 11,
          boardId: randomUUID(),
          revision: 0,
          zones: [],
          nodes,
        }),
      ),
    );
    app = await startBoard(fixture.root);
    const agent = await connectMcp(fixture.root);
    try {
      await agent.arrange({
        expectedRevision: 0,
        zoneOps: [],
        moves: nodes.map(({ id, x }) => ({ nodeId: id, x, y: row })),
      });
    } finally {
      await agent.close();
    }
    await page.goto(app.origin);
    await connect(page, app.token);
    const aligned = nodes.map((node) => ({ ...node, y: row }));
    expect(await revision(1)).toEqual(aligned);
    await button('整理').click();
    await button('网格对齐').click();
    await button('缩小').click();
    await expect(page.getByLabel('当前缩放')).toHaveText('80%');
    await drag(40, 3);
    const snapped = aligned.map((node, i) => (i === 1 ? { ...node, x: 416 } : node));
    expect(await revision(2)).toEqual(snapped);
    await app.stop();
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    expect(await revision(2)).toEqual(snapped);
    await page.keyboard.press('Control+z');
    await expect(page.getByText('已撤销。', { exact: true })).toBeVisible();
    expect(await revision(3)).toEqual(aligned);
    await page.keyboard.press('Control+y');
    await expect(page.getByText('已重做。', { exact: true })).toBeVisible();
    expect(await revision(4)).toEqual(snapped);
    await button('缩小').click();
    await expect(page.getByLabel('当前缩放')).toHaveText('80%');
    // Grab the saved position, not an intermediate frame of the redo transition.
    await expect
      .poll(() =>
        card(1).evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).e),
      )
      .toBe(416);
    await drag(16, 3, true);
    const free = await revision(5);
    expect(free[1]!.x).toBeCloseTo(436);
    expect(free[1]!.y).toBeCloseTo(141.25);
    for (const index of [0, 1, 2])
      await card(index).click({ modifiers: ['Control'], position: { x: 5, y: 10 } });
    const menu = page.getByLabel('对齐与分布');
    await menu.selectOption('top');
    const top = await revision(6);
    expect(top.map((c) => c.y)).toEqual([row, row, row]);
    await menu.selectOption('spaceX');
    const distributed = await revision(7);
    expect(distributed.map((c) => c.x)).toEqual([105, 415, 725]);
    await page.keyboard.press('Control+z');
    expect(await revision(8)).toEqual(top);
    await page.keyboard.press('Control+y');
    expect(await revision(9)).toEqual(distributed);
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});
