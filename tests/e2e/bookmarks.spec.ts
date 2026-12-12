import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('groups links, records local star and open times, and reimports escaped HTML into an empty board', async ({
  page,
  fixtureBoard: { root, app },
}) => {
  test.setTimeout(60000);
  const read = async (dir: string) =>
    BoardState.parse(JSON.parse(await readFile(join(dir, 'board.json'), 'utf8')))
      .nodes.filter((n) => n.kind === 'link')
      .map((n) => [n.title, n.url])
      .sort();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const upload = async (buffer: Buffer) => {
    await button('导入').click();
    const next = page.waitForEvent('filechooser');
    await button('导入 HTML 书签').click();
    await (await next).setFiles({ name: '测试.html', mimeType: 'text/html', buffer });
  };
  await page.goto(app.origin);
  await connect(page, app.token);
  const title = '资料 & <示例> "甲"';
  await upload(
    Buffer.from(
      `<DL><DT><H3>中文目录</H3><DL><DT><A HREF="https://example.test/a?x=1&amp;y=2#tab">资料 &amp; &lt;示例&gt; "甲"</A><DT><A HREF="https://example.test/b">第二条</A><DT><A HREF="https://sub.example.test/">子域</A><DT><A HREF="https://example.test/b">重复</A><DT><A HREF="data:text/plain,1">不安全</A></DL></DL>`,
    ),
  );
  const review = page.getByRole('dialog', { name: '核对网址' });
  await expect(review).toContainText('中文目录');
  await expect(review).toContainText('新网址 3 · 重复 1 · 无效 1');
  await button('跳过重复并添加新网址').click();
  await expect(page.getByText('新增 3 · 跳过 1 · 失败 1')).toBeVisible();
  await button('逐项结果').click();
  const receipt = page.getByRole('dialog', { name: '书签导入结果' });
  await expect(receipt.getByText('已添加', { exact: true })).toHaveCount(3);
  await expect(receipt.getByText('跳过重复', { exact: true })).toHaveCount(1);
  await expect(receipt.getByText('失败 · 无效或不受支持的网址')).toHaveCount(1);
  await receipt.getByRole('button', { name: '关闭' }).click();
  const expected = await read(root);
  expect(expected).toContainEqual([title, 'https://example.test/a?x=1&y=2#tab']);
  await button('展开侧栏').click();
  const domain = page.getByLabel('按域名筛选');
  await expect(domain.locator('option')).toHaveText([
    '全部域名',
    'example.test（2）',
    'sub.example.test（1）',
  ]);
  await domain.selectOption('example.test');
  await expect(page.locator('.result-title')).toHaveCount(2);
  await button('收藏 ' + title).click();
  await page.locator('.result-title').filter({ hasText: title }).click();
  const card = page.getByRole('article', { name: title, exact: true });
  await card.getByRole('button', { name: '网址标题与摘要' }).click();
  const details = page.getByRole('dialog', { name: '网址标题与摘要' });
  await expect(details.getByText('未知', { exact: true })).toHaveCount(1);
  await button('关闭').click();
  await page.context().route('https://example.test/**', (route) => route.abort());
  const popup = page.waitForEvent('popup');
  await card.getByRole('link').click();
  await (await popup).close();
  await page.reload();
  await connect(page, app.token);
  await card.getByRole('button', { name: '网址标题与摘要' }).click();
  await expect(details).toBeVisible();
  await expect(details.getByText('未知', { exact: true })).toHaveCount(0);
  await button('关闭').click();
  await button('展开侧栏').click();
  const download = page.waitForEvent('download');
  await button('导出 HTML 书签（3）').click();
  const html = await readFile(await (await download).path());
  expect(html.toString()).toContain('资料 &amp; &lt;示例&gt;');
  const empty = await temporaryBoard(false);
  let other: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    other = await startBoard(empty.root, { init: true });
    expect(await read(empty.root)).toEqual([]);
    await page.goto(other.origin);
    await connect(page, other.token);
    await upload(html);
    await button('添加有效网址').click();
    await expect.poll(() => read(empty.root)).toEqual(expected);
  } finally {
    await other?.stop();
    await empty.dispose();
  }
});
