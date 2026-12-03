import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState } from '../../shared/src/board.js';
import { GRID_SIZE } from '../../shared/src/geometry.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('imports and manages Markdown and images, snapping placement and drag to the grid', async ({
  page,
}) => {
  const board = await temporaryBoard(false);
  const source = await temporaryBoard(false);
  const name = '已有笔记.md';
  const imageName = '已有图片.png';
  const original = '\uFEFF# 外部笔记\r\n\r\n初始内容\r\n';
  const updated = '# 已编辑的副本\n\n原始文件仍在。';
  const notePath = join(source.root, name);
  const imagePath = join(source.root, imageName);
  try {
    await writeFile(notePath, original);
    await writeFile(imagePath, fixturePng);
    const app = await startBoard(board.root, { init: true });
    try {
      const state = async () =>
        BoardState.parse(JSON.parse(await readFile(join(board.root, 'board.json'), 'utf8')));
      await page.goto(app.origin);
      await connect(page, app.token);
      const canvas = page.getByRole('region', { name: '画布' });
      const grid = page.getByRole('button', { name: '网格对齐' });
      await grid.click();
      await expect(grid).toHaveAttribute('aria-pressed', 'true');
      const files = [
        { name, base64: (await readFile(notePath)).toString('base64'), type: 'text/markdown' },
        {
          name: imageName,
          base64: (await readFile(imagePath)).toString('base64'),
          type: 'image/png',
        },
      ];
      await canvas.evaluate((element, incoming) => {
        const transfer = new DataTransfer();
        for (const file of incoming) {
          const bytes = Uint8Array.from(atob(file.base64), (value) => value.charCodeAt(0));
          transfer.items.add(new File([bytes], file.name, { type: file.type }));
        }
        const { left, top } = element.getBoundingClientRect();
        element.dispatchEvent(
          new DragEvent('drop', {
            bubbles: true,
            cancelable: true,
            dataTransfer: transfer,
            clientX: left + 223,
            clientY: top + 181,
          }),
        );
      }, files);
      const note = page.getByRole('article', { name });
      const image = page.locator('.canvas-node-image');
      await expect(note.getByRole('heading', { name: '外部笔记' })).toBeVisible();
      await expect(note.getByText(name, { exact: true })).toBeVisible();
      await expect(image.getByText(imageName, { exact: true })).toBeVisible();
      await expect(image.getByRole('img')).toBeVisible();
      const saved = (await state()).nodes;
      const [noteNode, imageNode] = saved;
      if (noteNode?.kind !== 'markdown' || imageNode?.kind !== 'image')
        throw new Error('Both imported nodes must exist');
      expect(await readFile(join(board.root, 'notes', `${noteNode.contentId}.md`), 'utf8')).toBe(
        original,
      );
      for (const node of saved) {
        expect(node.x % GRID_SIZE).toBe(0);
        expect(node.y % GRID_SIZE).toBe(0);
      }

      await note.getByRole('button', { name: '导出 MD' }).click();
      await expect(page.getByText(`已导出到 exports/${name}`)).toBeVisible();
      await note.getByRole('button', { name: '编辑' }).click();
      await page.getByLabel('Markdown 原文').fill(updated);
      await page.getByRole('button', { name: '保存便签' }).click();
      await expect(note.getByRole('heading', { name: '已编辑的副本' })).toBeVisible();
      await note.getByRole('button', { name: '导出 MD' }).click();
      await expect(page.getByText('已导出到 exports/已有笔记 (2).md')).toBeVisible();
      expect(await readFile(join(board.root, 'exports', name), 'utf8')).toBe(original);
      expect(await readFile(join(board.root, 'exports', '已有笔记 (2).md'), 'utf8')).toBe(updated);
      expect(await readFile(notePath, 'utf8')).toBe(original);

      const box = await note.boundingBox();
      if (!box) throw new Error('The imported note must be visible');
      await page.mouse.move(box.x + 40, box.y + 135);
      await page.mouse.down();
      await page.mouse.move(box.x + 85, box.y + 162, { steps: 4 });
      await page.mouse.up();
      await expect.poll(async () => (await state()).nodes[0]?.x).toBe(noteNode.x + GRID_SIZE);
      await expect(page.getByRole('button', { name: '新建便签' })).toBeEnabled();

      await image.getByRole('button', { name: '导出图片' }).click();
      await expect(page.getByText(`已导出到 exports/${imageName}`)).toBeVisible();
      expect(await readFile(join(board.root, 'exports', imageName))).toEqual(
        await readFile(join(board.root, 'assets', `${imageNode.asset.id}.png`)),
      );
      page.once('dialog', (dialog) => dialog.accept());
      await image.getByRole('button', { name: '删除图片' }).click();
      await expect(image).toHaveCount(0);
      expect(await readFile(imagePath)).toEqual(fixturePng);

      await page.reload();
      await connect(page, app.token);
      await expect(grid).toHaveAttribute('aria-pressed', 'true');
      await expect(note.getByRole('heading', { name: '已编辑的副本' })).toBeVisible();
      await expect(image).toHaveCount(0);
    } finally {
      await app.stop();
    }
  } finally {
    await board.dispose();
    await source.dispose();
  }
});
