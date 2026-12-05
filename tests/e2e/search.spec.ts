import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  BOARDS_PATH,
  BOARD_SEARCH_PATH,
  NODES_PATH,
  type BoardState,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('locates and highlights an off-screen 3D printing card and searches the Markdown tail on the current board', async ({
  page,
  request,
}) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const notes = join(folder.root, 'notes');
    const assets = join(folder.root, 'assets');
    await Promise.all([mkdir(notes), mkdir(assets)]);
    const linkId = randomUUID();
    const zoneId = randomUUID();
    const noteId = randomUUID();
    const contentId = randomUUID();
    const assetId = randomUUID();
    const tail = '喷嘴温度只记录在文末';
    const original = `# 维护记录\n\n${'这是便签前半部的文字。'.repeat(170)}\n\n复查说明：${tail}。`;
    const board: BoardState = {
      schemaVersion: 1,
      boardId: randomUUID(),
      revision: 0,
      zones: [{ id: zoneId, title: '极客与创客', x: 12000, y: -6800, width: 650, height: 430 }],
      nodes: [
        {
          id: linkId,
          kind: 'link',
          url: 'https://example.test/maker-3d-forum',
          title: '3D 打印交流',
          favicon: null,
          x: 12100,
          y: -6700,
          width: 336,
          height: 152,
          zoneId,
        },
        {
          id: noteId,
          kind: 'markdown',
          contentId,
          name: '打印机维护.md',
          x: -18000,
          y: 8400,
          width: 320,
          height: 220,
          zoneId: null,
        },
        {
          id: randomUUID(),
          kind: 'file',
          name: '校准手册.pdf',
          asset: { id: assetId, ext: 'bin' },
          bytes: 3,
          x: 12100,
          y: -6490,
          width: 320,
          height: 112,
          zoneId,
        },
      ],
    };
    const manifest = JSON.stringify(board);
    const manifestPath = join(folder.root, 'board.json');
    await Promise.all([
      writeFile(manifestPath, manifest),
      writeFile(join(notes, `${contentId}.md`), original),
      writeFile(join(assets, `${assetId}.bin`), 'pdf'),
    ]);

    app = await startBoard(folder.root);
    const migratedManifest = await readFile(manifestPath, 'utf8');
    const { origin, token } = app;
    const headers = { Authorization: `Bearer ${token}` };
    expect((await request.get(`${origin}${BOARD_SEARCH_PATH}?q=printing`)).status()).toBe(401);
    expect((await request.get(`${origin}${BOARD_SEARCH_PATH}?q=%20`, { headers })).status()).toBe(
      422,
    );
    await page.goto(origin);
    await connect(page, token);

    const link = page.locator(`[data-node-id="${linkId}"]`);
    const note = page.locator(`[data-node-id="${noteId}"]`);
    const zone = page.locator(`[data-zone-region="${zoneId}"]`);
    const dialog = page.getByRole('dialog', { name: '搜索当前画布' });
    const input = dialog.getByRole('searchbox', { name: '搜索关键词' });
    const results = dialog.getByRole('list', { name: '搜索结果' });
    const openSearch = () => page.getByRole('button', { name: '搜索画布' }).click();

    await expect(link).toHaveCount(0);
    await openSearch();
    await input.fill('3D 打印');
    const hit = results.getByRole('button', { name: /3D 打印交流/ });
    await expect(hit).toContainText('极客与创客');
    await expect(hit.locator('mark')).toHaveText('3D 打印');
    await hit.click();
    await expect(dialog).toHaveCount(0);
    await expect(link).toBeInViewport({ ratio: 0.99 });
    await expect(link).toHaveAttribute('data-search-highlight', 'true');
    await expect(link).toHaveCSS('outline-style', 'solid');

    await openSearch();
    await input.fill('MAKER-3D-FORUM');
    await expect(results.locator('mark')).toHaveText('maker-3d-forum');
    await input.fill('校准手册.pdf');
    await expect(results.getByRole('button')).toContainText('校准手册.pdf');
    await input.fill('极客与创客');
    await results.getByRole('button', { name: /极客与创客/ }).click();
    await expect(zone).toBeInViewport({ ratio: 0.99 });
    await expect(zone).toHaveAttribute('data-search-highlight', 'true');

    await expect(note).toHaveCount(0);
    await openSearch();
    await input.fill('不会找到的关键词');
    await input.fill(tail);
    const noteHit = results.getByRole('button', { name: /打印机维护.md/ });
    await expect(noteHit).toContainText('复查说明');
    await expect(noteHit.locator('mark')).toHaveText(tail);
    await noteHit.click();
    await expect(note).toBeInViewport({ ratio: 0.99 });
    await expect(note).toHaveAttribute('data-search-highlight', 'true');
    expect(await readFile(manifestPath, 'utf8')).toBe(migratedManifest);

    await openSearch();
    await expect(noteHit).toBeVisible();
    const update = await request.put(`${origin}${NODES_PATH}/${noteId}/markdown`, {
      headers,
      data: { expectedRevision: 0, markdown: '## 已替换正文' },
    });
    expect(update.ok()).toBe(true);
    await expect(dialog.getByRole('status')).toHaveText('没有匹配项。');
    await input.fill('已替换正文');
    await expect(results.locator('mark')).toHaveText('已替换正文');
    await input.press('Escape');

    const created = await request.post(`${origin}${BOARDS_PATH}`, {
      headers,
      data: { title: '另一个画布' },
    });
    expect(created.ok()).toBe(true);
    // A fresh page loads the updated board list, then switching replaces the search state.
    await page.reload();
    await connect(page, token);
    await openSearch();
    await input.fill('3D 打印');
    await expect(results.locator('mark')).toHaveText('3D 打印');
    await input.press('Escape');
    await page.getByRole('combobox', { name: '画布', exact: true }).selectOption({
      label: '另一个画布',
    });
    await openSearch();
    await expect(input).toHaveValue('');
    await input.fill('3D 打印');
    await expect(dialog.getByRole('status')).toHaveText('没有匹配项。');
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});
