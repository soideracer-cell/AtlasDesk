import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BOARD_COPY_PATH,
  BOARD_HEADER,
  BOARD_MOVE_PATH,
  BOARD_TRANSFER_UNDO_PATH,
  BoardCopyResult,
  BoardMoveResult,
  BoardState,
  CREATE_MARKDOWN_PATH,
  NODES_PATH,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

const pdfName = '撤销验收.pdf';
const noteName = '撤销验收.md';
const note = Buffer.from('\uFEFF# 原始验收正文\r\n\r\n保留原始编码和换行。\r\n');
const remainingName = '原分区保留.txt';
const stateAt = async (path: string) => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));

for (const kind of ['copy', 'move'] as const) {
  test(`undoes cross-board ${kind} of PDF and Markdown and opens byte-identical originals after restart`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000);
    const folder = await temporaryBoard(false);
    let app: Awaited<ReturnType<typeof startBoard>> | undefined;
    try {
      const pdf = await readFile(
        new URL('../fixtures/original-files/card-preview.pdf', import.meta.url),
      );
      app = await startBoard(folder.root, { init: true, offline: true });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(app.origin);
      await connect(page, app.token);
      const picker = page.getByRole('combobox', { name: '画布', exact: true });
      const sourceId = await picker.inputValue();
      await page.getByRole('button', { name: '新建画布' }).click();
      await page.getByRole('textbox', { name: '画布名称' }).fill('撤销目标');
      await page.getByRole('button', { name: '创建画布', exact: true }).click();
      await expect(picker.locator('option:checked')).toHaveText('撤销目标');
      const targetId = await picker.inputValue();
      const sourcePath = join(folder.root, 'board.json');
      const targetRoot = join(folder.root, 'boards', targetId);
      const targetPath = join(targetRoot, 'board.json');
      const headers = (boardId: string) => ({
        Authorization: `Bearer ${app!.token}`,
        [BOARD_HEADER]: boardId,
      });
      const post = async (id: string, path: string, data: unknown) => {
        const response = await request.post(`${app!.origin}${path}`, {
          headers: headers(id),
          data,
        });
        expect(response.ok(), await response.text()).toBe(true);
        return response.json();
      };
      await post(targetId, CREATE_MARKDOWN_PATH, {
        id: randomUUID(),
        expectedRevision: 0,
        markdown: '# 目标已有卡片',
        x: 35,
        y: 35,
      });
      const targetBefore = await stateAt(targetPath);
      await picker.selectOption(sourceId);
      const toolbar = page.getByRole('group', { name: '画布工具栏' });
      await toolbar.getByRole('button', { name: '导入', exact: true }).click();
      const chooser = page.waitForEvent('filechooser');
      await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
      await (
        await chooser
      ).setFiles([
        { name: pdfName, mimeType: 'application/pdf', buffer: pdf },
        { name: noteName, mimeType: 'text/markdown', buffer: note },
        { name: remainingName, mimeType: 'text/plain', buffer: Buffer.from('source peer') },
      ]);
      const pdfCard = page.getByRole('article', { name: pdfName, exact: true });
      const noteCard = page.getByRole('article', { name: noteName, exact: true });
      await expect(pdfCard).toBeVisible();
      await expect(noteCard).toBeVisible();
      await expect(page.getByRole('article', { name: remainingName })).toBeVisible();
      const imported = await stateAt(sourcePath);
      const zone = { id: randomUUID(), title: '源分区', x: 90, y: 110, width: 990, height: 585 };
      const originalPdf = imported.nodes.find(
        (node) => node.kind === 'file' && node.name === pdfName,
      );
      const originalNote = imported.nodes.find((node) => node.kind === 'markdown');
      const peer = imported.nodes.find(
        (node) => node.kind === 'file' && node.name === remainingName,
      );
      if (originalPdf?.kind !== 'file' || !originalNote || !peer)
        throw new Error('Missing imported source cards');
      const selected = [originalPdf.id, originalNote.id];
      await post(sourceId, ARRANGE_PATH, {
        expectedRevision: imported.revision,
        zoneOps: [{ op: 'upsert', zone }],
        moves: [
          { nodeId: originalPdf.id, zoneId: zone.id, x: 120, y: 165 },
          { nodeId: originalNote.id, zoneId: zone.id, x: 455, y: 165 },
          { nodeId: peer.id, zoneId: zone.id, x: 450, y: 425 },
        ],
      });
      const sourceBefore = await stateAt(sourcePath);
      const originalManifest = await readFile(sourcePath);
      async function transfer() {
        const input = {
          operationId: randomUUID(),
          targetBoardId: targetId,
          targetZoneId: null,
          sourceRevision: (await stateAt(sourcePath)).revision,
          targetRevision: (await stateAt(targetPath)).revision,
          savedOnly: false,
          nodeIds: selected,
          ...(kind === 'move' && { sourceLayout: 'compact' }),
        };
        const staged = (kind === 'move' ? BoardMoveResult : BoardCopyResult).parse(
          await post(sourceId, kind === 'move' ? BOARD_MOVE_PATH : BOARD_COPY_PATH, input),
        );
        if (kind === 'move')
          await post(sourceId, `${BOARD_MOVE_PATH}/finish`, {
            request: input,
            disposition: 'move',
          });
        return staged;
      }
      const first = await transfer();
      const extraSourceId = randomUUID();
      if (kind === 'move') {
        const shifted = await stateAt(sourcePath);
        expect(shifted.nodes).toHaveLength(1);
        expect(shifted.nodes[0]).toMatchObject({ id: peer.id, zoneId: zone.id });
        expect(shifted.nodes[0]?.x).not.toBe(450);
        await post(sourceId, CREATE_MARKDOWN_PATH, {
          id: extraSourceId,
          expectedRevision: shifted.revision,
          markdown: '# 移动后新增的源卡片',
          x: 1600,
          y: 100,
        });
      }
      // An unrelated edit on the target may advance the board revision.
      const extra = targetBefore.nodes[0]!;
      const edit = async (id: string, markdown: string) => {
        const response = await request.put(`${app!.origin}${NODES_PATH}/${id}/markdown`, {
          headers: headers(targetId),
          data: { expectedRevision: (await stateAt(targetPath)).revision, markdown },
        });
        expect(response.ok(), await response.text()).toBe(true);
      };
      await edit(extra.id, '# 目标已有卡片的后续编辑');
      const unrelated = (await stateAt(targetPath)).nodes.filter(({ id }) => id === extra.id);
      await picker.selectOption(targetId);
      const openUndo = async () => {
        await page.getByRole('button', { name: '画布菜单' }).click();
        await page.getByRole('button', { name: '撤销跨画布操作', exact: true }).click();
      };
      await openUndo();
      const dialog = page.getByRole('dialog', { name: '撤销跨画布操作' });
      await expect(dialog.getByLabel('要撤销的操作')).toHaveValue(first.operationId);
      await dialog.getByRole('button', { name: '确认撤销' }).click();
      await expect(dialog.getByRole('status')).toHaveText(
        kind === 'move' ? '已撤销移动。' : '已撤销复制。',
      );
      await dialog.getByRole('button', { name: '关闭' }).click();
      expect((await stateAt(targetPath)).nodes).toEqual(unrelated);
      const restored = await stateAt(sourcePath);
      if (kind === 'copy') expect(await readFile(sourcePath)).toEqual(originalManifest);
      else {
        expect(restored.nodes).toHaveLength(sourceBefore.nodes.length + 1);
        const layout = (state: typeof sourceBefore) =>
          state.nodes
            .slice(0, sourceBefore.nodes.length)
            .map(({ id, x, y, zoneId }) => ({ id, x, y, zoneId }));
        expect(layout(restored)).toEqual(layout(sourceBefore));
        expect(restored.nodes.find(({ id }) => id === extraSourceId)).toMatchObject({
          x: 1600,
          y: 100,
          zoneId: null,
        });
        expect(restored.zones).toEqual(sourceBefore.zones);
        expect(restored.undoReceipts).toEqual([
          expect.objectContaining({ operationId: first.operationId, phase: 'restored' }),
        ]);
      }
      await post(sourceId, BOARD_TRANSFER_UNDO_PATH, { operationId: first.operationId });
      expect(await stateAt(sourcePath)).toEqual(restored);

      const marker = join(folder.root, 'opened-undo-pdf.bin');
      if (process.platform === 'win32')
        await writeFile(
          join(folder.root, 'external-tools.json'),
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
      await app.stop();
      app = await startBoard(folder.root, { offline: true });
      await page.goto(app.origin);
      await connect(page, app.token);
      await picker.selectOption(sourceId);
      await expect(pdfCard).toHaveAttribute('data-zone-id', zone.id);
      await expect(noteCard).toHaveAttribute('data-zone-id', zone.id);
      await expect(pdfCard.getByRole('img', { name: 'PDF 首页缩略图' })).toBeVisible({
        timeout: 15_000,
      });
      await expect(noteCard.getByRole('heading', { name: '原始验收正文' })).toBeVisible();
      await noteCard.getByRole('button', { name: '编辑' }).click();
      await page.getByRole('button', { name: '源码' }).click();
      await expect(page.getByRole('textbox', { name: 'Markdown 原文' })).toHaveValue(
        /保留原始编码和换行/,
      );
      await page.keyboard.press('Escape');
      if (process.platform === 'win32') {
        await pdfCard.getByRole('button', { name: '打开', exact: true }).click();

        await expect.poll(() => readFile(marker).catch(() => undefined)).toEqual(pdf);
      }
      expect(await readFile(join(folder.root, 'files', originalPdf.id, pdfName))).toEqual(pdf);
      expect(await readFile(join(folder.root, 'files', originalNote.id, noteName))).toEqual(note);

      const second = await transfer();
      const editedId = second.mappings.find(
        ({ sourceNodeId }) => sourceNodeId === (kind === 'copy' ? originalNote.id : originalPdf.id),
      )!.targetNodeId;
      if (kind === 'copy') await edit(editedId, '# 目标副本已单独编辑');
      else {
        const response = await request.put(`${app.origin}${NODES_PATH}/${editedId}/filename`, {
          headers: headers(targetId),
          data: {
            expectedRevision: (await stateAt(targetPath)).revision,
            name: '已改名的目标 PDF.pdf',
          },
        });
        expect(response.ok(), await response.text()).toBe(true);
      }
      const sourceConflict = await readFile(sourcePath);
      const targetConflict = await readFile(targetPath);
      await openUndo();
      await expect(dialog.getByLabel('要撤销的操作')).toHaveValue(second.operationId);
      await dialog.getByRole('button', { name: '确认撤销' }).click();
      await expect(dialog.getByRole('alert')).toContainText('撤销冲突');
      expect(await readFile(sourcePath)).toEqual(sourceConflict);
      expect(await readFile(targetPath)).toEqual(targetConflict);
      if (kind === 'copy') {
        expect(await readFile(join(folder.root, 'files', originalNote.id, noteName))).toEqual(note);
        expect(await readFile(join(folder.root, 'files', originalPdf.id, pdfName))).toEqual(pdf);
      } else {
        await expect(
          readFile(join(folder.root, 'files', originalPdf.id, pdfName)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readFile(join(targetRoot, 'files', editedId, '已改名的目标 PDF.pdf'))).toEqual(
          pdf,
        );
      }
      if (kind === 'copy') {
        const edited = await request.get(`${app.origin}${NODES_PATH}/${editedId}/markdown`, {
          headers: headers(targetId),
        });
        expect(await edited.json()).toMatchObject({ markdown: '# 目标副本已单独编辑' });
      } else {
        expect((await stateAt(targetPath)).nodes.find(({ id }) => id === editedId)).toMatchObject({
          name: '已改名的目标 PDF.pdf',
        });
      }
    } finally {
      await app?.stop();
      await folder.dispose();
    }
  });
}
