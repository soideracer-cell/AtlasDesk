import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  BoardState,
  LINK_NODE_SIZE,
  NODES_PATH,
  type LinkNode,
  type Zone,
} from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('previews a ninth card and downstream moves without saving, then applies and undoes the layout', async ({
  page,
  request,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1240 });
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    await Promise.all([mkdir(join(folder.root, 'notes')), mkdir(join(folder.root, 'assets'))]);
    const makers: Zone = {
      id: randomUUID(),
      title: '极客与创客',
      x: 64,
      y: 48,
      width: 730,
      height: 720,
    };
    const neighbor: Zone = {
      id: randomUUID(),
      title: '零件参考',
      x: 96,
      y: 790,
      width: 660,
      height: 170,
    };
    const following: Zone = {
      id: randomUUID(),
      title: '实验档案',
      x: 100,
      y: 990,
      width: 640,
      height: 160,
    };
    const side: Zone = {
      id: randomUUID(),
      title: '侧边资料',
      x: 900,
      y: 790,
      width: 420,
      height: 300,
    };
    const far: Zone = {
      id: randomUUID(),
      title: '远处分区',
      x: 105,
      y: 1480,
      width: 640,
      height: 200,
    };
    function link(title: string, x: number, y: number, zoneId: string): LinkNode {
      return {
        id: randomUUID(),
        kind: 'link',
        x,
        y,
        zoneId,
        ...LINK_NODE_SIZE,
        title,
        url: 'https://example.test/makers',
        favicon: null,
      };
    }
    const originals = Array.from({ length: 8 }, (_, index) =>
      link(`收藏 ${index + 1}`, index % 2 ? 432 : 80, 96 + Math.floor(index / 2) * 168, makers.id),
    );
    const neighborCard = link('下方分区的卡片', 112, 800, neighbor.id);
    const sideCard = link('侧边分区的卡片', 920, 855, side.id);
    const zones = [makers, neighbor, following, side, far];
    const manifest = join(folder.root, 'board.json');
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 1,
        boardId: randomUUID(),
        revision: 0,
        zones,
        nodes: [...originals, neighborCard, sideCard],
      }),
    );
    const text = () => readFile(manifest, 'utf8');
    const read = async () => BoardState.parse(JSON.parse(await text()));
    app = await startBoard(folder.root);
    await page.clock.install();
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '移动分区 极客与创客' }).click();
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();
    await toolbar.getByLabel('网址', { exact: true }).fill('https://example.test/ninth');
    await toolbar.getByLabel(/自定义标题/).fill('第九张卡片');
    await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();

    const previewButton = page.getByRole('button', { name: '预览局部重排', exact: true });
    await expect(previewButton).toBeEnabled();
    const stagedText = await text();
    const staged = await read();
    expect(staged.revision).toBe(1);
    expect(staged.zones).toEqual(zones);
    const ninth = staged.nodes.at(-1)!;
    expect(ninth).toMatchObject({ title: '第九张卡片', zoneId: null, x: 810, y: 48 });
    const preview = page.getByRole('region', { name: '局部重排预览' });
    await previewButton.click();
    await expect(preview).toContainText('极客与创客');
    await expect(preview).toContainText('零件参考');
    await expect(preview).toContainText('实验档案');
    await expect(preview).not.toContainText('侧边资料');
    await expect(preview).not.toContainText('远处分区');
    await expect(page.locator('[data-reflow-before]')).toHaveCount(3);
    await expect(page.locator('[data-reflow-after]')).toHaveCount(3);
    await expect(page.locator('[data-reflow-destination]')).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath('local-reflow-preview.png') });
    expect(await text()).toBe(stagedText);
    await preview.getByRole('button', { name: '取消预览' }).click();
    await expect(preview).toHaveCount(0);
    await expect(page.locator('[data-reflow-after]')).toHaveCount(0);
    expect(await text()).toBe(stagedText);

    await previewButton.click();
    agent = await connectMcp(folder.root);
    const movedFar = { ...far, x: far.x + 20 };
    await agent.arrange({
      expectedRevision: staged.revision,
      zoneOps: [{ op: 'upsert', zone: movedFar }],
      moves: [],
    });
    await expect(preview.getByRole('status')).toContainText('请重新预览后再应用');
    await expect(preview.getByRole('button', { name: '应用局部重排' })).toHaveCount(0);
    const before = await read();
    expect(before.zones).toEqual([makers, neighbor, following, side, movedFar]);
    await preview.getByRole('button', { name: '重新预览' }).click();
    await preview.getByRole('button', { name: '应用局部重排' }).click();
    const localUndo = page.getByRole('button', { name: '撤销局部重排' });
    await expect(localUndo).toBeEnabled();
    await page.clock.fastForward(11000);
    await expect(localUndo).toBeEnabled();
    const applied = await read();
    expect(applied.revision).toBe(before.revision + 1);
    expect(applied.zones).toEqual([
      { ...makers, height: 888 },
      { ...neighbor, y: 952 },
      { ...following, y: 1138 },
      side,
      movedFar,
    ]);
    expect(applied.nodes).toEqual([
      ...originals,
      { ...neighborCard, y: 962 },
      sideCard,
      { ...ninth, x: 80, y: 768, zoneId: makers.id },
    ]);

    const edited = await request.put(`${app.origin}${NODES_PATH}/${ninth.id}/link-title`, {
      headers: { Authorization: `Bearer ${app.token}` },
      data: { expectedRevision: applied.revision, title: '第九张卡片（已改名）' },
    });
    expect(edited.status()).toBe(200);
    await expect(page.getByRole('article', { name: '第九张卡片（已改名）' })).toBeVisible();
    await localUndo.click();
    await expect(page.getByText('已撤销布局，新卡片保留在暂存位置。')).toBeVisible();
    const undone = await read();
    expect(undone.revision).toBe(applied.revision + 2);
    expect(undone.zones).toEqual(before.zones);
    expect(undone.nodes.slice(0, -1)).toEqual(before.nodes.slice(0, -1));
    expect(undone.nodes.at(-1)).toMatchObject({
      id: ninth.id,
      x: ninth.x,
      y: ninth.y,
      zoneId: null,
      title: '第九张卡片（已改名）',
    });
    await expect(previewButton).toBeEnabled();
    await toolbar.getByRole('button', { name: '整理', exact: true }).click();
    await toolbar.getByRole('button', { name: '整板整理', exact: true }).click();
    await page.getByRole('button', { name: '预览整板布局' }).click();
    await page.getByRole('button', { name: '应用整板布局' }).click();
    await page.getByRole('button', { name: '关闭撤销提示' }).click();
    await expect(previewButton).toBeEnabled();
    await previewButton.click();
    await expect(preview).toBeVisible();
  } finally {
    await agent?.close();
    await app?.stop();
    await folder.dispose();
  }
});
