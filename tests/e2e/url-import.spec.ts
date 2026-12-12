import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
import { connect, test } from './board-fixture.js';

test('reviews duplicate pastes, drops and HTML bookmarks without deleting existing links', async ({
  page,
  fixtureBoard: { root, app },
}) => {
  const read = async () =>
    BoardState.parse(JSON.parse(await readFile(join(root, 'board.json'), 'utf8')));
  await page.goto(app.origin);
  await connect(page, app.token);
  const surface = page.getByRole('region', { name: '画布', exact: true });
  const original = 'HTTPS://ExamPle.test:443/report?p=1#tab';
  const normalized = 'https://example.test/report?p=1#tab';
  async function send(url: string, drop = false) {
    await surface.evaluate(
      (element, { url, drop }) => {
        element.focus();
        const data = new DataTransfer();
        data.setData(drop ? 'text/uri-list' : 'text/plain', url);
        element.dispatchEvent(
          drop
            ? new DragEvent('drop', {
                dataTransfer: data,
                bubbles: true,
                cancelable: true,
                clientX: 400,
                clientY: 360,
              })
            : new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
        );
      },
      { url, drop },
    );
  }
  await send(original);
  await expect.poll(async () => (await read()).revision).toBe(1);
  const board = await read();
  const first = board.nodes.at(-1)!;
  expect(first).toMatchObject({ url: normalized, originalUrl: original });
  const card = page.locator('[data-node-id="' + first.id + '"]');
  await expect(card).toBeVisible();
  const review = page.getByRole('dialog', { name: '核对网址' });
  await send(normalized, true);
  await review.getByText('定位已有卡片').click();
  await expect(card).toHaveAttribute('data-search-highlight', 'true');
  await send(normalized);
  await review.getByText('跳过', { exact: true }).click();
  expect(await read()).toEqual(board);
  await send(normalized, true);
  await review.getByText('仍然添加', { exact: true }).click();
  await expect.poll(async () => (await read()).revision).toBe(2);
  await page.getByRole('button', { name: '导入', exact: true }).click();
  const picker = page.waitForEvent('filechooser');
  await page.getByText('导入 HTML 书签').click();
  await (
    await picker
  ).setFiles({
    name: 'bookmarks.html',
    mimeType: 'text/html',
    buffer: Buffer.from(`<DL><DT><H3>中文</H3><DL>
<DT><A HREF="${original}">旧卡</A>
<DT><A HREF="https://example.test/b">新网址</A>
<DT><A HREF="https://EXAMPLE.test:443/b">同批</A>
<DT><A HREF="javascript:alert(1)">拒绝</A></DL></DL>`),
  });
  await expect(review).toContainText('新网址 1 · 重复 2 · 无效 1');
  await expect(review).toContainText('与本批第 2 条重复');
  await review.getByText('跳过重复并添加新网址').click();
  await expect(page.getByText('新增 1 · 跳过 2 · 失败 1')).toBeVisible();
  const after = await read();
  expect(after.nodes).toHaveLength(board.nodes.length + 2);
  expect(after.nodes).toContainEqual(first);
  expect(after.nodes.at(-1)).toMatchObject({ title: '新网址', url: 'https://example.test/b' });
});
