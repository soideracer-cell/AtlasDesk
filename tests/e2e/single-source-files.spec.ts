import { createHash } from 'node:crypto';
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { BoardState, type ManagedFileNode, isManagedFile } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

test('moves a desktop drop and uses one managed file for editing, renaming and deleting', async () => {
  test.skip(process.platform !== 'win32', 'verifies Chromium file moves from the Windows desktop');
  test.setTimeout(90_000);
  const data = await temporaryBoard(!process.env.ATLASDESK_LEGACY_TEST_DATA);
  const sandbox = await temporaryBoard(false);
  const desktop = process.env.ATLASDESK_DROP_TEST_DIRECTORY ?? join(homedir(), 'Desktop');
  const outside = await mkdtemp(join(desktop, 'AtlasDesk-文件验收-'));
  const original = join(outside, 'AtlasDesk 移动验收.txt');
  if (await exists(original)) throw new Error('The external test path already exists');
  const profile = join(sandbox.root, 'chrome');
  let browser: Awaited<ReturnType<typeof chromium.launchPersistentContext>> | undefined;
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let createdOriginal = false;
  try {
    if (process.env.ATLASDESK_LEGACY_TEST_DATA)
      await cp(process.env.ATLASDESK_LEGACY_TEST_DATA, data.root, { recursive: true });
    await mkdir(join(profile, 'Default'), { recursive: true });
    // Isolated browser profile. Chromium uses this setting for file write permissions.
    await writeFile(
      join(profile, 'Default', 'Preferences'),
      JSON.stringify({
        profile: { default_content_setting_values: { file_system_write_guard: 1 } },
      }),
    );
    await writeFile(original, 'external origin\r\n', { flag: 'wx' });
    createdOriginal = true;
    await writeFile(
      join(data.root, 'external-tools.json'),
      JSON.stringify({
        txt: {
          executable: process.execPath,
          args: [
            '-e',
            'require("node:fs").appendFileSync(process.argv[1], "direct edit")',
            '--',
            '{file}',
          ],
        },
      }),
    );
    app = await startBoard(data.root, { offline: true, desktop: true, toolsRoot: data.root });
    browser = await chromium.launchPersistentContext(profile, {
      channel: process.env.ATLASDESK_E2E_CHANNEL,
      viewport: { width: 1450, height: 950 },
    });
    const page = browser.pages()[0]!;
    await page.goto(app.origin);
    await connect(page, app.token);
    const canvas = page.getByRole('region', { name: '画布' });
    const bounds = (await canvas.boundingBox())!;
    const client = await browser.newCDPSession(page);
    const event = {
      x: bounds.x + 280,
      y: bounds.y + 160,
      data: { items: [], files: [original], dragOperationsMask: 1 },
    };
    await client.send('Input.dispatchDragEvent', { type: 'dragEnter', ...event });
    await client.send('Input.dispatchDragEvent', { type: 'dragOver', ...event });
    await client.send('Input.dispatchDragEvent', { type: 'drop', ...event });
    const move = page.getByRole('button', { name: '移动到画布', exact: true });
    const card = page.getByRole('article', { name: 'AtlasDesk 移动验收.txt', exact: true });
    await expect(card.or(move)).toBeVisible();
    if (await move.isVisible()) await move.click();
    await expect(card).toBeVisible();
    await expect.poll(() => exists(original)).toBe(false);
    const state = async () =>
      BoardState.parse(JSON.parse(await readFile(join(data.root, 'board.json'), 'utf8')));
    const node = (await state()).nodes
      .filter(isManagedFile)
      .find(({ name }) => name === 'AtlasDesk 移动验收.txt')!;
    const directory = join(data.root, 'files', node.id);
    const managed = join(directory, node.name);
    expect(await readFile(managed, 'utf8')).toBe('external origin\r\n');
    if (process.platform === 'win32') {
      await card.getByRole('button', { name: '打开', exact: true }).click();
      await expect.poll(() => readFile(managed, 'utf8')).toBe('external origin\r\ndirect edit');
      await expect(card.getByText(/28 字节/)).toBeVisible();
    }
    expect(await readdir(directory)).toEqual([node.name]);
    await card.getByRole('button', { name: '改名' }).click();
    await page.getByRole('textbox', { name: '文件名' }).fill('移走后重命名.txt');
    await page.getByRole('button', { name: '保存名称' }).click();
    const renamed = page.getByRole('article', { name: '移走后重命名.txt', exact: true });
    await expect(renamed).toBeVisible();
    expect(await readdir(directory)).toEqual(['移走后重命名.txt']);
    await expect(renamed.getByRole('button', { name: '在资源管理器中显示' })).toBeVisible();
    await expect(renamed.getByRole('button', { name: /只读|导出|下载/ })).toHaveCount(0);
    page.once('dialog', (dialog) => void dialog.accept());
    await renamed.getByRole('button', { name: '删除文件附件' }).click();
    await expect(renamed).toHaveCount(0);
    expect(await exists(join(directory, '移走后重命名.txt'))).toBe(false);
    for (const folder of ['exports', 'working-copies', 'readonly-copies'])
      expect(await exists(join(data.root, folder))).toBe(false);
  } finally {
    await browser?.close();
    await app?.stop();
    if (createdOriginal) await unlink(original).catch(() => undefined);
    await rmdir(outside);
    await data.dispose();
    await sandbox.dispose();
  }
});

