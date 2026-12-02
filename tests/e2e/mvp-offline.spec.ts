import { expect, type Page } from '@playwright/test';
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
  request,
}) => {
  const folder = await temporaryBoard(false);
  const title = '离线验收便签';
  const link = 'https://example.org/offline-release';
  const zone = {
    id: '123e4567-e89b-42d3-a456-426614174099',
    title: '离线整理',
    x: 65,
    y: 145,
    width: 1050,
    height: 360,
  };
  try {
    const started = await startBoard(folder.root, { init: true, offline: true });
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
      await page.getByLabel('Markdown 原文').fill(`# ${title}\n\n内容保存在本机。`);
      await page.getByRole('button', { name: '保存便签' }).click();
      const note = page.getByRole('article', { name: 'Markdown 便签' });
      await expect(note.getByRole('heading', { name: title })).toBeVisible();

      const box = await note.boundingBox();
      if (!box) throw new Error('The created note must be visible');
      await page.mouse.move(box.x + 65, box.y + 85);
      await page.mouse.down();
      await page.mouse.move(box.x + 100, box.y + 125, { steps: 5 });
      const moved = page.waitForResponse((response) => response.url().endsWith('/batch-arrange'));
      await page.mouse.up();
      expect(await (await moved).json()).toEqual({ revision: 2, changed: true });
      await expect(page.getByRole('button', { name: '新建便签' })).toBeEnabled();

      await paste(page, 'image', fixturePng.toString('base64'));
      await expect(page.getByRole('img', { name: '画布图片' })).toBeVisible();
      await expect(page.getByRole('button', { name: '新建便签' })).toBeEnabled();

      const preview = page.waitForResponse((response) =>
        response.url().endsWith('/refresh-preview'),
      );
      await paste(page, 'url', link);
      expect(await (await preview).json()).toMatchObject({
        changed: false,
        outcome: 'unavailable',
      });
      await expect(page.getByRole('link', { name: 'example.org' })).toHaveAttribute('href', link);

      const headers = { Authorization: `Bearer ${started.agentToken}` };
      const before = (await (
        await request.get(`${started.origin}/api/v1/snapshot`, { headers })
      ).json()) as BoardSnapshot;
      expect(before.board.nodes.map(({ kind }) => kind)).toEqual(['markdown', 'image', 'link']);
      expect(before.markdownSummaries[0]?.text).toBe(`${title} 内容保存在本机。`);
      const arranged = await request.post(`${started.origin}/api/v1/batch-arrange`, {
        headers,
        data: {
          expectedRevision: before.board.revision,
          zoneOps: [{ op: 'upsert', zone }],
          moves: before.board.nodes.map(({ id }, index) => ({
            nodeId: id,
            x: 95 + index * 355,
            y: 205,
            zoneId: zone.id,
          })),
        },
      });
      expect(await arranged.json()).toEqual({ revision: 5, changed: true });
      await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
      await expect(note).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 95, 205)');
      committed = (await (
        await request.get(`${started.origin}/api/v1/snapshot`, { headers })
      ).json()) as BoardSnapshot;
      expect(committed.board.nodes.every((node) => node.zoneId === zone.id)).toBe(true);
    } finally {
      await started.stop('SIGKILL');
    }

    await clearTestLock(folder.root);
    const reopened = await startBoard(folder.root, { offline: true });
    try {
      const result = await request.get(`${reopened.origin}/api/v1/snapshot`, {
        headers: { Authorization: `Bearer ${reopened.agentToken}` },
      });
      expect(await result.json()).toEqual(committed);
      await page.goto(reopened.origin);
      await connect(page, reopened.token);
      await expect(page.getByRole('heading', { name: title })).toBeVisible();
      const image = page.getByRole('img', { name: '画布图片' });
      await expect
        .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
        .toBe(16);
      await expect(page.getByRole('link', { name: 'example.org' })).toHaveAttribute('href', link);
      await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
    } finally {
      await reopened.stop();
    }
  } finally {
    await folder.dispose();
  }
});
