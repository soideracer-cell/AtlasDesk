import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  ARRANGE_PATH,
  BOARD_COPY_PATH,
  BOARD_HEADER,
  BOARD_MOVE_PATH,
  BOARD_TRANSFER_UNDO_PATH,
  REGION_SETTINGS_PATH,
  referenceHref,
  BoardState,
  CREATE_MARKDOWN_PATH,
  REFERENCES_PATH,
  ReferenceIndex,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

const pdfName = '撤销验收.pdf';
const noteName = '撤销验收.md';
const notePrefix = Buffer.from('\uFEFF# 原始验收正文\r\n\r\n保留原始编码和换行。\r\n');

const stateAt = async (path: string) => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));

for (const kind of ['copy', 'move'] as const) {
  test(`transfers and undoes a whole zone via ${kind}`, async ({ page, request }) => {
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
      const note = Buffer.concat([
        notePrefix,
        Buffer.from('[引用](' + referenceHref(targetId, targetBefore.nodes[0]!.id) + ')'),
      ]);
      const image = await readFile(
        new URL('../fixtures/original-files/example.png', import.meta.url),
      );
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
        { name: '图.png', mimeType: 'image/png', buffer: image },
      ]);

      await expect(page.getByRole('article')).toHaveCount(3);
      const imported = await stateAt(sourcePath);
      const zone = {
        id: randomUUID(),
        title: '资料',
        x: 60,
        y: 90,
        width: 1080,
        height: 600,
        color: '#abc123',
      };
      await post(sourceId, ARRANGE_PATH, {
        expectedRevision: imported.revision,
        zoneOps: [{ op: 'upsert', zone }],
        moves: imported.nodes.map(({ id }, i) => ({
          nodeId: id,
          zoneId: zone.id,
          x: 100 + i * 340,
          y: 150 + i * 20,
        })),
      });
      const settings = { icon: '⭐', description: '整区验收' };
      await post(sourceId, REGION_SETTINGS_PATH, {
        expectedRevision: imported.revision + 1,
        kind: 'zone',
        id: zone.id,
        settings,
      });
      const before = await stateAt(sourcePath);
      const action = kind === 'move' ? '移动' : '复制';
      await page.getByRole('button', { name: /移动分区 .*资料/ }).click();
      await page.getByText(action + '全区卡片到画布').click();
      const dlg = page.getByRole('dialog', { name: action + '到画布' });
      await dlg.getByLabel('传输范围').selectOption('zone');
      await dlg.getByText('预览落位').click();
      await expect(dlg.getByText(/新分区落点/)).toBeVisible();
      const placement = await dlg.getByText(/新分区落点/).innerText();
      await dlg.getByLabel('传输范围').selectOption('cards');
      await expect(dlg.getByText('确认' + action)).toHaveCount(0);
      expect(await stateAt(sourcePath)).toEqual(before);
      expect(await stateAt(targetPath)).toEqual(targetBefore);
      await dlg.getByLabel('传输范围').selectOption('zone');
      await dlg.getByText('预览落位').click();
      await expect(dlg.getByText(placement)).toBeVisible();
      await dlg.screenshot({ path: test.info().outputPath('zone.png') });
      const path = kind === 'move' ? BOARD_MOVE_PATH : BOARD_COPY_PATH;
      if (kind === 'move')
        await page.route('**' + path + '/finish', (r) => r.abort(), { times: 1 });
      const submit = page.waitForRequest((r) => r.url().endsWith(path) && r.method() === 'POST');
      await dlg.getByText('确认' + action).click();
      const input = (await submit).postDataJSON() as { operationId: string };
      if (kind === 'move') {
        await expect(dlg.getByRole('alert')).toContainText('未收到');
        expect(await stateAt(sourcePath)).toEqual(before);
        const staged = await stateAt(targetPath);
        await app.stop('SIGKILL');
        await Promise.all([folder.root, targetRoot].map(clearTestLock));
        app = await startBoard(folder.root, { offline: true });
        await page.goto(app.origin);
        await connect(page, app.token);
        await page.getByRole('button', { name: '画布菜单' }).click();
        await page.getByRole('button', { name: '移动到画布', exact: true }).click();
        await dlg.getByText('重试原操作').click();
        await expect(dlg.getByRole('status')).toContainText('已移动');
        expect(await stateAt(targetPath)).toEqual(staged);
      }
      await expect(dlg.getByRole('status')).toContainText('3 张卡片');
      const saved = await stateAt(targetPath);
      await post(sourceId, path, input);
      expect(await stateAt(targetPath)).toEqual(saved);
      expect(saved.zones).toHaveLength(1);
      const dest = saved.zones[0]!;
      expect(placement).toContain('（' + dest.x + '，' + dest.y + '）');
      expect(dest).toEqual({
        ...zone,
        id: input.operationId,
        x: expect.any(Number),
        y: expect.any(Number),
        settings,
      });
      const current = await stateAt(sourcePath);
      if (kind === 'copy') expect(current).toEqual(before);
      else {
        expect(current.nodes).toEqual([]);
        expect(current.zones).toEqual([]);
      }
      const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
      async function verify(root: string, state: typeof saved, area: typeof dest) {
        const cards = state.nodes.filter((n) => n.zoneId === area.id);
        expect(cards).toHaveLength(3);
        for (const n of cards) {
          const old = before.nodes.find((o) => o.kind === n.kind)!;
          expect([n.x - area.x, n.y - area.y, n.width, n.height]).toEqual([
            old.x - zone.x,
            old.y - zone.y,
            old.width,
            old.height,
          ]);
          const [name, bytes] =
            n.kind === 'markdown'
              ? ([noteName, note] as const)
              : n.kind === 'image'
                ? (['图.png', image] as const)
                : ([pdfName, pdf] as const);
          expect(hash(await readFile(join(root, 'files', n.id, name)))).toBe(hash(bytes));
        }
      }
      await verify(targetRoot, saved, dest);
      const references = await request.get(app.origin + REFERENCES_PATH, {
        headers: headers(targetId),
      });
      expect(ReferenceIndex.parse(await references.json()).links).toContainEqual(
        expect.objectContaining({
          source: saved.nodes.find((n) => n.zoneId === dest.id && n.kind === 'markdown')!.id,
          boardId: targetId,
          id: targetBefore.nodes[0]!.id,
        }),
      );
      await app.stop();
      app = await startBoard(folder.root, { offline: true });
      await page.goto(app.origin);
      await connect(page, app.token);
      await picker.selectOption(targetId);
      await page.getByRole('button', { name: '画布菜单' }).click();
      await page.getByText('撤销跨画布操作', { exact: true }).click();
      const undo = page.getByRole('dialog', { name: '撤销跨画布操作' });
      await undo.getByText('确认撤销').click();
      await expect(undo.getByRole('status')).toContainText('已撤销');
      await post(sourceId, BOARD_TRANSFER_UNDO_PATH, { operationId: input.operationId });
      const restored = await stateAt(sourcePath);
      expect(restored.zones).toEqual(before.zones);
      await verify(folder.root, restored, before.zones[0]!);
      expect((await stateAt(targetPath)).nodes).toEqual(targetBefore.nodes);
      expect((await stateAt(targetPath)).zones).toEqual([]);
    } finally {
      await app?.stop();
      await folder.dispose();
    }
  });
}
