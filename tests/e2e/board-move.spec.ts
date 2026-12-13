import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BOARD_HEADER,
  BOARD_MOVE_PATH,
  BoardMoveConfirmation,
  BoardState,
  GRID_SIZE,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

for (const layout of ['keep', 'compact'] as const) {
  test(`moves PDF and Markdown with ${layout} source layout and reads the restarted target independently`, async ({
    page,
    request,
  }) => {
    test.setTimeout(100_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const folder = await temporaryBoard(false);
    let app: Awaited<ReturnType<typeof startBoard>> | undefined;
    try {
      app = await startBoard(folder.root, { init: true, offline: true });
      await page.goto(app.origin);
      await connect(page, app.token);
      const picker = page.getByRole('combobox', { name: '画布', exact: true });
      const sourceId = await picker.inputValue();
      await page.getByRole('button', { name: '新建画布' }).click();
      await page.getByRole('textbox', { name: '画布名称' }).fill('工程归档画布');
      await page.getByRole('button', { name: '创建画布', exact: true }).click();
      await expect(picker.locator('option:checked')).toHaveText('工程归档画布');
      const targetId = await picker.inputValue();
      const targetRoot = join(folder.root, 'boards', targetId);
      const sourcePath = join(folder.root, 'board.json');
      const targetPath = join(targetRoot, 'board.json');
      const zone = { id: randomUUID(), title: '目标档案', x: 90, y: 110, width: 870, height: 440 };
      const sourceZone = {
        id: randomUUID(),
        title: '源文件区',
        x: 90,
        y: 110,
        width: 990,
        height: 585,
      };
      const auth = () => ({ Authorization: `Bearer ${app!.token}` });
      const makeZone = async (boardId: string, data: object) => {
        const response = await request.post(`${app!.origin}${ARRANGE_PATH}`, {
          headers: { ...auth(), [BOARD_HEADER]: boardId },
          data,
        });
        expect(response.ok(), await response.text()).toBe(true);
      };
      await makeZone(targetId, {
        expectedRevision: 0,
        zoneOps: [{ op: 'upsert', zone }],
        moves: [],
      });
      await picker.selectOption(sourceId);

      const pdfName = '测试调研.pdf';
      const noteName = '调研计划.md';
      const remainingName = '源分区中保留的资料.txt';
      const note = Buffer.from('\uFEFF# 移动的原始正文\r\n\r\n原始换行与文件一起移动。\r\n');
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
        { name: remainingName, mimeType: 'text/plain', buffer: Buffer.from('stays on source') },
      ]);
      const pdfCard = page.getByRole('article', { name: pdfName, exact: true });
      const noteCard = page.getByRole('article', { name: noteName, exact: true });
      await expect(pdfCard).toBeVisible();
      await expect(noteCard).toBeVisible();
      await expect(page.getByRole('article', { name: remainingName, exact: true })).toBeVisible();
      const parse = async (path: string) =>
        BoardState.parse(JSON.parse(await readFile(path, 'utf8')));
      const imported = await parse(sourcePath);
      const remaining = imported.nodes.find(
        (node) => node.kind === 'file' && node.name === remainingName,
      );
      if (remaining?.kind !== 'file') throw new Error('Missing remaining source card');
      await makeZone(sourceId, {
        expectedRevision: imported.revision,
        zoneOps: [{ op: 'upsert', zone: sourceZone }],
        moves: imported.nodes.map((node, index) => ({
          nodeId: node.id,
          zoneId: sourceZone.id,
          x: node.id === remaining.id ? 450 : 120 + index * 330,
          y: node.id === remaining.id ? 425 : 167,
        })),
      });
      await expect(pdfCard).toHaveAttribute('data-zone-id', sourceZone.id);
      const sourceBefore = await readFile(sourcePath);
      const targetBefore = await readFile(targetPath);

      const openMove = async () => {
        await page.getByRole('button', { name: '画布菜单' }).click();
        await page.getByRole('button', { name: '移动到画布', exact: true }).click();
      };
      await page.getByRole('button', { name: '移动分区 源文件区' }).click();
      const region = page.getByRole('group', { name: '分区设置 源文件区' });
      await region.screenshot({ path: test.info().outputPath('region.png') });
      await region.getByRole('button', { name: '移动全区卡片到画布' }).click();
      const dialog = page.getByRole('dialog', { name: '移动到画布' });
      await expect(dialog.getByRole('checkbox', { name: '全选 源文件区' })).toBeChecked();
      await dialog.getByRole('checkbox', { name: remainingName }).uncheck();
      await expect(dialog).toContainText('已选 2 张');
      await dialog.getByLabel('目标分区').selectOption({ label: zone.title });
      await dialog.getByLabel('源分区处理').selectOption(layout);
      await dialog.getByRole('button', { name: '预览落位' }).click();
      await expect(dialog.getByRole('img', { name: '目标落位预览' })).toBeVisible();
      if (layout === 'compact')
        await expect(dialog.getByText('源分区将重新排放 1 张剩余卡片。')).toBeVisible();
      expect(await readFile(sourcePath)).toEqual(sourceBefore);
      expect(await readFile(targetPath)).toEqual(targetBefore);

      let confirmation: ReturnType<typeof BoardMoveConfirmation.parse> | undefined;
      let stage: Buffer | undefined;
      await page.route(
        `**${BOARD_MOVE_PATH}/finish`,
        async (route) => {
          confirmation = BoardMoveConfirmation.parse(route.request().postDataJSON());
          stage = await readFile(targetPath);
          const staged = BoardState.parse(JSON.parse(stage.toString()));
          expect(staged.copyReceipts).toEqual([
            {
              operationId: confirmation.request.operationId,
              revision: 2,
              undoDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
            },
          ]);
          expect(staged.nodes).toHaveLength(2);
          expect(staged.nodes.every((node) => node.zoneId === zone.id)).toBe(true);
          expect(await readFile(sourcePath)).toEqual(sourceBefore);
          if (layout === 'compact') await route.abort();
          else await route.continue();
        },
        { times: 1 },
      );
      await dialog.getByRole('button', { name: '确认移动' }).click();
      if (layout === 'compact') {
        await expect(dialog.getByRole('alert')).toContainText('未收到移动回执');
        await expect(dialog.getByRole('button', { name: '保留为复制' })).toBeEnabled();
        expect(await readFile(sourcePath)).toEqual(sourceBefore);
        await dialog.getByRole('button', { name: '关闭' }).click();
        await page.evaluate((id) => {
          const key = `atlasdesk.pending-move.${id}`;
          const pending = JSON.parse(localStorage.getItem(key)!);
          localStorage.setItem(key, JSON.stringify({ ...pending, targetSaved: false }));
        }, sourceId);
        await openMove();
        await expect(dialog.getByRole('button', { name: '保留为复制' })).toBeEnabled();
        await page.evaluate(
          (id) => localStorage.removeItem(`atlasdesk.pending-move.${id}`),
          sourceId,
        );
        await app.stop('SIGKILL');
        await Promise.all([folder.root, targetRoot].map(clearTestLock));
        app = await startBoard(folder.root, { offline: true });
        await page.goto(app.origin);
        await connect(page, app.token);
        await openMove();
        await expect(dialog.getByText('目标已保存，源侧结果待核对。')).toBeVisible();
        await dialog.getByRole('button', { name: '重试原操作' }).click();
      }
      await expect(dialog.getByRole('status')).toHaveText('已移动 2 张卡片。');
      expect(stage).toBeDefined();
      expect(await readFile(targetPath)).toEqual(stage);
      const movedSource = await parse(sourcePath);
      expect(await readFile(join(folder.root, 'files', remaining.id, remaining.name), 'utf8')).toBe(
        'stays on source',
      );
      expect(movedSource.nodes).toHaveLength(1);
      expect(movedSource.nodes[0]).toMatchObject({
        id: remaining.id,
        zoneId: sourceZone.id,
        x: layout === 'compact' ? sourceZone.x + GRID_SIZE / 2 : 450,
        y: layout === 'compact' ? sourceZone.y + GRID_SIZE * 1.5 : 425,
      });
      expect(movedSource.moveReceipts).toEqual([
        {
          operationId: confirmation!.request.operationId,
          revision: imported.revision + 2,
          outcome: 'moved',
          undoDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      ]);
      const repeat = await request.post(`${app.origin}${BOARD_MOVE_PATH}/finish`, {
        headers: { ...auth(), [BOARD_HEADER]: sourceId },
        data: confirmation,
      });
      expect(await repeat.json()).toMatchObject({ outcome: 'moved', revision: 2 });
      expect(await parse(sourcePath)).toEqual(movedSource);
      expect(await readFile(targetPath)).toEqual(stage);
      await app.stop();

      const marker = join(targetRoot, 'opened-pdf.bin');
      if (process.platform === 'win32')
        await writeFile(
          join(targetRoot, 'external-tools.json'),
          JSON.stringify({
            pdf: {
              executable: process.execPath,
              args: [
                '-e',
                'const f = require("node:fs"); f.writeFileSync(process.argv[2], f.readFileSync(process.argv[1]));',
                '--',
                '{file}',
                marker,
              ],
            },
          }),
        );
      app = await startBoard(targetRoot, { offline: true });
      await page.goto(app.origin);
      await connect(page, app.token);
      await expect(pdfCard.getByRole('img', { name: 'PDF 首页缩略图' })).toBeVisible({
        timeout: 15_000,
      });
      await expect(noteCard.getByRole('heading', { name: '移动的原始正文' })).toBeVisible();
      await noteCard.getByRole('button', { name: '编辑' }).click();
      await page.getByRole('button', { name: '源码' }).click();
      await expect(page.getByRole('textbox', { name: 'Markdown 原文' })).toHaveValue(
        /原始换行与文件一起移动/,
      );
      await page.keyboard.press('Escape');
      if (process.platform === 'win32') {
        await pdfCard.getByRole('button', { name: '打开', exact: true }).click();

        await expect.poll(() => readFile(marker).catch(() => undefined)).toEqual(pdf);
      }
      const archived = await parse(targetPath);
      const storedPdf = archived.nodes.find(
        (node) => node.kind === 'file' && node.name === pdfName,
      )!;
      const storedNote = archived.nodes.find(
        (node) => node.kind === 'markdown' && node.name === noteName,
      )!;
      expect(await readFile(join(targetRoot, 'files', storedPdf.id, pdfName))).toEqual(pdf);
      expect(await readFile(join(targetRoot, 'files', storedNote.id, noteName))).toEqual(note);
    } finally {
      await app?.stop();
      await folder.dispose();
    }
  });
}
