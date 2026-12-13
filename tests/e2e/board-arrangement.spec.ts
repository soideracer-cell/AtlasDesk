import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  BOARD_PATH,
  BoardState,
  NODES_PATH,
  type LinkNode,
  type Zone,
} from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('previews both board layouts, keeps a locked zone fixed, and atomically applies and undoes', async ({
  page,
  request,
}, testInfo) => {
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    await Promise.all([mkdir(join(folder.root, 'notes')), mkdir(join(folder.root, 'assets'))]);
    function zone(title: string, x: number, y: number): Zone {
      return { id: randomUUID(), title, x, y, width: 240, height: 180 };
    }
    function link(title: string, x: number, y: number, zoneId: string | null): LinkNode {
      return {
        id: randomUUID(),
        kind: 'link',
        title,
        url: 'https://example.test/',
        favicon: null,
        x,
        y,
        width: zoneId === null ? 240 : 180,
        height: zoneId === null ? 180 : 100,
        zoneId,
      };
    }
    const reading = zone('阅读区', 100, 100);
    const locked = zone('保留区', 650, 100);
    const projects = zone('项目区', 900, 140);
    const pinnedCard = link('保留的卡片', locked.x + 16, locked.y + 48, locked.id);
    const member = link('项目卡片', projects.x + 16, projects.y + 48, projects.id);
    const loose = link('散落记录', 1250, 300, null);
    const initial: BoardState = {
      schemaVersion: 1,
      boardId: randomUUID(),
      revision: 0,
      zones: [reading, locked, projects],
      nodes: [pinnedCard, member, loose],
    };
    const manifest = join(folder.root, 'board.json');
    const diskText = () => readFile(manifest, 'utf8');
    const read = async () => BoardState.parse(JSON.parse(await diskText()));
    await page.clock.install();
    await writeFile(manifest, JSON.stringify(initial));
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);

    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    const settings = page.getByRole('region', { name: '整板整理设置' });
    const preview = page.getByRole('region', { name: '整板整理预览' });
    const undo = page.getByRole('button', { name: '撤销整板布局' });
    const apply = preview.getByRole('button', { name: '应用整板布局' });
    const lock = settings.getByRole('checkbox', { name: '保留区' });
    async function open() {
      await toolbar.getByRole('button', { name: '整理', exact: true }).click();
      await toolbar.getByRole('button', { name: '整板整理', exact: true }).click();
    }
    const previewButton = settings.getByRole('button', { name: '预览整板布局' });
    const projectTarget = page.locator(`[data-board-layout-after="${projects.id}"]`);
    const lockedGhost = page.locator(`[data-board-layout-locked="${locked.id}"]`);

    const beforePreview = await diskText();
    await open();
    await expect(settings.getByRole('radio', { name: '紧凑' })).toBeChecked();
    await lock.check();
    await previewButton.click();
    await expect(preview).toContainText('紧凑布局');
    await expect(projectTarget).toBeInViewport();
    await expect(lockedGhost).toContainText('保留区');
    const compactTarget = await projectTarget.getAttribute('style');
    expect(await diskText()).toBe(beforePreview);

    await preview.getByRole('button', { name: '调整选项' }).click();
    await expect(lock).toBeChecked();
    await settings.getByRole('radio', { name: '宽松' }).check();
    await previewButton.click();
    await expect(preview).toContainText('宽松布局');
    await expect(projectTarget).toBeInViewport();
    expect(await projectTarget.getAttribute('style')).not.toBe(compactTarget);
    await expect(page.locator(`[data-board-layout-after="${loose.id}"]`)).toContainText('散落记录');
    await page.screenshot({ path: testInfo.outputPath('board-arrangement-preview.png') });
    await preview.getByRole('button', { name: '取消预览' }).click();
    await expect(preview).toHaveCount(0);
    await expect(projectTarget).toHaveCount(0);
    expect(await diskText()).toBe(beforePreview);

    await open();
    await expect(lock).not.toBeChecked();
    await lock.check();
    await settings.getByRole('radio', { name: '宽松' }).check();
    await previewButton.click();
    await expect(apply).toBeEnabled();
    agent = await connectMcp(folder.root);
    const editedProjects = { ...projects, y: projects.y + 12 };
    await agent.arrange({
      expectedRevision: initial.revision,
      zoneOps: [{ op: 'upsert', zone: editedProjects }],
      moves: [{ nodeId: member.id, x: member.x, y: member.y + 12 }],
    });
    await expect(preview.getByRole('status')).toContainText('请重新预览后再应用');
    await expect(apply).toHaveCount(0);
    const beforeApply = await read();
    expect(beforeApply.zones).toEqual([reading, locked, editedProjects]);
    await preview.getByRole('button', { name: '重新预览' }).click();
    await apply.click();
    await expect(undo).toBeEnabled();

    const applied = await read();
    expect(applied.revision).toBe(beforeApply.revision + 1);
    expect(applied.zones).toEqual([reading, locked, { ...projects, x: 100, y: 344 }]);
    expect(applied.nodes).toEqual([
      pinnedCard,
      { ...member, x: 116, y: 392 },
      { ...loose, x: 404, y: 344 },
    ]);
    const edited = await request.put(`${app.origin}${NODES_PATH}/${member.id}/link-title`, {
      headers: { Authorization: `Bearer ${app.token}` },
      data: { expectedRevision: applied.revision, title: '项目卡片（已改名）' },
    });
    expect(edited.status()).toBe(200);
    await expect(page.getByRole('article', { name: '项目卡片（已改名）' })).toBeVisible();
    const editedBoard = await read();
    const renamedMember = editedBoard.nodes.find(({ id }) => id === member.id);
    expect(renamedMember).toMatchObject({ title: '项目卡片（已改名）' });
    await undo.click();
    await expect(page.getByText('已撤销整板布局。')).toBeVisible();
    await expect(undo).toHaveCount(0);
    const restored = await read();
    expect(restored.revision).toBe(editedBoard.revision + 1);
    expect(restored.zones).toEqual(beforeApply.zones);
    expect(restored.nodes).toEqual([
      pinnedCard,
      { ...renamedMember, x: member.x, y: member.y + 12 },
      loose,
    ]);

    async function applyCompact() {
      await open();
      await lock.check();
      await previewButton.click();
      await apply.click();
      await expect(undo).toBeEnabled();
    }
    const dismiss = page.getByRole('button', { name: '关闭撤销提示' });
    for (const mode of ['manual', 'idle']) {
      await applyCompact();
      const arranged = await diskText();
      if (mode === 'manual') {
        await dismiss.click();
      } else {
        await undo.hover();
        await page.clock.fastForward(11000);
        await expect(undo).toBeVisible();
        await undo.focus();
        await page.mouse.move(0, 0);
        await page.keyboard.press('Tab');
        await expect(dismiss).toBeFocused();
        await page.clock.fastForward(11000);
        await expect(dismiss).toBeVisible();
        await page.keyboard.press('Tab');
        await expect(dismiss).not.toBeFocused();
        await page.clock.fastForward(11000);
      }
      await expect(undo).toHaveCount(0);
      await expect(dismiss).toHaveCount(0);
      expect(await diskText()).toBe(arranged);
      await page.getByRole('button', { name: '画布菜单' }).click();
      await page.getByRole('button', { name: '操作历史', exact: true }).click();
      const history = page.getByRole('dialog', { name: '操作历史' });
      const latest = history.getByRole('listitem').first();
      await expect(latest).toContainText('画布布局');
      await latest.getByRole('button', { name: '撤销', exact: true }).click();
      await expect(history.getByRole('status')).toHaveText('已撤销。');
      await history.getByRole('button', { name: '关闭', exact: true }).click();
      expect(await read()).toMatchObject({ zones: restored.zones, nodes: restored.nodes });
    }
    await applyCompact();
    const compact = await read();
    const compactMember = compact.nodes.find(({ id }) => id === member.id);
    if (!compactMember) throw new Error('Expected the project card in the compact layout');
    const editedX = compactMember.x + 10;
    await agent.arrange({
      expectedRevision: compact.revision,
      zoneOps: [],
      moves: [{ nodeId: member.id, x: editedX, y: compactMember.y }],
    });
    const withAgentEdit = await diskText();
    await expect(page.getByRole('article', { name: '项目卡片（已改名）' })).toHaveCSS(
      'transform',
      `matrix(1, 0, 0, 1, ${editedX}, ${compactMember.y})`,
    );
    await undo.click();
    await expect(page.getByText('受影响的布局或原位置已有变动，无法安全撤销。')).toBeVisible();
    expect(await diskText()).toBe(withAgentEdit);
    const saved = await read();
    await agent.close();
    agent = undefined;
    await app.stop();
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const reloaded = await request.get(`${app.origin}${BOARD_PATH}`, {
      headers: { Authorization: `Bearer ${app.token}` },
    });
    expect(reloaded.status()).toBe(200);
    expect(BoardState.parse(await reloaded.json())).toEqual(saved);
    expect(saved.zones).toEqual([reading, locked, { ...projects, x: 372, y: 100 }]);
    expect(saved.nodes[0]).toEqual(pinnedCard);
  } finally {
    await agent?.close();
    await app?.stop();
    await folder.dispose();
  }
});
