import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { type BoardState, type Zone } from '../../shared/src/board.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('opens share management from the organize menu on empty boards at normal and narrow widths', async ({
  page,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const toolbar = page.getByRole('group', { name: '画布工具栏' });
  const organize = toolbar.getByRole('button', { name: '整理', exact: true });
  const trigger = toolbar.getByRole('button', { name: '共享管理', exact: true });
  const dialog = page.getByRole('dialog', { name: '共享管理' });
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 760 });
    await organize.click();
    await expect(trigger).toBeInViewport();
    await trigger.click();
    await expect(dialog.getByText('没有有效共享。')).toBeVisible();
    await dialog.getByRole('button', { name: '关闭', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(organize).toBeFocused();
  }
});

test('keeps card contents readable up close and zone names readable in the overview', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const notes = join(folder.root, 'notes');
    const assets = join(folder.root, 'assets');
    await Promise.all([mkdir(notes), mkdir(assets)]);
    const makeZone = (
      title: string,
      x: number,
      y: number,
      width: number,
      height: number,
    ): Zone => ({ id: randomUUID(), title, x, y, width, height });
    const makers = makeZone('极客与创客', 78, 64, 772, 615);
    const references = makeZone('参考资料', 888, 64, 474, 615);
    const reading = makeZone('待阅读', 1560, 64, 570, 615);
    const research = makeZone('项目调研', 78, 730, 1010, 590);
    const archive = makeZone('归档', 1135, 730, 845, 590);
    const contentId = randomUUID();
    const imageId = randomUUID();
    const fileId = randomUUID();
    const archived = Buffer.from('fixture');
    const board: BoardState = {
      schemaVersion: 1,
      boardId: randomUUID(),
      revision: 0,
      zones: [makers, references, reading, research, archive],
      nodes: [
        {
          id: randomUUID(),
          kind: 'link',
          zoneId: makers.id,
          x: 118,
          y: 137,
          width: 336,
          height: 152,
          url: 'https://example.com/printing',
          title: '3D 打印资料库',
          description: '收录喷嘴校准、材料选型和开源打印机项目。',
          favicon: null,
        },
        {
          id: randomUUID(),
          kind: 'markdown',
          zoneId: makers.id,
          x: 118,
          y: 331,
          width: 320,
          height: 220,
          name: '打印工作笔记.md',
          contentId,
        },
        {
          id: randomUUID(),
          kind: 'image',
          zoneId: makers.id,
          x: 470,
          y: 331,
          width: 340,
          height: 240,
          name: '校准色板.png',
          asset: { id: imageId, ext: 'png' },
        },
        {
          id: randomUUID(),
          kind: 'file',
          zoneId: references.id,
          x: 924,
          y: 137,
          width: 320,
          height: 112,
          name: '材料规格 PDF.pdf',
          bytes: archived.length,
          asset: { id: fileId, ext: 'bin' },
        },
        ...[reading, research, archive].map((zone) => ({
          id: randomUUID(),
          kind: 'link' as const,
          zoneId: zone.id,
          x: zone.x + 30,
          y: zone.y + 73,
          width: 336,
          height: 152,
          url: 'https://example.com/notes',
          title: zone.title,
          favicon: null,
        })),
      ],
    };
    await Promise.all([
      writeFile(join(folder.root, 'board.json'), JSON.stringify(board)),
      writeFile(
        join(notes, `${contentId}.md`),
        '# 打印前检查\n\n先调平热床，再核对喷嘴温度。\n\n- 材料：PLA\n- 层高：0.2 mm',
      ),
      writeFile(join(assets, `${imageId}.png`), fixturePng),
      writeFile(join(assets, `${fileId}.bin`), archived),
    ]);
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const canvas = page.getByRole('region', { name: '画布' });
    const makerLabel = canvas.getByRole('button', { name: '移动分区 极客与创客' });
    const farLabel = canvas.getByRole('button', { name: '移动分区 待阅读' });
    const note = canvas.getByRole('article', { name: '打印工作笔记.md' });
    await expect(canvas.getByText('收录喷嘴校准、材料选型和开源打印机项目。')).toBeInViewport();
    await expect(note.getByText('先调平热床，再核对喷嘴温度。')).toBeInViewport();
    await expect(canvas.getByRole('img', { name: '画布图片' })).toBeInViewport();
    await expect(canvas.getByText('材料规格 PDF.pdf')).toBeInViewport();
    await expect(farLabel).not.toBeInViewport();
    const nearLabel = await makerLabel.boundingBox();
    if (!nearLabel) throw new Error('The nearby zone title must be visible');
    await page.screenshot({ path: testInfo.outputPath('workspace-close.png') });

    await canvas.hover({ position: { x: 500, y: 225 } });
    await page.mouse.wheel(0, 640);
    await expect(canvas).toHaveAttribute('data-overview', 'true');
    await expect(page.getByText('总览', { exact: true })).toBeVisible();
    await expect(note).toHaveAttribute('data-simple', 'true');
    await expect(makerLabel.locator('.overview-count')).toHaveText('3 张');
    await expect(note.getByText('先调平热床，再核对喷嘴温度。')).toHaveCount(0);
    for (const title of board.zones.map((zone) => zone.title)) {
      await expect(canvas.getByRole('button', { name: `移动分区 ${title}` })).toBeInViewport();
    }
    const farSize = await makerLabel.boundingBox();
    expect(farSize?.height).toBeGreaterThanOrEqual(nearLabel.height - 1);
    await page.screenshot({ path: testInfo.outputPath('workspace-overview.png') });
    await page.getByRole('button', { name: '复位' }).click();
    await expect(note.getByText('先调平热床，再核对喷嘴温度。')).toBeInViewport();
    await page.setViewportSize({ width: 1100, height: 760 });
    await expect
      .poll(async () => (await page.locator('.workspace-header').boundingBox())?.height)
      .toBeLessThan(80);
    for (const name of ['编辑模式', '浏览模式']) {
      await expect(page.getByRole('button', { name, exact: true })).toBeInViewport();
    }
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});

test('exposes file and titled-link import in the toolbar at a narrow viewport', async ({
  page,
  fixtureBoard,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const toolbar = page.getByRole('group', { name: '画布工具栏' });
  const importButton = toolbar.getByRole('button', { name: '导入', exact: true });
  await expect(page.getByRole('combobox', { name: '画布', exact: true })).toBeInViewport();
  await expect(toolbar.getByRole('button', { name: '搜索画布' })).toBeInViewport();
  await expect(toolbar.getByRole('button', { name: '整理', exact: true })).toBeInViewport();

  await importButton.click();
  const chooser = page.waitForEvent('filechooser');
  await toolbar.getByRole('button', { name: '导入文件' }).click();
  await (
    await chooser
  ).setFiles({
    name: '工具栏导入.md',
    mimeType: 'text/markdown',
    buffer: Buffer.from('# 工具栏导入成功'),
  });
  await expect(page.getByRole('heading', { name: '工具栏导入成功' })).toBeInViewport();
  await importButton.click();
  await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();
  await toolbar.getByLabel('网址', { exact: true }).fill('https://example.com/workspace');
  await toolbar.getByLabel(/自定义标题/).fill('工具栏的网址');
  const linkForm = await toolbar.locator('form').boundingBox();
  expect(linkForm && linkForm.x + linkForm.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: testInfo.outputPath('workspace-narrow.png') });
  await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();
  await expect(page.getByRole('link', { name: '工具栏的网址' })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
