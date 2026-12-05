import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { connectMcp } from '../../server/test/mcp-client.js';
import type { BoardSnapshot } from '../../shared/src/board.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

async function paste(page: Page, kind: 'image' | 'url', value: string) {
  await page.getByRole('region', { name: '画布' }).evaluate(
    (element, data) => {
      const transfer = new DataTransfer();
      if (data.kind === 'image') {
        const bytes = Uint8Array.from(atob(data.value), (char) => char.charCodeAt(0));
        transfer.items.add(new File([bytes], 'release.png', { type: 'image/png' }));
      } else transfer.setData('text/plain', data.value);
      element.focus();
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
      );
    },
    { kind, value },
  );
}

test('runs creation, local media, Agent layout and a restart with the same isolated board', async ({
  page,
}) => {
  const folder = await temporaryBoard(false);
  const income = await temporaryBoard(false);
  const filename = '离线归档.txt';
  const fileContents = '供画布下载的资料';
  const title = '离线验收便签';
  const link = 'https://example.org/offline-release';
  const zone = {
    id: '123e4567-e89b-42d3-a456-426614174099',
    title: '离线整理',
    x: 65,
    y: 145,
    width: 1050,
    height: 490,
  };
  try {
    await writeFile(join(income.root, filename), fileContents);
    const started = await startBoard(folder.root, {
      init: true,
      offline: true,
      importRoot: income.root,
    });
    let committed: BoardSnapshot;
    try {
      await page.route('**/*', async (route) => {
        const target = new URL(route.request().url());
        if (target.hostname === '127.0.0.1' || target.origin.startsWith('http://127.0.0.1:'))
          await route.continue();
        else await route.abort();
      });
      await page.goto(started.origin);
      await connect(page, started.token);
      await page.getByRole('button', { name: '新建便签' }).click();
      await page.getByRole('button', { name: '源码' }).click();
      await page.getByLabel('Markdown 原文').fill(`# ${title}\n\n内容保存在本机。`);
      await page.getByRole('button', { name: '保存便签' }).click();
      const note = page
        .locator('article.canvas-node-markdown')
        .filter({ has: page.getByRole('heading', { name: title }) });
      await expect(note.getByRole('heading', { name: title })).toBeVisible();

      const box = await note.boundingBox();
      if (!box) throw new Error('The created note must be visible');
      await page.mouse.move(box.x + 65, box.y + 85);
      await page.mouse.down();
      await page.mouse.move(box.x + 100, box.y + 125, { steps: 5 });
      const moved = page.waitForResponse((response) => response.url().endsWith('/board/layout'));
      await page.mouse.up();
      expect(await (await moved).json()).toEqual({ revision: 2, changed: true });
      await expect(page.getByRole('button', { name: '新建便签' })).toBeEnabled();

      await paste(page, 'image', fixturePng.toString('base64'));
      await expect(page.getByRole('img', { name: '画布图片' })).toBeVisible();
      await expect(page.getByRole('button', { name: '新建便签' })).toBeEnabled();

      await paste(page, 'url', link);
      await expect(page.getByRole('link', { name: 'example.org' })).toHaveAttribute('href', link);

      const mcp = await connectMcp(folder.root);
      try {
        const before = await mcp.snapshot();
        expect(before.board.nodes.map(({ kind }) => kind)).toEqual(['markdown', 'image', 'link']);
        expect(before.markdownSummaries[0]?.text).toBe(`${title} 内容保存在本机。`);
        const imported = await mcp.importItems({
          expectedRevision: before.board.revision,
          items: [
            { kind: 'link', url: 'https://example.net/agent-offline', title: 'Agent 导入的网站' },
            { kind: 'file', path: filename },
          ],
        });
        expect(imported.data).toMatchObject({
          revision: 5,
          nodes: [{ kind: 'link' }, { kind: 'file', name: filename }],
        });
        await expect(page.getByRole('link', { name: 'Agent 导入的网站' })).toBeVisible();
        await expect(page.getByRole('article', { name: filename })).toBeVisible();
        const withImports = await mcp.snapshot();
        const arranged = await mcp.arrange({
          expectedRevision: withImports.board.revision,
          zoneOps: [{ op: 'upsert', zone }],
          moves: withImports.board.nodes.map(({ id }, index) => ({
            nodeId: id,
            x: 95 + (index % 3) * 355,
            y: index < 3 ? 205 : 475,
            zoneId: zone.id,
          })),
        });
        expect(arranged).toEqual({ revision: 6, changed: true });
        await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
        await expect(note).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 95, 205)');
        committed = await mcp.snapshot();
        expect(committed.board.nodes.every((node) => node.zoneId === zone.id)).toBe(true);
      } finally {
        await mcp.close();
      }
    } finally {
      await started.stop('SIGKILL');
    }

    await clearTestLock(folder.root);
    await expect(readFile(join(income.root, filename))).rejects.toMatchObject({ code: 'ENOENT' });
    const reopened = await startBoard(folder.root, { offline: true });
    try {
      const mcp = await connectMcp(folder.root);
      try {
        expect(await mcp.snapshot()).toEqual(committed);
      } finally {
        await mcp.close();
      }
      await page.goto(reopened.origin);
      await connect(page, reopened.token);
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
      const image = page.getByRole('img', { name: '画布图片' });
      await expect
        .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
        .toBe(16);
      await expect(page.getByRole('link', { name: 'example.org' })).toHaveAttribute('href', link);
      await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Agent 导入的网站' })).toHaveAttribute(
        'href',
        'https://example.net/agent-offline',
      );
      const file = committed.board.nodes.find(
        (node) => node.kind === 'file' && node.name === filename,
      );
      if (file?.kind !== 'file') throw new Error('Expected the Agent attachment');
      expect(await readFile(join(folder.root, 'files', file.id, file.name), 'utf8')).toBe(
        fileContents,
      );
      const attachmentCard = page.getByRole('article', { name: filename });
      await expect(attachmentCard.getByRole('button', { name: '下载文件' })).toHaveCount(0);
      await expect(
        attachmentCard.getByRole('button', { name: '在资源管理器中显示' }),
      ).toBeVisible();
      const website = page.getByRole('article', { name: 'Agent 导入的网站' });
      page.once('dialog', (dialog) => dialog.dismiss());
      await website.getByRole('button', { name: '删除网页卡片' }).click();
      await expect(website).toBeVisible();
      page.once('dialog', (dialog) => dialog.accept());
      await website.getByRole('button', { name: '删除网页卡片' }).click();
      await expect(website).toHaveCount(0);
      page.once('dialog', (dialog) => dialog.accept());
      await attachmentCard.getByRole('button', { name: '删除文件附件' }).click();
      await expect(attachmentCard).toHaveCount(0);
    } finally {
      await reopened.stop();
    }
  } finally {
    await folder.dispose();
    await income.dispose();
  }
});
