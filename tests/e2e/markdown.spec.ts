import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState, fitsZoneContent, intersects } from '../../shared/src/index.js';
import { expect, type Locator } from '@playwright/test';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

async function doubleClickNote(note: Locator) {
  await note.dblclick({ position: { x: 100, y: 90 } });
}

test('creates, previews, discards, saves, reopens exact Markdown after restart, and deletes it', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const noteHeading = 'Windows 重启验证';
  const initial = `# ${noteHeading}\n\n首版 🗺️\n`;
  const saved = `# ${noteHeading}\n\n- 保存后的中文与 Emoji 🎉\n- **实时预览**\n\n[参考网页](https://example.test/reference)\n\n![外部图](https://preview-test.invalid/image.png)\n\n<aside>隐藏的原始 HTML</aside>\n`;
  let imageRequests = 0;
  await page.route('https://preview-test.invalid/**', async (route) => {
    imageRequests++;
    await route.abort();
  });
  const initialPage = await page.goto(app.origin);
  expect(initialPage?.headers()['content-security-policy']).toContain("object-src 'none'");
  await connect(page, app.token);

  await page.getByRole('button', { name: '新建便签' }).click();
  const dialog = page.getByRole('dialog');
  const source = dialog.getByLabel('Markdown 原文');
  const preview = dialog.getByRole('region', { name: '实时预览' });
  await dialog.getByRole('button', { name: '分栏' }).click();
  await source.fill(initial);
  await expect(preview.getByRole('heading', { name: noteHeading })).toBeVisible();
  const beforeCreation = await request.get(`${app.origin}/api/v1/board`, {
    headers: { Authorization: `Bearer ${app.token}` },
  });
  expect((await beforeCreation.json()).revision).toBe(0);
  const creation = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && response.url().endsWith('/nodes/markdown'),
  );
  await dialog.getByRole('button', { name: '保存便签' }).click();
  const created = await (await creation).json();
  expect(created).toMatchObject({ revision: 1, changed: true });
  const id: string = created.node.id;
  const card = page
    .locator('article.canvas-node-markdown')
    .filter({ has: page.getByRole('heading', { name: noteHeading }) });
  await expect(card.getByText('首版 🗺️')).toBeVisible();

  await doubleClickNote(card);
  await dialog.getByRole('button', { name: '分栏' }).click();
  await expect(source).toHaveValue(initial);
  await source.fill('# 准备放弃的改动');
  await expect(preview.getByRole('heading', { name: '准备放弃的改动' })).toBeVisible();
  await dialog.getByRole('button', { name: '放弃' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(card.getByText('首版 🗺️')).toBeVisible();

  await doubleClickNote(card);
  await dialog.getByRole('button', { name: '分栏' }).click();
  await source.fill(saved);
  await expect.poll(async () => (await source.boundingBox())?.height).toBeGreaterThan(370);
  await dialog.getByLabel('便签质感').selectOption('ruled');
  await dialog.getByLabel('阅读皮肤').selectOption('warm');
  await expect(preview.locator('[data-theme="warm"]')).toBeVisible();
  await dialog.getByRole('button', { name: '仅预览' }).click();
  await expect(source).toBeHidden();
  await dialog.getByRole('button', { name: '源码' }).click();
  await expect(source).toHaveValue(saved);
  await dialog.getByRole('button', { name: '分栏' }).click();
  await expect(preview.getByText('保存后的中文与 Emoji 🎉')).toBeVisible();
  await expect(preview.getByRole('link', { name: '参考网页' })).toHaveAttribute(
    'rel',
    'noopener noreferrer',
  );
  await expect(preview.locator('img, aside')).toHaveCount(0);
  const save = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().endsWith(`/nodes/${id}/markdown`),
  );
  await dialog.getByRole('button', { name: '保存便签' }).click();
  const edited = await (await save).json();
  expect(edited).toMatchObject({ revision: 2, changed: true, node: { id } });
  expect(edited.node.contentId).not.toBe(created.node.contentId);
  const savedFile = join(root, 'files', id, edited.node.name);
  expect(await readFile(savedFile)).toEqual(Buffer.from(saved));
  expect(edited.node.name).toBe(created.node.name);
  expect(imageRequests).toBe(0);

  await app.stop('SIGKILL');
  await clearTestLock(root);
  const restarted = await startBoard(root);
  try {
    await page.goto(restarted.origin);
    await connect(page, restarted.token);
    await expect(card.getByText('保存后的中文与 Emoji 🎉')).toBeVisible();
    await expect(card).toHaveAttribute('data-appearance', 'ruled');
    const diskResponse = await request.get(`${restarted.origin}/api/v1/nodes/${id}/markdown`, {
      headers: { Authorization: `Bearer ${restarted.token}` },
    });
    expect(await diskResponse.json()).toEqual({
      contentId: edited.node.contentId,
      markdown: saved,
    });
    await doubleClickNote(card);
    await expect(source).toHaveValue(saved);

    await dialog.getByRole('button', { name: '删除便签' }).click();
    const deletion = page.waitForResponse(
      (response) =>
        response.request().method() === 'DELETE' && response.url().endsWith(`/nodes/${id}`),
    );
    await dialog.getByRole('button', { name: '确认移入回收站' }).click();
    expect(await (await deletion).json()).toEqual({ revision: 3, changed: true });
    await expect(card).toHaveCount(0);
    await expect(readFile(savedFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(
      (
        await request.get(`${restarted.origin}/api/v1/nodes/${id}/markdown`, {
          headers: { Authorization: `Bearer ${restarted.token}` },
        })
      ).status(),
    ).toBe(404);
  } finally {
    await restarted.stop();
  }
});

test('keeps an edit draft after another tab saves and retries only after comparing the latest source', async ({
  page,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const card = page.locator('article.canvas-node-markdown').first();
  await doubleClickNote(card);
  await page.getByRole('button', { name: '源码' }).click();
  const draft = page.getByLabel('Markdown 原文');
  await draft.fill('# 我的未保存草稿');

  const otherPage = await page.context().newPage();
  try {
    await otherPage.goto(app.origin);
    await connect(otherPage, app.token);
    await doubleClickNote(otherPage.locator('article.canvas-node-markdown').first());
    await otherPage.getByRole('button', { name: '源码' }).click();
    await otherPage.getByLabel('Markdown 原文').fill('# 另一窗口的版本');
    const winning = otherPage.waitForResponse((response) => response.request().method() === 'PUT');
    await otherPage.getByRole('button', { name: '保存便签' }).click();
    expect((await winning).status()).toBe(200);

    await page.bringToFront();
    const conflicting = page.waitForResponse((response) => response.request().method() === 'PUT');
    await page.getByRole('button', { name: '保存便签' }).click();
    expect((await conflicting).status()).toBe(409);
    await expect(page.getByRole('alert')).toHaveText('画布已被其他窗口更新，草稿仍保留。');
    await expect(draft).toHaveValue('# 我的未保存草稿');
    await expect(page.getByRole('button', { name: '保存草稿到当前版本' })).toHaveCount(0);
    await page.getByRole('button', { name: '查看最新原文' }).click();
    await expect(page.getByLabel('最新原文')).toHaveText('# 另一窗口的版本');
    await expect(draft).toHaveValue('# 我的未保存草稿');

    const retry = page.waitForResponse((response) => response.request().method() === 'PUT');
    await page.getByRole('button', { name: '保存草稿到当前版本' }).click();
    expect(await (await retry).json()).toMatchObject({ revision: 2, changed: true });
    await expect(card.getByRole('heading', { name: '我的未保存草稿' })).toBeVisible();
  } finally {
    await otherPage.close();
  }
});

for (const mode of ['normal', 'zoomed out', 'zone'])
  test(
    'avoids earlier cards on five toolbar notes, mode ' + mode,
    async ({ page, fixtureBoard: { app, root } }) => {
      await page.setViewportSize({ width: 1600, height: 1000 });
      const zone = { id: randomUUID(), title: '便签区', x: 610, y: 50, width: 760, height: 820 };
      if (mode === 'zone') {
        const response = await page.request.post(app.origin + '/api/v1/board/layout', {
          headers: { Authorization: 'Bearer ' + app.token },
          data: { expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] },
        });
        expect(response.ok()).toBe(true);
      }
      await page.goto(app.origin);
      await connect(page, app.token);
      if (mode === 'zone') await page.getByRole('button', { name: '移动分区 便签区' }).click();
      if (mode === 'zoomed out')
        await page.getByRole('button', { name: '缩小', exact: true }).click();
      const read = async () =>
        BoardState.parse(JSON.parse(await readFile(join(root, 'board.json'), 'utf8')));
      let before = await read();
      for (let i = 0; i < 5; i++) {
        await page.getByRole('button', { name: '新建便签' }).click();
        await page.getByRole('button', { name: '分栏' }).click();
        await page.getByLabel('Markdown 原文').fill('连续创建 ' + i);
        await page.getByRole('button', { name: '保存便签' }).click();
        await expect(page.getByRole('dialog')).toHaveCount(0);
        const after = await read();
        expect(after.nodes.slice(0, -1)).toEqual(before.nodes);
        const card = after.nodes.at(-1)!;
        expect(before.nodes.filter((n) => intersects(n, card))).toEqual([]);
        expect(card.zoneId).toBe(mode === 'zone' ? zone.id : null);
        if (mode === 'zone') expect(fitsZoneContent(zone, card)).toBe(true);
        await expect(page.locator('[data-node-id="' + card.id + '"]')).toBeInViewport({
          ratio: 0.99,
        });
        before = after;
      }
    },
  );

test('asks for another location when the viewport cannot fit a note', async ({
  page,
  fixtureBoard: { app, root },
}) => {
  await page.goto(app.origin);
  await connect(page, app.token);
  const path = join(root, 'board.json');
  const original = await readFile(path, 'utf8');
  for (let i = 0; i < 7; i++) await page.getByRole('button', { name: '放大', exact: true }).click();
  await page.getByRole('button', { name: '新建便签' }).click();
  await expect(page.getByText(/当前视口没有足够空位/)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(await readFile(path, 'utf8')).toEqual(original);
});