test('stores imported Markdown, images and a large PDF as original files and keeps the editor in one pane', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const data = await temporaryBoard();
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const small = await readFile(
      new URL('../fixtures/original-files/card-preview.pdf', import.meta.url),
    );
    const offset = small.indexOf(Buffer.from('xref\n'));
    if (offset < 0) throw new Error('Invalid PDF fixture');
    const padding = Buffer.from('% padding for a large local PDF\n'.repeat(900000));
    const footer = small
      .subarray(offset)
      .toString('latin1')
      .replace(/(startxref\s+)\d+/, (_match, prefix: string) => prefix + (offset + padding.length));
    const pdf = Buffer.concat([small.subarray(0, offset), padding, Buffer.from(footer, 'latin1')]);
    expect(pdf.length).toBeGreaterThan(25 * 1024 * 1024);
    const note = Buffer.from('\uFEFF# 已导入的便签\r\n内容\r\n');
    const image = await readFile(
      new URL('../fixtures/original-files/example.png', import.meta.url),
    );
    app = await startBoard(data.root, { offline: true });
    await page.setViewportSize({ width: 1450, height: 920 });
    await page.goto(app.origin);
    await connect(page, app.token);
    const state = async () =>
      BoardState.parse(JSON.parse(await readFile(join(data.root, 'board.json'), 'utf8')));
    const existingIds = new Set((await state()).nodes.map(({ id }) => id));
    const addedFiles = async () =>
      (await state()).nodes.filter(isManagedFile).filter(({ id }) => !existingIds.has(id));
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (
      await chooser
    ).setFiles([
      { name: '原始大文件.pdf', mimeType: 'application/pdf', buffer: pdf },
      { name: '同一份.md', mimeType: 'text/markdown', buffer: note },
      { name: '无边框.png', mimeType: 'image/png', buffer: image },
    ]);
    await expect.poll(async () => (await addedFiles()).length, { timeout: 30000 }).toBe(3);
    const files = await addedFiles();
    const path = ({ id, name }: ManagedFileNode) => join(data.root, 'files', id, name);
    const byName = (name: string) => files.find((node) => node.name === name)!;
    for (const [name, bytes] of [
      ['原始大文件.pdf', pdf],
      ['同一份.md', note],
      ['无边框.png', image],
    ] as const) {
      const file = path(byName(name));
      expect(digest(await readFile(file))).toBe(digest(bytes));
    }
    await expect(
      page
        .getByRole('article', { name: '原始大文件.pdf' })
        .getByRole('img', { name: 'PDF 首页缩略图' }),
    ).toBeVisible({ timeout: 15000 });
    await page.getByRole('button', { name: '搜索画布' }).click();
    await page.getByRole('searchbox', { name: '搜索关键词' }).fill('无边框.png');
    await page
      .getByRole('list', { name: '搜索结果' })
      .getByRole('button', { name: /无边框/ })
      .click();
    const picture = page.getByRole('article', { name: '无边框.png' });
    await expect(picture).toHaveCSS('border-top-width', '0px');
    await toolbar.getByRole('button', { name: '新建便签' }).click();
    const editor = page.getByRole('dialog', { name: '新建 Markdown 便签' });
    const prose = editor.locator('.ProseMirror');
    await expect(prose).toHaveCount(1);
    const content = (await prose.boundingBox())!;
    const workspace = (await editor.locator('.note-rich-workspace').boundingBox())!;
    expect(Math.abs(content.width - workspace.width)).toBeLessThan(3);
    await prose.fill('直接写入同一份 Markdown');
    await editor.getByRole('button', { name: /保存/ }).click();
    await expect(editor).toHaveCount(0);
    const created = (await addedFiles()).find((node) => !files.some(({ id }) => node.id === id))!;
    expect(await readFile(path(created), 'utf8')).toContain('直接写入同一份 Markdown');
    await page.getByRole('button', { name: '搜索画布' }).click();
    await page.getByRole('searchbox', { name: '搜索关键词' }).fill('同一份.md');
    await page
      .getByRole('list', { name: '搜索结果' })
      .getByRole('button', { name: /同一份/ })
      .click();
    const importedNote = page.getByRole('article', { name: '同一份.md', exact: true });
    await importedNote.getByRole('button', { name: '编辑', exact: true }).click();
    const editing = page.getByRole('dialog', { name: '编辑 Markdown 便签' });
    await editing.getByRole('button', { name: '源码', exact: true }).click();
    await editing.getByRole('textbox', { name: 'Markdown 原文' }).fill('# 直接保存到导入的 MD');
    await editing.getByRole('button', { name: /保存/ }).click();
    await expect(editing).toHaveCount(0);
    const notePath = path(byName('同一份.md'));
    await expect.poll(() => readFile(notePath, 'utf8')).toContain('直接保存到导入的 MD');
    expect(await readdir(join(data.root, 'files', byName('同一份.md').id))).toEqual(['同一份.md']);
    page.once('dialog', (dialog) => void dialog.accept());
    await importedNote.getByRole('button', { name: '删除便签' }).click();
    await expect(importedNote).toHaveCount(0);
    expect(await exists(notePath)).toBe(false);
    await app.stop();
    app = await startBoard(data.root, { offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    expect(await addedFiles()).toHaveLength(3);
    expect(await readdir(join(data.root, 'files', created.id))).toEqual([created.name]);
  } finally {
    await app?.stop();
    await data.dispose();
  }
});

