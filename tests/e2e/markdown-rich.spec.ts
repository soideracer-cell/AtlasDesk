import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { demoNodeId, demoNote, temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

async function openDemo(page: Page) {
  await page.locator('article.canvas-node-markdown').getByRole('button', { name: '编辑' }).click();
  return page.getByRole('dialog');
}

async function placeAtEnd(page: Page, block: Locator) {
  await block.click();
  await page.keyboard.press('End');
}

async function append(page: Page, block: Locator, text: string) {
  await placeAtEnd(page, block);
  await page.keyboard.insertText(text);
}

const details = [
  '',
  '',
  '## 工程记录',
  '',
  '- 无序条目',
  '',
  '3. 有序条目',
  '',
  '- [ ] 待办条目',
  '',
  '| 项目 | 进展 |',
  '| :--- | ---: |',
  '| 白板 | 进行中 |',
  '',
  '```ts',
  'const 标签 = "初稿";',
  '```',
  '',
  '',
].join('\n');

test('edits the existing demo note in rendered form and retains its structure and Chinese composition after restart', async ({
  page,
}) => {
  const board = await temporaryBoard();
  const noteFile = join(board.root, 'notes', demoNote);
  const seed = (await readFile(noteFile, 'utf8')).trimEnd();
  const original = Buffer.from('\uFEFF' + (seed + details).replace(/\r?\n/g, '\r\n'));
  await writeFile(noteFile, original);
  const app = await startBoard(board.root);
  try {
    await page.goto(app.origin);
    await connect(page, app.token);
    const boardFile = join(board.root, 'board.json');
    const boardBefore = await readFile(boardFile);
    const managedDirectory = join(board.root, 'files', demoNodeId);
    const managedFile = join(managedDirectory, '便签-123e4567.md');
    const notesBefore = await readdir(managedDirectory);
    const dialog = await openDemo(page);
    const rich = dialog.getByRole('textbox', { name: 'Markdown 正文' });
    await expect(rich).toBeEditable();
    await expect(rich.getByRole('heading', { name: 'AtlasDesk 示例便签' })).toBeVisible();
    await dialog.getByRole('button', { name: '源码' }).click();
    await expect(dialog.getByLabel('Markdown 原文')).toHaveValue(
      original.toString().replace(/\r\n/g, '\n'),
    );
    await dialog.getByRole('button', { name: '分栏' }).click();
    await expect(dialog.getByRole('region', { name: '实时预览' }).getByRole('table')).toBeVisible();
    await dialog.getByRole('button', { name: '仅预览' }).click();
    await expect(dialog.getByLabel('Markdown 原文')).toBeHidden();
    await dialog.getByRole('button', { name: '正文', exact: true }).click();
    await expect(rich).toBeEditable();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await readFile(managedFile)).toEqual(original);
    expect(await readdir(managedDirectory)).toEqual(notesBefore);
    expect(await readFile(boardFile)).toEqual(boardBefore);

    await openDemo(page);
    await append(page, rich.getByRole('heading', { name: '工程记录' }), '已更新');
    await append(page, rich.getByText('无序条目', { exact: true }), '已更新');
    await append(page, rich.getByText('有序条目', { exact: true }), '已更新');
    await rich.locator('li').filter({ hasText: '待办条目' }).locator('.unchecked').click();
    const cellText = rich.getByRole('cell', { name: '进行中' }).getByText('进行中');
    await cellText.click();
    // Set a text caret inside the table cell before testing input and persistence.
    await cellText.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      range.collapse(false);
      const selection = document.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.insertText('，已检查');
    await expect(rich.getByRole('cell', { name: '进行中，已检查' })).toBeVisible();
    await append(page, rich.locator('pre code'), ' // 已审核');

    await placeAtEnd(page, rich.getByText('这是 M1 画布上的可拖拽示例节点。其位置随画布保存。'));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.imeSetComposition', {
      text: '中文输入',
      selectionStart: 4,
      selectionEnd: 4,
    });
    await cdp.send('Input.insertText', { text: '中文输入' });
    await cdp.detach();
    await expect(rich.getByText('其位置随画布保存。中文输入')).toBeVisible();

    await dialog.getByRole('button', { name: '源码' }).click();
    const source = dialog.getByLabel('Markdown 原文');
    await expect(source).toHaveValue(/## 工程记录已更新/);
    await expect(source).toHaveValue(/\[x\] 待办条目/);
    await expect(source).toHaveValue(/```ts\nconst 标签 = "初稿"; \/\/ 已审核\n```/);
    await dialog.getByRole('button', { name: '正文', exact: true }).click();
    await expect(rich).toBeEditable();
    const saved = page.waitForResponse(
      (response) => response.request().method() === 'PUT' && response.url().endsWith('/markdown'),
    );
    await dialog.getByRole('button', { name: '保存便签' }).click();
    const result = await (await saved).json();
    expect(result).toMatchObject({ changed: true });
    await expect(dialog).toHaveCount(0);
    const savedFile = join(board.root, 'files', result.node.id, result.node.name);
    const savedBytes = await readFile(savedFile);
    expect(savedBytes.toString()).toContain('中文输入');
    expect(savedFile).toBe(managedFile);
    expect(await readFile(join(board.root, 'legacy-notes', demoNote))).toEqual(original);
    await expect(readFile(noteFile)).rejects.toMatchObject({ code: 'ENOENT' });

    await app.stop('SIGKILL');
    await clearTestLock(board.root);
    const restarted = await startBoard(board.root);
    try {
      await page.goto(restarted.origin);
      await connect(page, restarted.token);
      await openDemo(page);
      await expect(rich).toBeEditable();
      await expect(rich.getByRole('heading', { name: '工程记录已更新', level: 2 })).toBeVisible();
      await expect(rich.locator('ul').getByText('无序条目已更新', { exact: true })).toBeVisible();
      await expect(rich.locator('ol').getByText('有序条目已更新', { exact: true })).toBeVisible();
      await expect(
        rich.locator('li').filter({ hasText: '待办条目' }).locator('.checked'),
      ).toBeVisible();
      await expect(rich.getByRole('cell', { name: '进行中，已检查' })).toBeVisible();
      await expect(rich.locator('pre code')).toContainText('const 标签 = "初稿"; // 已审核');
      await expect(rich.getByText('其位置随画布保存。中文输入')).toBeVisible();
      await dialog.getByRole('button', { name: '放弃' }).click();
      expect(await readFile(savedFile)).toEqual(savedBytes);
    } finally {
      await restarted.stop();
    }
  } finally {
    await app.stop();
    await board.dispose();
  }
});

