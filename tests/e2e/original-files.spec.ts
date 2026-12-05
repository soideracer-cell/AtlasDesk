import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { ASSETS_PATH, BoardState, NODES_PATH } from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

const formats = [
  { ext: 'docx', name: '会议纪要.docx' },
  { ext: 'xlsx', name: '项目预算.xlsx' },
  { ext: 'pdf', name: '交付手册.pdf' },
] as const;

const extraFormats = [
  { ext: 'doc', name: '旧版合同.doc' },
  { ext: 'xls', name: '旧版预算.xls' },
  { ext: 'ppt', name: '旧版演示.ppt' },
  { ext: 'pptx', name: '项目汇报.pptx' },
  { ext: 'csv', name: '数据清单.csv' },
] as const;

async function prepareSources(
  root: string,
  sources: readonly { ext: string; name: string }[] = formats,
) {
  return Promise.all(
    sources.map(async ({ ext, name }) => {
      const source = new URL(`../fixtures/original-files/example.${ext}`, import.meta.url);
      const bytes = await readFile(source);
      const path = join(root, name);
      await writeFile(path, bytes);
      return { name, path, bytes };
    }),
  );
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function importFiles(page: Page, files: readonly { name: string; bytes: Buffer }[]) {
  const toolbar = page.getByRole('group', { name: '画布工具栏' });
  await toolbar.getByRole('button', { name: '导入', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
  await (
    await chooser
  ).setFiles(
    files.map(({ name, bytes }) => ({ name, mimeType: 'application/octet-stream', buffer: bytes })),
  );
}

async function renameCard(page: Page, name: string, displayName: string) {
  const card = page.getByRole('article', { name, exact: true });
  await card.getByRole('button', { name: '改名', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '修改文件名' });
  await dialog.getByRole('textbox', { name: '文件名' }).fill(displayName);
  await dialog.getByRole('button', { name: '保存名称' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('article', { name: displayName, exact: true })).toBeVisible();
}

test('imports Word, Excel and PDF through the browser and reads the same original bytes after an offline restart', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 880 });
  const folder = await temporaryBoard(false);
  const source = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const files = await prepareSources(source.root);
    const [word, excel, pdf] = files;
    if (!word || !excel || !pdf) throw new Error('Expected all three attachment fixtures');
    const manifest = join(folder.root, 'board.json');
    const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
    const zone = { id: randomUUID(), title: '项目文件', x: 64, y: 165, width: 385, height: 205 };
    app = await startBoard(folder.root, { init: true, offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    const agent = await connectMcp(folder.root);
    try {
      await agent.arrange({ expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] });
    } finally {
      await agent.close();
    }
    await expect(page.getByRole('group', { name: '项目文件' })).toBeVisible();

    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (await chooser).setFiles([word.path, pdf.path]);
    await expect(page.getByRole('article', { name: word.name })).toBeVisible();
    await expect(page.getByRole('article', { name: pdf.name })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: '导入', exact: true })).toBeEnabled();

    await page.getByRole('button', { name: '移动分区 项目文件' }).click();
    await importFiles(page, [excel]);
    await expect(page.getByRole('article', { name: excel.name })).toHaveAttribute(
      'data-zone-id',
      zone.id,
    );
    await expect(toolbar.getByRole('button', { name: '导入', exact: true })).toBeEnabled();
    const saved = await read();
    expect(saved.revision).toBe(4);
    for (const file of files) {
      const node = saved.nodes.find((entry) => entry.kind === 'file' && entry.name === file.name);
      expect(node).toMatchObject({
        kind: 'file',
        name: file.name,
        bytes: file.bytes.length,
        asset: { ext: 'bin' },
      });
      expect(await readFile(file.path)).toEqual(file.bytes);
    }

    await app.stop();
    await Promise.all(files.map((file) => unlink(file.path)));
    app = await startBoard(folder.root, { offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(page.locator('.canvas-node-file')).toHaveCount(3);
    await page.screenshot({ path: testInfo.outputPath('original-file-cards.png') });
    for (const file of files) {
      const card = page.getByRole('article', { name: file.name });
      await expect(card).toBeVisible();
      const node = saved.nodes.find((entry) => entry.kind === 'file' && entry.name === file.name)!;
      const stored = await readFile(join(folder.root, 'files', node.id, file.name));
      expect(digest(stored)).toBe(digest(file.bytes));
      expect(stored).toEqual(file.bytes);
    }
    await toolbar.getByRole('button', { name: '搜索画布', exact: true }).click();
    const search = page.getByRole('searchbox', { name: '搜索关键词' });
    await search.fill(excel.name);
    await page.getByRole('button', { name: /项目预算\.xlsx/ }).click();
    await expect(page.getByRole('article', { name: excel.name })).toHaveAttribute(
      'data-search-highlight',
      'true',
    );
    expect(await read()).toEqual(saved);
  } finally {
    await app?.stop();
    await Promise.all([folder.dispose(), source.dispose()]);
  }
});

test('the Agent moves Office, CSV and PDF originals from its inbox and preserves them after restarting', async ({
  request,
}) => {
  const folder = await temporaryBoard(false);
  const inbox = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    const files = await prepareSources(inbox.root, [...formats, ...extraFormats]);
    app = await startBoard(folder.root, { init: true, importRoot: inbox.root, offline: true });
    agent = await connectMcp(folder.root);
    const result = await agent.importItems({
      expectedRevision: 0,
      items: files.map(({ name }) => ({ kind: 'file', path: name })),
    });
    expect(result.data).toMatchObject({
      revision: 1,
      nodes: files.map(({ name, bytes }) => ({ kind: 'file', name, bytes: bytes.length })),
      fileMoves: files.map(({ name }) => ({ path: name, outcome: 'moved' })),
    });
    expect(await readdir(inbox.root)).toEqual([]);
    await agent.close();
    await app.stop();
    app = await startBoard(folder.root, { importRoot: inbox.root, offline: true });
    agent = await connectMcp(folder.root);
    const snapshot = await agent.snapshot();
    const auth = { Authorization: `Bearer ${app.token}` };
    for (const file of files) {
      const node = snapshot.board.nodes.find(
        (entry) => entry.kind === 'file' && entry.name === file.name,
      );
      if (node?.kind !== 'file') throw new Error(`Expected the Agent-imported file ${file.name}`);
      const stored = await request.get(`${app.origin}${ASSETS_PATH}/${node.asset.id}`, {
        headers: auth,
      });
      expect(stored.ok()).toBe(true);
      expect(await stored.body()).toEqual(file.bytes);
      const exported = await request.post(`${app.origin}${NODES_PATH}/${node.id}/export`, {
        headers: auth,
      });
      expect(exported.status()).toBe(404);
      expect(await readdir(join(folder.root, 'files', node.id))).toEqual([file.name]);
      expect(await readFile(join(folder.root, 'files', node.id, file.name))).toEqual(file.bytes);
    }
  } finally {
    await agent?.close();
    await app?.stop();
    await Promise.all([folder.dispose(), inbox.dispose()]);
  }
});

