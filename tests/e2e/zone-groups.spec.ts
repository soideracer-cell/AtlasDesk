import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';
import { BoardState, type LinkNode, type Zone } from '../../shared/src/index.js';
import { callMcp, connectMcp } from '../../server/test/mcp-client.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('groups the three 产品官网 categories, moves and organizes them, and ungroups without data loss', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1200, height: 920 });
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  let agent: Awaited<ReturnType<typeof connectMcp>> | undefined;
  try {
    await Promise.all([mkdir(join(folder.root, 'notes')), mkdir(join(folder.root, 'assets'))]);
    function zone(title: string, x: number, y: number, width = 360, height = 215): Zone {
      return { id: randomUUID(), title, x, y, width, height };
    }
    function link(title: string, member: Zone, dx: number, dy: number): LinkNode {
      return {
        id: randomUUID(),
        kind: 'link',
        url: 'https://example.test/',
        title,
        x: member.x + dx,
        y: member.y + dy,
        width: 128,
        height: 68,
        zoneId: member.id,
        favicon: null,
      };
    }
    const outer = zone('产品官网', 60, 80, 1930, 675);
    const first = zone('设计工具', 128, 180);
    const second = zone('开发平台', 640, 195);
    const far = zone('品牌参考', 1536, 465);
    const index = zone('索引', 24, 24, 230, 112);
    const categories = [first, second, far];
    const cards = [
      link('设计卡一', first, 60, 68),
      link('设计卡二', first, 192, 125),
      link('开发卡', second, 24, 57),
      link('品牌卡', far, 42, 60),
    ];
    const initial: BoardState = {
      schemaVersion: 1,
      boardId: randomUUID(),
      revision: 0,
      zones: [outer, ...categories, index],
      nodes: cards,
    };
    const manifest = join(folder.root, 'board.json');
    await writeFile(manifest, JSON.stringify(initial));
    const diskText = () => readFile(manifest, 'utf8');
    const read = async () => BoardState.parse(JSON.parse(await diskText()));
    const groupHandle = page.getByRole('button', { name: '移动编组 产品官网', exact: true });
    const zoneHandle = (title: string) =>
      page.getByRole('button', { name: `移动分区 ${title}`, exact: true });
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    const zoneSettings = (title: string) => page.getByRole('group', { name: `分区设置 ${title}` });
    const groupSettings = page.getByRole('group', { name: '编组设置 产品官网' });
    const preview = page.getByRole('region', { name: '整板整理预览' });
    const layoutSettings = page.getByRole('region', { name: '整板整理设置' });
    const undo = page.getByRole('button', { name: '撤销整板布局' });
    const waitForRevision = async (revision: number) => {
      await expect.poll(async () => (await read()).revision).toBe(revision);
      return read();
    };
    async function reorganize(menu: '分区编组' | '整板整理') {
      await toolbar.getByRole('button', { name: '整理', exact: true }).click();
      await toolbar.getByRole('button', { name: menu, exact: true }).click();
    }
    async function drag(handle: Locator, x: number, y: number) {
      await expect(handle).toBeInViewport();
      const box = await handle.boundingBox();
      if (!box) throw new Error('Expected a drag handle');
      const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(start.x + x, start.y + y, { steps: 5 });
      await page.mouse.up();
    }
    const shift = <T extends { x: number; y: number }>(item: T, x: number, y: number) => ({
      ...item,
      x: item.x + x,
      y: item.y + y,
    });

    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(groupHandle).toHaveCount(0);
    await expect(zoneHandle('产品官网')).toBeVisible();
    expect(await read()).toEqual(initial);

    await reorganize('分区编组');
    const form = page.getByRole('form', { name: '分区编组' });
    await form.getByLabel('组名').fill('产品官网');
    for (const { title } of categories) await form.getByRole('checkbox', { name: title }).check();
    await form.getByRole('button', { name: '创建编组' }).click();
    await expect(groupHandle).toBeVisible();
    const grouped = await waitForRevision(1);
    const group = grouped.zoneGroups?.[0];
    if (!group) throw new Error('Expected the group to be persisted');
    expect(grouped).toEqual({
      ...initial,
      schemaVersion: 11,
      revision: 1,
      zoneGroups: [{ id: group.id, title: '产品官网', zoneIds: categories.map(({ id }) => id) }],
      regionActivity: { zones: {}, groups: { [group.id]: expect.any(String) } },
    });
    agent = await connectMcp(folder.root);
    expect((await agent.snapshot()).board.zoneGroups).toEqual(grouped.zoneGroups);
    const invalidMove = await callMcp(agent.client, 'batch_arrange', {
      expectedRevision: grouped.revision,
      zoneOps: [{ op: 'upsert', zone: shift(second, 12, 0) }],
      moves: [],
    });
    expect(invalidMove.error).toMatchObject({ code: 'ZONE_GROUP_CONFLICT' });
    expect(await read()).toEqual(grouped);

    await zoneHandle(second.title).click();
    await expect(zoneSettings(second.title)).toBeVisible();
    await expect(groupSettings).toHaveCount(0);
    await drag(zoneHandle(second.title), 40, 20);
    const single = await waitForRevision(2);
    expect(single.zones).toEqual([outer, first, shift(second, 40, 20), far, index]);
    expect(single.nodes).toEqual(
      cards.map((card) => (card.zoneId === second.id ? shift(card, 40, 20) : card)),
    );

    await expect(zoneHandle(far.title)).toHaveCount(0);
    await expect(page.getByRole('article', { name: '品牌卡' })).toHaveCount(0);
    await drag(groupHandle, 100, 55);
    await expect(groupSettings).toBeVisible();
    const translated = await waitForRevision(3);
    const memberIds = new Set(group.zoneIds);
    expect(translated.zones).toEqual(
      single.zones.map((entry) => (memberIds.has(entry.id) ? shift(entry, 100, 55) : entry)),
    );
    expect(translated.nodes).toEqual(single.nodes.map((card) => shift(card, 100, 55)));

    await zoneHandle(first.title).click();
    await zoneSettings(first.title).getByRole('button', { name: '收紧分区' }).click();
    await expect(page.getByText('已收紧「设计工具」。')).toBeVisible();
    const compacted = await waitForRevision(4);
    expect(compacted.zones).toEqual(translated.zones);
    expect(compacted.nodes.slice(2)).toEqual(translated.nodes.slice(2));
    expect(compacted.nodes.slice(0, 2)).toMatchObject([
      { x: first.x + 100 + 16, y: first.y + 55 + 48, zoneId: first.id },
      { x: first.x + 100 + 160, y: first.y + 55 + 48, zoneId: first.id },
    ]);

    await reorganize('整板整理');
    await layoutSettings.getByRole('checkbox', { name: '产品官网（整组）' }).check();
    await layoutSettings.getByRole('button', { name: '预览整板布局' }).click();
    await expect(page.locator(`[data-board-layout-locked="${group.id}"]`)).toContainText(
      '本次锁定',
    );
    await preview.getByRole('button', { name: '取消预览' }).click();
    expect(await read()).toEqual(compacted);
    await reorganize('整板整理');
    await layoutSettings.getByRole('button', { name: '预览整板布局' }).click();
    const groupTarget = page.locator(`[data-board-layout-after="${group.id}"]`);
    await expect(groupTarget).toContainText('产品官网 · 3 个分区');
    await expect(groupTarget.locator('[data-board-layout-member]')).toHaveCount(3);
    await page.screenshot({ path: testInfo.outputPath('zone-group-arrangement.png') });
    await preview.getByRole('button', { name: '应用整板布局' }).click();
    await expect(undo).toBeEnabled();
    const arranged = await waitForRevision(5);
    const anchorBefore = compacted.zones.find(({ id }) => id === first.id)!;
    const anchorAfter = arranged.zones.find(({ id }) => id === first.id)!;
    const delta = { x: anchorAfter.x - anchorBefore.x, y: anchorAfter.y - anchorBefore.y };
    expect(delta).not.toEqual({ x: 0, y: 0 });
    expect(arranged.zones.filter(({ id }) => memberIds.has(id))).toEqual(
      compacted.zones
        .filter(({ id }) => memberIds.has(id))
        .map((entry) => shift(entry, delta.x, delta.y)),
    );
    expect(arranged.nodes).toEqual(compacted.nodes.map((card) => shift(card, delta.x, delta.y)));
    expect(arranged.zoneGroups).toEqual([group]);

    const movedZoneIds = arranged.zones.flatMap(({ id, x, y }, index) => {
      const before = compacted.zones[index];
      return before?.x === x && before.y === y ? [] : [id];
    });
    const arrangedActivity = {
      zones: {
        ...compacted.regionActivity?.zones,
        ...Object.fromEntries(movedZoneIds.map((id) => [id, expect.any(String)])),
      },
      groups: grouped.regionActivity?.groups,
    };
    await undo.click();
    await expect(page.getByText('已撤销整板布局。')).toBeVisible();
    expect(await waitForRevision(6)).toEqual({
      ...compacted,
      revision: 6,
      regionActivity: arrangedActivity,
    });
    await reorganize('整板整理');
    await layoutSettings.getByRole('button', { name: '预览整板布局' }).click();
    await preview.getByRole('button', { name: '应用整板布局' }).click();
    await expect(undo).toBeEnabled();
    const redone = await waitForRevision(7);
    expect(redone).toEqual({
      ...arranged,
      revision: 7,
      regionActivity: arrangedActivity,
    });

    await agent.close();
    agent = undefined;
    await app.stop();
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await groupHandle.click();
    await groupSettings.getByRole('button', { name: '解组' }).click();
    await expect(groupHandle).toHaveCount(0);
    const ungrouped = await waitForRevision(8);
    expect(ungrouped).toEqual({
      ...arranged,
      revision: 8,
      zoneGroups: [],
      regionActivity: { zones: redone.regionActivity?.zones, groups: {} },
    });
  } finally {
    await agent?.close();
    await app?.stop();
    await folder.dispose();
  }
});