test('opens incompatible Markdown in source mode and preserves its original bytes', async ({
  page,
}) => {
  const { root, dispose } = await temporaryBoard();
  const original =
    '\uFEFF# AtlasDesk 示例便签\r\n\r\n<!-- 作者注释 -->\r\n\r\n内容[^说明]。\r\n\r\n[^说明]: 原作者的脚注\r\n';
  await writeFile(join(root, 'notes', demoNote), original);
  const app = await startBoard(root);
  try {
    const file = join(root, 'files', demoNodeId, '便签-123e4567.md');
    const boardFile = join(root, 'board.json');
    const boardBefore = await readFile(boardFile);
    await page.goto(app.origin);
    await connect(page, app.token);
    const dialog = await openDemo(page);
    const source = dialog.getByLabel('Markdown 原文');
    await expect(source).toHaveValue(original.replace(/\r\n/g, '\n'));
    await expect(dialog.getByRole('status')).toContainText('可继续编辑源码');
    await dialog.getByRole('button', { name: '正文', exact: true }).click();
    await expect(source).toBeEditable();
    await dialog.getByRole('button', { name: '放弃' }).click();
    expect(await readFile(file)).toEqual(Buffer.from(original));
    expect(await readFile(boardFile)).toEqual(boardBefore);

    await openDemo(page);
    await source.fill(original.replace('原作者的脚注', '编辑后的脚注').replace(/\r\n/g, '\n'));
    const saved = page.waitForResponse((response) => response.request().method() === 'PUT');
    await dialog.getByRole('button', { name: '保存便签' }).click();
    expect((await saved).ok()).toBe(true);
    await openDemo(page);
    await expect(source).toHaveValue(/\[\^说明\]: 编辑后的脚注/);
    expect(await readFile(file, 'utf8')).toContain('[^说明]: 编辑后的脚注');
    expect(await readFile(join(root, 'legacy-notes', demoNote))).toEqual(Buffer.from(original));
  } finally {
    await app.stop();
    await dispose();
  }
});

test('creates document blocks with the rendered editor toolbar', async ({ page, fixtureBoard }) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  await page.getByRole('button', { name: '新建便签' }).click();
  const dialog = page.getByRole('dialog');
  const rich = dialog.getByRole('textbox', { name: 'Markdown 正文' });
  const formats = dialog.getByRole('group', { name: '正文格式' });
  await expect(rich).toBeFocused();
  await formats.getByRole('button', { name: '一级标题' }).click();
  await page.keyboard.insertText('正文工具栏验证');
  await page.keyboard.press('Enter');
  await formats.getByRole('button', { name: '无序列表' }).click();
  await page.keyboard.insertText('列表文本');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await formats.getByRole('button', { name: '待办' }).click();
  await page.keyboard.insertText('待办文本');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await formats.getByRole('button', { name: '表格' }).click();
  await page.keyboard.insertText('表头');
  await rich.locator(':scope > p').last().click();
  await formats.getByRole('button', { name: '代码块' }).click();
  await page.keyboard.insertText('const 数据 = 1;');
  await expect(rich.getByRole('heading', { name: '正文工具栏验证' })).toBeVisible();
  await expect(rich.getByRole('columnheader', { name: '表头' })).toBeVisible();
  await expect(rich.locator('pre code')).toHaveText('const 数据 = 1;');
  await dialog.getByRole('button', { name: '源码' }).click();
  const source = dialog.getByLabel('Markdown 原文');
  await expect(source).toHaveValue(/[*-] 列表文本/);
  await expect(source).toHaveValue(/\[ \] 待办文本/);
  await dialog.getByRole('button', { name: '保存便签' }).click();
  await expect(page.getByRole('heading', { name: '正文工具栏验证' })).toBeVisible();
});
