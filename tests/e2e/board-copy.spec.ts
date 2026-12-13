import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BOARD_COPY_PATH,
  BOARD_HEADER,
  BoardState,
  NODES_PATH,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('copies PDF and Markdown into a target zone and opens both versions after restarting the target alone', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(folder.root, { init: true, offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    const switcher = page.getByRole('combobox', { name: '画布', exact: true });
    const sourceId = await switcher.inputValue();
    await page.getByRole('button', { name: '新建画布' }).click();
    await page.getByRole('textbox', { name: '画布名称' }).fill('归档画布');
    await page.getByRole('button', { name: '创建画布', exact: true }).click();
    await expect(switcher.locator('option:checked')).toHaveText('归档画布');
    const targetId = await switcher.inputValue();
    const targetRoot = join(folder.root, 'boards', targetId);
    const zone = { id: randomUUID(), title: '文档归档', x: 90, y: 110, width: 870, height: 440 };
    const credentials = { Authorization: `Bearer ${app.token}` };
    const arrangement = await request.post(`${app.origin}${ARRANGE_PATH}`, {
      headers: { ...credentials, [BOARD_HEADER]: targetId },
      data: { expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] },
    });
    expect(arrangement.ok(), await arrangement.text()).toBe(true);
    await switcher.selectOption(sourceId);
    const pdfName = '工程手册.pdf';
    const noteName = '交接清单.md';
    const note = Buffer.from('\uFEFF# 复制时的交接正文\r\n\r\n工作内容和原始换行一同保留。\r\n');
    const pdf = await readFile(
      new URL('../fixtures/original-files/card-preview.pdf', import.meta.url),
    );
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (
      await chooser
    ).setFiles([
      { name: pdfName, mimeType: 'application/pdf', buffer: pdf },
      { name: noteName, mimeType: 'text/markdown', buffer: note },
    ]);
    const pdfCard = page.getByRole('article', { name: pdfName, exact: true });
    const noteCard = page.getByRole('article', { name: noteName, exact: true });
    await expect(pdfCard).toBeVisible();
    await expect(noteCard.getByRole('heading', { name: '复制时的交接正文' })).toBeVisible();
    const sourceBefore = await readFile(join(folder.root, 'board.json'));
    const targetBefore = await readFile(join(targetRoot, 'board.json'));

    await pdfCard.click({ modifiers: ['Control'], position: { x: 8, y: 8 } });
    const bar = page.getByRole('group', { name: '选区工具栏' });
    await bar.getByRole('button', { name: '复制到画布' }).click();
    const single = page.getByRole('dialog', { name: '复制到画布' });
    await expect(single.getByRole('checkbox', { name: pdfName })).toBeChecked();
    await expect(single.getByRole('checkbox', { name: noteName })).not.toBeChecked();
    await single.getByRole('checkbox', { name: noteName }).check();
    await single.getByRole('button', { name: '关闭' }).click();
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page
      .getByRole('group', { name: '画布操作' })
      .getByRole('button', { name: '复制到画布', exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: '复制到画布' });
    await expect(dialog.getByRole('checkbox', { name: pdfName })).toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: noteName })).not.toBeChecked();
    await dialog.getByRole('checkbox', { name: noteName }).check();
    await dialog.getByLabel('目标分区').selectOption({ label: '文档归档' });
    await dialog.getByRole('button', { name: '预览落位' }).click();
    await expect(dialog.getByRole('img', { name: '目标落位预览' })).toBeVisible();
    expect(await readFile(join(targetRoot, 'board.json'))).toEqual(targetBefore);

    // Lose the first response after the server commits to exercise a retry through the dialog.
    await page.route(
      `**${BOARD_COPY_PATH}`,
      async (route) => {
        const server = await route.fetch();
        expect(server.ok()).toBe(true);
        await route.abort();
      },
      { times: 1 },
    );
    await dialog.getByRole('button', { name: '确认复制' }).click();
    await expect(dialog.getByRole('alert')).toContainText('未收到复制回执');
    await dialog.getByRole('button', { name: '重试原操作' }).click();
    await expect(dialog.getByRole('status')).toHaveText('已复制 2 张卡片。');
    await dialog.getByRole('button', { name: '关闭' }).click();
    await expect(pdfCard).toBeVisible();
    await expect(noteCard.getByRole('heading', { name: '复制时的交接正文' })).toBeVisible();
    expect(await readFile(join(folder.root, 'board.json'))).toEqual(sourceBefore);

    const original = BoardState.parse(JSON.parse(sourceBefore.toString()));
    const destination = BoardState.parse(
      JSON.parse(await readFile(join(targetRoot, 'board.json'), 'utf8')),
    );
    expect(destination.revision).toBe(2);
    expect(destination.nodes).toHaveLength(2);
    expect(destination.copyReceipts).toHaveLength(1);
    const oldNote = original.nodes.find((node) => node.kind === 'markdown');
    const oldPdf = original.nodes.find((node) => node.kind === 'file');
    const newNote = destination.nodes.find((node) => node.kind === 'markdown');
    const newPdf = destination.nodes.find((node) => node.kind === 'file');
    if (!oldNote || !oldPdf || !newNote || !newPdf)
      throw new Error('Missing source or copied cards');
    expect(newNote.id).not.toBe(oldNote.id);
    expect(newNote.contentId).not.toBe(oldNote.contentId);
    expect(newPdf.id).not.toBe(oldPdf.id);
    expect(newPdf.asset.id).not.toBe(oldPdf.asset.id);
    expect(destination.nodes.every((node) => node.zoneId === zone.id)).toBe(true);
    expect(await readFile(join(targetRoot, 'files', newPdf.id, pdfName))).toEqual(pdf);
    expect(await readFile(join(targetRoot, 'files', newNote.id, noteName))).toEqual(note);

    const independentEdit = await request.put(`${app.origin}${NODES_PATH}/${oldNote.id}/markdown`, {
      headers: { ...credentials, [BOARD_HEADER]: sourceId },
      data: { expectedRevision: original.revision, markdown: '# 源便签在复制后另行更新' },
    });
    expect(independentEdit.ok(), await independentEdit.text()).toBe(true);
    await app.stop();
    // Start with only the copied board as the data root, with no path to the original assets.
    const marker = join(targetRoot, 'opened-pdf.bin');
    if (process.platform === 'win32') {
      await writeFile(
        join(targetRoot, 'external-tools.json'),
        JSON.stringify({
          pdf: {
            executable: process.execPath,
            args: [
              '-e',
              'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], fs.readFileSync(process.argv[1]));',
              '--',
              '{file}',
              marker,
            ],
          },
        }),
      );
    }
    app = await startBoard(targetRoot, { offline: true });
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(pdfCard.getByRole('img', { name: 'PDF 首页缩略图' })).toBeVisible({
      timeout: 15_000,
    });
    await expect(noteCard.getByRole('heading', { name: '复制时的交接正文' })).toBeVisible();
    await expect(noteCard.getByText('工作内容和原始换行一同保留。')).toBeVisible();
    await noteCard.getByRole('button', { name: '编辑' }).click();
    await page.getByRole('button', { name: '源码' }).click();
    await expect(page.getByRole('textbox', { name: 'Markdown 原文' })).toHaveValue(
      /复制时的交接正文/,
    );
    await page.keyboard.press('Escape');
    if (process.platform === 'win32') {
      await pdfCard.getByRole('button', { name: '打开', exact: true }).click();

      await expect.poll(() => readFile(marker).catch(() => undefined)).toEqual(pdf);
    }
    expect(await readFile(join(targetRoot, 'files', newPdf.id, pdfName))).toEqual(pdf);
    expect(await readFile(join(targetRoot, 'files', newNote.id, noteName))).toEqual(note);
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});
