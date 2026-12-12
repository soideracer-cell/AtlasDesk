import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { BoardState, type LinkNode, type Zone } from '../../shared/src/index.js';
import { callMcp, connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('folds zones and groups, restores focus, and reloads persistent region settings', async ({
  page,
}) => {
  const { root, dispose } = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await Promise.all([mkdir(join(root, 'notes')), mkdir(join(root, 'assets'))]);
    function zone(title: string, x: number): Zone {
      return { id: randomUUID(), title, x, y: 235, width: 300, height: 230 };
    }
    function card(title: string, owner: Zone | null): LinkNode {
      return {
        id: randomUUID(),
        kind: 'link',
        title,
        url: 'https://example.test/',
        favicon: null,
        x: owner ? owner.x + 20 : 790,
        y: owner ? owner.y + 95 : 340,
        width: 170,
        height: 90,
        zoneId: owner?.id ?? null,
      };
    }
    const research = zone('研究区', 90);
    const library = zone('资料区', 430);
    const group = { id: randomUUID(), title: '项目资料', zoneIds: [research.id, library.id] };
    const reading = card('研究卡片', research);
    const reference = card('参考卡片', library);
    const loose = card('未分区卡片', null);
    const nodes = [reading, reference, loose];
    const path = join(root, 'board.json');
    const stored = async () => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 3,
        boardId: randomUUID(),
        revision: 0,
        zones: [research, library],
        zoneGroups: [group],
        nodes,
      }),
    );
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);

    const researchCard = page.getByRole('article', { name: '研究卡片' });
    const referenceCard = page.getByRole('article', { name: '参考卡片' });
    const looseCard = page.getByRole('article', { name: '未分区卡片' });
    const zoneHandle = page.getByRole('button', { name: '移动分区 研究区' });
    const groupHandle = page.getByRole('button', { name: '移动编组 项目资料' });
    const zonePanel = page.getByRole('group', { name: '分区设置 研究区' });
    const groupPanel = page.getByRole('group', { name: '编组设置 项目资料' });
    const world = page.locator('.canvas-world');
    const canvas = page.getByRole('region', { name: '画布' });
    const view = await canvas.boundingBox();
    if (!view) throw new Error('Canvas bounds are unavailable');
    await page.mouse.move(view.x + 745, view.y + 155);
    await page.mouse.down();
    await page.mouse.move(view.x + 815, view.y + 195, { steps: 5 });
    await page.mouse.up();
    await expect(world).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 70, 40)');

    await zoneHandle.dblclick();
    const focus = page.getByRole('group', { name: '聚焦视图' });
    await expect(focus).toContainText(research.title);
    await expect(world).not.toHaveCSS('transform', 'matrix(1, 0, 0, 1, 70, 40)');
    await focus.getByRole('checkbox', { name: '隐藏其他区域' }).check();
    await expect(researchCard).toBeVisible();
    await expect(referenceCard).toHaveCount(0);
    await expect(looseCard).toHaveCount(0);
    await page.getByRole('button', { name: '放大', exact: true }).click();
    await focus.getByRole('button', { name: '退出聚焦' }).click();
    await expect(referenceCard).toBeVisible();
    await expect(looseCard).toBeVisible();
    await expect(world).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 70, 40)');
    expect((await stored()).revision).toBe(0);

    await zoneHandle.click();
    await zonePanel.getByRole('button', { name: '编辑图标和说明' }).click();
    await zonePanel.getByLabel('图标').fill('🔎');
    await zonePanel.getByLabel('说明').fill('隔离画布的测试说明');
    await zonePanel.getByRole('button', { name: '保存图标和说明' }).click();
    await expect(zonePanel).toContainText('隔离画布的测试说明');
    await zonePanel.getByRole('button', { name: '折叠', exact: true }).click();
    await expect(zoneHandle).toContainText('1 张卡片');
    await expect(zoneHandle).toContainText('网站 1');
    await expect(zoneHandle.locator('time')).toHaveAttribute('datetime', /^\d{4}-/);
    await expect(researchCard).toHaveCount(0);
    await zonePanel.getByRole('button', { name: '展开', exact: true }).click();
    await expect(researchCard).toBeVisible();
    await zonePanel.getByRole('button', { name: '折叠', exact: true }).click();
    await expect(researchCard).toHaveCount(0);

    await groupHandle.dblclick();
    await expect(focus).toContainText(group.title);
    await focus.getByRole('button', { name: '退出聚焦' }).click();
    await expect(world).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 70, 40)');
    await groupPanel.getByRole('button', { name: '持久锁定', exact: true }).click();
    await expect(groupHandle).toContainText('🔒');
    const locked = await stored();
    const bounds = await referenceCard.boundingBox();
    if (!bounds) throw new Error('Reference card bounds are unavailable');
    await page.mouse.move(bounds.x + 25, bounds.y + 65);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 80, bounds.y + 105, { steps: 6 });
    await page.mouse.up();
    await expect(page.locator('[data-zone-resize]')).toHaveCount(0);
    expect(await stored()).toEqual(locked);
    const agent = await connectMcp(root);
    try {
      const result = await callMcp(agent.client, 'batch_arrange', {
        expectedRevision: locked.revision,
        layout: 'grid',
        zoneId: library.id,
      });
      expect(result.error?.code).toBe('REGION_LOCKED');
      expect((await agent.snapshot()).board.zoneGroups).toEqual([group]);
      expect(await stored()).toEqual(locked);
    } finally {
      await agent.close();
    }

    await page.getByRole('button', { name: '整理', exact: true }).click();
    await page.getByRole('button', { name: '整板整理', exact: true }).click();
    const arrange = page.getByRole('region', { name: '整板整理设置' });
    await expect(arrange.getByRole('group', { name: '锁定本次整理的分区' })).toBeVisible();
    const persistent = arrange.getByRole('checkbox', { name: /项目资料.*持久锁定/ });
    await expect(persistent).toBeChecked();
    await expect(persistent).toBeDisabled();
    await arrange.getByRole('button', { name: '取消', exact: true }).click();

    await groupHandle.click();
    await groupPanel.getByRole('button', { name: '折叠', exact: true }).click();
    await expect(groupHandle).toContainText('2 张卡片');
    await expect(zoneHandle).toHaveCount(0);
    await expect(referenceCard).toHaveCount(0);
    const saved = await stored();
    expect(saved.nodes).toEqual(nodes);
    expect(saved.zones).toEqual([
      {
        ...research,
        settings: {
          icon: '🔎',
          description: '隔离画布的测试说明',
          collapsed: true,
        },
      },
      library,
    ]);

    await app.stop();
    app = await startBoard(root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(groupHandle).toContainText('2 张卡片');
    await expect(zoneHandle).toHaveCount(0);
    await groupHandle.click();
    await expect(groupPanel.getByRole('button', { name: '解除持久锁定' })).toBeVisible();
    await groupPanel.getByRole('button', { name: '展开', exact: true }).click();
    await expect(referenceCard).toBeVisible();
    await expect(researchCard).toHaveCount(0);
    await zoneHandle.click();
    await expect(zonePanel).toContainText('由编组锁定');
    await zonePanel.getByRole('button', { name: '展开', exact: true }).click();
    await expect(researchCard).toBeVisible();
    expect((await stored()).nodes).toEqual(nodes);
  } finally {
    await app?.stop();
    await dispose();
  }
});