test('deletes missing managed files from the canvas and keeps the board usable after restart', async ({
  page,
  request,
}) => {
  const data = await temporaryBoard();
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  async function connectDesktop() {
    app = await startBoard(data.root, { offline: true, desktop: true });
    const [, secret] = (
      await readFile(join(data.root, '.atlasdesk.lock', 'desktop.txt'), 'utf8')
    ).split('\n');
    const issued = await request.post(`${app.origin}/api/v1/ui-session/issue`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(issued.ok()).toBe(true);
    await page.goto(`${app.origin}/#launch=${await issued.text()}`);
    await expect(page.getByRole('region', { name: '画布' })).toBeVisible();
    return app;
  }

  try {
    const running = await connectDesktop();
    const imageName = `${'验收长文件名'.repeat(11)}.png`;
    const pdfName = '画布验收.pdf';
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (
      await chooser
    ).setFiles([
      {
        name: imageName,
        mimeType: 'image/png',
        buffer: await readFile(new URL('../fixtures/original-files/example.png', import.meta.url)),
      },
      {
        name: pdfName,
        mimeType: 'application/pdf',
        buffer: await readFile(
          new URL('../fixtures/original-files/card-preview.pdf', import.meta.url),
        ),
      },
    ]);
    const imageCard = page.getByRole('article', { name: imageName, exact: true });
    const pdfCard = page.getByRole('article', { name: pdfName, exact: true });
    const imageDelete = imageCard.getByRole('button', { name: '删除图片' });
    await expect(imageCard.getByRole('img', { name: '画布图片' })).toBeVisible();
    await expect(pdfCard).toBeVisible();
    const readState = async () =>
      BoardState.parse(JSON.parse(await readFile(join(data.root, 'board.json'), 'utf8')));
    const original = await readState();
    const image = original.nodes.filter(isManagedFile).find(({ name }) => name === imageName)!;
    const pdf = original.nodes.filter(isManagedFile).find(({ name }) => name === pdfName)!;
    const file = ({ id, name }: ManagedFileNode) => join(data.root, 'files', id, name);
    const cardBounds = (await imageCard.boundingBox())!;
    const buttonBounds = (await imageDelete.boundingBox())!;
    expect(buttonBounds.x + buttonBounds.width).toBeLessThanOrEqual(
      cardBounds.x + cardBounds.width,
    );
    await unlink(file(image));
    await unlink(file(pdf));
    await rmdir(join(data.root, 'files', pdf.id));

    await page.reload();
    await expect(imageCard.getByText('无法读取图片')).toBeVisible();
    page.once('dialog', (dialog) => void dialog.accept());
    const deletedImage = page.waitForResponse(
      (response) => response.request().method() === 'DELETE' && response.url().endsWith(image.id),
    );
    await imageDelete.click();
    expect((await deletedImage).status()).toBe(200);
    await expect(imageCard).toHaveCount(0);
    await running.stop();

    await connectDesktop();
    await expect(pdfCard).toBeVisible();
    page.once('dialog', (dialog) => void dialog.accept());
    await pdfCard.getByRole('button', { name: '删除文件附件' }).click();
    await expect(pdfCard).toHaveCount(0);
    expect((await readState()).nodes).toEqual(
      original.nodes.filter(({ id }) => id !== image.id && id !== pdf.id),
    );
    await app!.stop();

    await connectDesktop();
    await expect(imageCard).toHaveCount(0);
    await expect(pdfCard).toHaveCount(0);
  } finally {
    await app?.stop();
    await data.dispose();
  }
});