test('renames the managed Word, Excel, PowerPoint, CSV and PDF files and retains each extension', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 955 });
  const folder = await temporaryBoard(false);
  const source = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const files = await prepareSources(source.root, [...extraFormats, ...formats]);
    const labels = files.map(
      ({ name }) =>
        `${name.slice(0, name.lastIndexOf('.'))} · 已归档${name.slice(name.lastIndexOf('.'))}`,
    );
    app = await startBoard(folder.root, { init: true, offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    await importFiles(page, files);
    await expect(page.locator('.canvas-node-file')).toHaveCount(files.length);
    for (const [index, file] of files.entries()) await renameCard(page, file.name, labels[index]!);

    const manifest = join(folder.root, 'board.json');
    const before = await readFile(manifest, 'utf8');
    const saved = BoardState.parse(JSON.parse(before));
    expect(saved.schemaVersion).toBe(9);
    expect(saved.nodes).toMatchObject(
      files.map((_, index) => ({
        kind: 'file',
        name: labels[index],
      })),
    );

    await app.stop();
    await Promise.all(files.map(({ path }) => unlink(path)));
    app = await startBoard(folder.root, { offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(page.locator('.canvas-node-file')).toHaveCount(files.length);
    await page.screenshot({ path: testInfo.outputPath('renamed-file-cards.png') });
    for (const [index, file] of files.entries()) {
      const card = page.getByRole('article', { name: labels[index]!, exact: true });
      await expect(card).toBeVisible();
      const node = saved.nodes.find(
        (entry) => entry.kind === 'file' && entry.name === labels[index],
      )!;
      const stored = await readFile(join(folder.root, 'files', node.id, labels[index]!));
      expect(digest(stored)).toBe(digest(file.bytes));
      expect(stored).toEqual(file.bytes);
    }
    expect(await readFile(manifest, 'utf8')).toBe(before);
  } finally {
    await app?.stop();
    await Promise.all([folder.dispose(), source.dispose()]);
  }
});

test('renders image previews without duplicating the PNG, JPG, JPEG and WebP originals', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 880 });
  const folder = await temporaryBoard(false);
  const source = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const files = await prepareSources(source.root, [
      { ext: 'png', name: '封面.PNG' },
      { ext: 'jpg', name: '实景.jpg' },
      { ext: 'jpeg', name: '样片.jpeg' },
      { ext: 'webp', name: '配图.webp' },
    ]);
    const fallback = { name: '损坏图片.png', bytes: files[0]!.bytes.subarray(0, 25) };
    app = await startBoard(folder.root, { init: true, offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    await importFiles(page, [...files, fallback]);
    await expect(page.locator('.canvas-node-image')).toHaveCount(files.length);
    await expect(page.getByRole('article', { name: fallback.name })).toHaveClass(
      /canvas-node-file/,
    );
    await renameCard(page, '样片.jpeg', '项目样片.jpeg');

    const manifest = join(folder.root, 'board.json');
    const before = await readFile(manifest, 'utf8');
    const saved = BoardState.parse(JSON.parse(before));
    expect(saved.schemaVersion).toBe(9);
    for (const { name, bytes } of files) {
      const filename = name === '样片.jpeg' ? '项目样片.jpeg' : name;
      const node = saved.nodes.find((entry) => entry.kind === 'image' && entry.name === filename)!;
      const path = join(folder.root, 'files', node.id, filename);
      expect(await readFile(path)).toEqual(bytes);
    }

    await app.stop();
    await Promise.all(files.map(({ path }) => unlink(path)));
    app = await startBoard(folder.root, { offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    for (const { name, bytes } of files) {
      const card = page.getByRole('article', {
        name: name === '样片.jpeg' ? '项目样片.jpeg' : name,
        exact: true,
      });
      const image = card.getByRole('img', { name: '画布图片' });
      await expect(image).toBeVisible();
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
        .toBe(96);
      const filename = name === '样片.jpeg' ? '项目样片.jpeg' : name;
      const node = saved.nodes.find((entry) => entry.kind === 'image' && entry.name === filename)!;
      const stored = await readFile(join(folder.root, 'files', node.id, filename));
      expect(digest(stored)).toBe(digest(bytes));
    }
    expect(await readFile(manifest, 'utf8')).toBe(before);
    await page.screenshot({ path: testInfo.outputPath('original-image-thumbnails.png') });
  } finally {
    await app?.stop();
    await Promise.all([folder.dispose(), source.dispose()]);
  }
});
