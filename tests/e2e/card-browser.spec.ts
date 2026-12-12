import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState, type LinkNode } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('locates a card among 40 zones and keeps selection, filters and order across views without writing', async ({
  page,
}, testInfo) => {
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const zones = Array.from({ length: 40 }, (_, i) => ({
      id: randomUUID(),
      title: '主题 ' + (i + 1),
      x: -800 * i,
      y: 0,
      width: 730,
      height: 350,
    }));
    const target = zones[39]!;
    const nodes: LinkNode[] = [10, 2, 1, 9].map((n, i) => ({
      id: randomUUID(),
      kind: 'link',
      title: '资料 ' + n,
      url: 'https://example.test/' + n,
      favicon: null,
      x: i === 3 ? 0 : target.x + 30 + i * 220,
      y: 100,
      width: 190,
      height: 120,
      zoneId: i === 3 ? null : target.id,
    }));
    const manifest = join(fixture.root, 'board.json');
    await Promise.all(['notes', 'assets'].map((name) => mkdir(join(fixture.root, name))));
    await writeFile(
      manifest,
      JSON.stringify(
        BoardState.parse({ schemaVersion: 11, boardId: randomUUID(), revision: 7, zones, nodes }),
      ),
    );
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
    const before = await read();
    await button('展开侧栏').click();
    await page.getByLabel('按分区筛选').selectOption(target.id);
    await page.getByLabel('按类型筛选').selectOption('image');
    await expect(page.getByText('没有匹配的卡片')).toBeVisible();
    await page.getByLabel('按类型筛选').selectOption('link');
    await page.getByLabel('筛选卡片').fill('资料');
    const order = page.getByLabel('卡片排序');
    await order.selectOption('title');
    const labels = page.locator('.result-title strong');
    const expected = ['资料 1', '资料 2', '资料 10'];
    await expect(labels).toHaveText(expected);
    const results = page.locator('.result-title');
    await results.first().press('ArrowDown');
    await expect(results.nth(1)).toBeFocused();
    await page.keyboard.press('Enter');
    const card = page.locator('[data-node-id="' + nodes[1]!.id + '"]');
    await expect(card).toBeInViewport();
    await expect(card).toHaveAttribute('data-selected-card', 'true');
    await button('收藏 资料 2').click();
    const selection = await page.getByRole('group', { name: '选区工具栏' }).boundingBox();
    const zoom = await page.locator('.canvas-tools').boundingBox();
    expect(selection!.x + selection!.width).toBeLessThan(zoom!.x);
    await page.screenshot({ path: testInfo.outputPath('sidebar.png') });
    await button('列表').click();
    await expect(results.nth(1)).toHaveAttribute('aria-pressed', 'true');
    await results.first().click();
    await results.nth(1).click({ modifiers: ['Shift'] });
    await button('网格').click();
    await expect(labels).toHaveText(expected);
    await expect(page.locator('.result-title[aria-pressed=true] strong')).toHaveText(
      expected.slice(0, 2),
    );
    await page.screenshot({ path: testInfo.outputPath('grid.png') });
    await results.last().click({ modifiers: ['Control'] });
    await button('画布').click();
    await expect(page.getByText('已选 3 张卡片')).toBeVisible();
    await expect(order).toHaveValue('title');
    await expect(labels).toHaveText(expected);
    await expect(page.locator('[data-selected-card=true]')).toHaveCount(3);
    await button('未整理').click();
    await expect(labels).toHaveText(['资料 9']);
    await expect(page.getByRole('group', { name: '选区工具栏' })).toHaveCount(0);
    await button('回收站').click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.getByRole('dialog').getByRole('button', { name: '关闭' }).click();
    await page.setViewportSize({ width: 390, height: 740 });
    await button('收起侧栏').click();
    await expect(page.getByLabel('画布导航')).toBeHidden();
    await page.reload();
    await connect(page, app.token);
    await button('展开侧栏').click();
    await button('收藏').click();
    await expect(labels).toHaveText(['资料 2']);
    await button('最近定位').click();
    await expect(labels).toHaveText(['资料 2']);
    await results.first().press('Enter');
    await expect(card).toBeInViewport();
    await expect(page.getByLabel('画布导航')).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    expect(await read()).toEqual(before);

    const current = page.getByRole('combobox', { name: '画布', exact: true });
    const original = await current.inputValue();
    await button('新建画布').click();
    await page.getByRole('textbox', { name: '画布名称' }).fill('其他主题');
    await button('创建画布').click();
    await expect(current.locator('option:checked')).toHaveText('其他主题');
    await button('展开侧栏').click();
    await button('收藏').click();
    await expect(labels).toHaveCount(0);
    await page.getByLabel('切换画布', { exact: true }).selectOption(original);
    await expect(current).toHaveValue(original);
    await button('展开侧栏').click();
    await button('收藏').click();
    await expect(labels).toHaveText(['资料 2']);
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});
