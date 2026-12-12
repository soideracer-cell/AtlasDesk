import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { demoNodeId, temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('jumps on the map and restores separate cameras and saved views after restart', async ({
  page,
}, info) => {
  const fixture = await temporaryBoard();
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const switcher = page.getByRole('combobox', { name: '画布', exact: true });
  const camera = () =>
    page.locator('.canvas-world').evaluate((el) => getComputedStyle(el).transform);
  const note = page.locator('[data-node-id="' + demoNodeId + '"]');
  const map = page.getByRole('img', { name: '画布小地图' });
  async function save(name: string) {
    await page.getByLabel('视角名称').fill(name);
    await button('保存视角').click();
    await expect(button(name)).toBeVisible();
  }
  try {
    app = await startBoard(fixture.root);
    const port = Number(new URL(app.origin).port);
    await page.goto(app.origin);
    await connect(page, app.token);
    const manifest = join(fixture.root, 'board.json');
    const before = await readFile(manifest, 'utf8');
    const original = await switcher.inputValue();
    const start = await camera();
    await button('小地图').click();
    await expect(map.locator('.map-viewport')).toHaveAttribute('width', '1100');
    const target = map.locator('rect').nth(1);
    const point = await target.boundingBox();
    await page.mouse.click(point!.x + point!.width / 2, point!.y + point!.height / 2);
    await expect(page.getByRole('heading', { name: '视口外的示例便签' })).toBeInViewport();
    await expect(note).toHaveCount(0);
    const far = await camera();
    await save('远端资料');
    await button('返回上个视角').click();
    await expect.poll(camera).toBe(start);
    await button('显示全部').click();
    await expect(page.locator('[data-node-id]')).toHaveCount(2);
    const panel = (await page.locator('.map-controls').boundingBox())!;
    for (const card of await page.locator('[data-node-id]').all()) {
      await expect(card).toBeInViewport({ ratio: 0.99 });
      const rect = (await card.boundingBox())!;
      expect(rect.x + rect.width).toBeLessThan(panel.x);
    }
    await page.screenshot({ path: info.outputPath('map.png') });
    await button('远端资料').click();
    await expect.poll(camera).toBe(far);
    await button('新建画布').click();
    await page.getByRole('textbox', { name: '画布名称' }).fill('项目二');
    await button('创建画布').click();
    await expect(switcher.locator('option:checked')).toHaveText('项目二');
    await expect.poll(camera).toBe(start);
    const second = await switcher.inputValue();
    await button('放大').click();
    await expect(page.getByLabel('当前缩放')).toHaveText('125%');
    const close = await camera();
    await button('小地图').click();
    await expect(button('远端资料')).toHaveCount(0);
    await save('项目局部');
    await switcher.selectOption(original);
    await expect.poll(camera).toBe(far);
    await page.goto('about:blank');
    await app.stop();
    app = await startBoard(fixture.root, { port });
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect.poll(camera).toBe(far);
    await button('小地图').click();
    await expect(button('远端资料')).toBeVisible();
    await expect(button('项目局部')).toHaveCount(0);
    await switcher.selectOption(second);
    await expect.poll(camera).toBe(close);
    await button('小地图').click();
    await expect(button('项目局部')).toBeVisible();
    await button('移除视角 项目局部').click();
    await expect(button('项目局部')).toHaveCount(0);
    expect(await readFile(manifest, 'utf8')).toBe(before);
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});

test('keeps a selection, live drag and editor draft across zoom changes', async ({
  page,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const viewport = page.getByRole('region', { name: '画布', exact: true });
  const card = page.locator('[data-node-id="' + demoNodeId + '"]');
  const zoom = page.getByLabel('当前缩放');
  await card.click({ position: { x: 10, y: 100 }, modifiers: ['Control'] });
  await page.mouse.move(380, 290);
  await page.mouse.wheel(0, 300);
  await expect(viewport).toHaveAttribute('data-detail', 'preview');
  await expect(card.getByRole('heading')).toBeVisible();
  await expect(card.getByRole('button', { name: '编辑' })).toHaveCount(0);
  await page.mouse.wheel(0, 400);
  await expect(viewport).toHaveAttribute('data-detail', 'overview');
  await expect(card).toHaveAttribute('data-selected-card', 'true');
  await page.mouse.wheel(0, -850);
  await expect(card.getByLabel('便签正文')).toContainText('AtlasDesk 示例便签');
  await card.getByRole('button', { name: '编辑' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '源码' }).click();
  const draft = dialog.getByLabel('Markdown 原文');
  await draft.fill('尚未保存的草稿');
  // The modal owns native wheel input. Exercise a camera update under the open editor.
  await viewport.dispatchEvent('wheel', { deltaY: 900, clientX: 380, clientY: 290 });
  await expect(viewport).toHaveAttribute('data-detail', 'overview');
  await expect(draft).toHaveValue('尚未保存的草稿');
  await dialog.getByRole('button', { name: '放弃' }).click();
  await page.getByRole('button', { name: '复位' }).click();
  await expect(zoom).toHaveText('100%');
  await expect(card).toHaveAttribute('data-selected-card', 'true');
  const box = (await card.boundingBox())!;
  const x = box.x + 10,
    y = box.y + 100;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 20, { steps: 4 });
  await page.mouse.wheel(0, 200);
  await expect(zoom).toHaveText('67%');
  await page.mouse.move(x + 60, y + 30);
  const saved = page.waitForResponse((r) => r.url().endsWith('/board/selection'));
  await page.mouse.up();
  expect((await saved).ok()).toBe(true);
  await expect(card).toHaveAttribute('data-selected-card', 'true');
  await expect
    .poll(async () => (await card.boundingBox())!.x)
    .toBeCloseTo(x + 60 - 10 * Math.exp(-0.4), 0);
});
