import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  BoardState,
  SELECTION_PATH,
  ARRANGE_PATH,
  BOARD_HEADER,
  type LinkNode,
  type Point,
  type Zone,
} from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('selects exactly 23 cards across negative-coordinate zones and operates on the whole selection', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await Promise.all([mkdir(join(fixture.root, 'notes')), mkdir(join(fixture.root, 'assets'))]);
    function zone(title: string, x: number, width: number, height = 470): Zone {
      return { id: randomUUID(), title, x, y: -350, width, height };
    }
    const left = zone('左侧资料', -610, 340);
    const right = zone('右侧资料', -270, 410);
    const target = zone('目标分区', 900, 950, 610);
    const locked = { ...zone('锁定参照', 150, 250), settings: { locked: true } };
    const cards: LinkNode[] = Array.from({ length: 23 }, (_, index) => {
      const column = index % 6;
      return {
        id: randomUUID(),
        kind: 'link',
        title: `资料 ${index + 1}`,
        url: `https://example.test/${index + 1}`,
        favicon: null,
        x: -560 + 108 * column,
        y: -248 + 89 * Math.floor(index / 6),
        width: 82,
        height: 49,
        zoneId: column < 3 ? left.id : right.id,
      };
    });
    const pinned: LinkNode = {
      ...cards[0]!,
      id: randomUUID(),
      title: '锁定卡片',
      x: 165,
      y: 60,
      zoneId: locked.id,
    };
    const expectedIds = cards.map(({ id }) => id);
    const manifest = join(fixture.root, 'board.json');
    const initial: BoardState = {
      schemaVersion: 11,
      boardId: randomUUID(),
      revision: 0,
      zones: [left, right, target, locked],
      nodes: [...cards, pinned],
    };
    await writeFile(manifest, JSON.stringify(initial));
    const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
    const revision = async (expected: number) => {
      await expect.poll(async () => (await read()).revision).toBe(expected);
      return read();
    };
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const canvas = page.getByRole('region', { name: '画布' });
    const bar = page.getByRole('group', { name: '选区工具栏' });
    const bounds = (await canvas.boundingBox())!;
    async function drag(from: Point, to: Point) {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 6 });
      await page.mouse.up();
    }
    await drag({ x: bounds.x + 80, y: bounds.y + 190 }, { x: bounds.x + 725, y: bounds.y + 590 });
    await page.getByRole('button', { name: '缩小', exact: true }).click();
    await expect(page.getByLabel('当前缩放')).toHaveText('80%');
    const camera = await page.locator('.canvas-world').evaluate((world) => {
      const transform = new DOMMatrixReadOnly(getComputedStyle(world).transform);
      return { zoom: transform.a, offset: { x: transform.e, y: transform.f } };
    });
    function screen({ x, y }: Point) {
      return {
        x: bounds.x + camera.offset.x + x * camera.zoom,
        y: bounds.y + camera.offset.y + y * camera.zoom,
      };
    }
    const selectButton = page.getByRole('button', { name: '框选', exact: true });
    const background = () =>
      selectButton.evaluate((button) => getComputedStyle(button).backgroundColor);
    await selectButton.hover();
    const hover = await background();
    await selectButton.click();
    await expect(selectButton).toHaveAttribute('aria-pressed', 'true');
    await expect(bar).toHaveCount(0);
    expect(await background()).not.toBe(hover);
    await selectButton.click();
    await expect(selectButton).toHaveAttribute('aria-pressed', 'false');
    expect(await background()).toBe(hover);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(selectButton).toBeFocused();
    await expect(selectButton).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Space');
    await expect(selectButton).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('Escape');
    await expect(selectButton).toHaveAttribute('aria-pressed', 'false');
    await selectButton.click();
    await drag(screen({ x: -597, y: -284 }), screen({ x: 100, y: 95 }));
    const selected = () =>
      page
        .locator('[data-selected-card="true"]')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-node-id')).sort());
    await expect(bar).toContainText('已选 23 张卡片');
    await selectButton.click();
    await expect(selectButton).toHaveAttribute('aria-pressed', 'false');
    expect(await background()).toBe(hover);
    expect(await selected()).toEqual([...expectedIds].sort());
    await selectButton.click();

    async function clickCard(card: LinkNode, modifier?: 'Control' | 'Shift') {
      if (modifier) await page.keyboard.down(modifier);
      const point = screen({ x: card.x + 5, y: card.y + card.height - 5 });
      await page.mouse.click(point.x, point.y);
      if (modifier) await page.keyboard.up(modifier);
    }
    await clickCard(cards[0]!, 'Control');
    await expect(bar).toContainText('已选 22 张卡片');
    await clickCard(cards[0]!, 'Control');
    await expect(bar).toContainText('已选 23 张卡片');
    await bar.getByRole('button', { name: '清空选区' }).click();
    await clickCard(pinned, 'Control');
    await expect(bar).toContainText('其中 1 张已锁定');
    await expect(bar.getByText('从所选卡片新建分区')).toBeDisabled();
    await clickCard(cards[0]!);
    expect(await selected()).toEqual([cards[0]!.id]);
    await expect(page.getByRole('status').filter({ hasText: '请解锁后移动整批' })).toHaveCount(0);
    await clickCard(cards.at(-1)!, 'Shift');
    expect(await selected()).toEqual([...expectedIds].sort());
    await clickCard(pinned, 'Control');
    await expect(bar).toContainText('其中 1 张已锁定');
    await expect(bar.getByRole('button', { name: '删除选区' })).toBeDisabled();
    await expect(bar.getByLabel('对齐与分布')).toBeDisabled();
    const start = screen({ x: cards[0]!.x + 5, y: cards[0]!.y + cards[0]!.height - 5 });
    await drag(start, { x: start.x + 32, y: start.y + 48 });
    await expect(page.getByRole('status').filter({ hasText: '请解锁后移动整批' })).toBeVisible();
    expect(await read()).toEqual(initial);
    await clickCard(pinned, 'Control');
    await drag(start, { x: start.x + 32, y: start.y + 48 });
    const moved = await revision(1);
    for (const [index, node] of moved.nodes.slice(0, 23).entries()) {
      expect(node.x).toBeCloseTo(cards[index]!.x + 40);
      expect(node.y).toBeCloseTo(cards[index]!.y + 60);
      expect(node.zoneId).toBe(cards[index]!.zoneId);
    }
    expect(moved.nodes.at(-1)).toEqual(pinned);
    await expect(bar.getByRole('button', { name: '调整尺寸' })).toBeEnabled();

    await page.keyboard.press('Control+z');
    expect((await revision(2)).nodes).toEqual(initial.nodes);
    await bar.getByRole('button', { name: '调整尺寸' }).click();
    const resize = page.getByRole('dialog', { name: '调整尺寸' });
    await resize.getByLabel('宽度').fill('96');
    await resize.getByLabel('高度').fill('54');
    await resize.getByRole('button', { name: '应用' }).click();
    expect((await revision(3)).nodes).toEqual([
      ...cards.map((card) => ({ ...card, width: 96, height: 54 })),
      pinned,
    ]);
    await expect(page.getByRole('status').filter({ hasText: '已调整选区尺寸' })).toBeVisible();
    await page.keyboard.press('Control+z');
    expect((await revision(4)).nodes).toEqual(initial.nodes);
    await bar.getByRole('button', { name: '加入分区' }).click();
    const joinZone = page.getByRole('dialog', { name: '加入分区' });
    await joinZone.getByLabel('目标分区').selectOption(target.id);
    await joinZone.getByRole('button', { name: '应用' }).click();
    const joined = await revision(5);
    expect(joined.nodes.filter(({ zoneId }) => zoneId === target.id).map(({ id }) => id)).toEqual(
      expectedIds,
    );
    await expect(page.getByRole('status').filter({ hasText: '已更新选区归属' })).toBeVisible();
    await page.keyboard.press('Control+z');
    expect((await revision(6)).nodes).toEqual(initial.nodes);

    let openRequest: { expectedRevision: number; nodeIds: string[] } | undefined;
    await page.route(`**${SELECTION_PATH}/open`, (route) => {
      openRequest = route.request().postDataJSON();
      return route.fulfill({ json: { opened: 22, failed: [cards[0]!.id] } });
    });
    await bar.getByRole('button', { name: '批量打开' }).click();
    const open = page.getByRole('dialog', { name: '批量打开' });
    await expect(open).toContainText('23 张卡片');
    await open.getByRole('button', { name: '取消' }).click();
    expect(openRequest).toBeUndefined();
    await bar.getByRole('button', { name: '批量打开' }).click();
    await open.getByRole('button', { name: '确认打开' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: '无法打开 1 项（资料 1）' }),
    ).toBeVisible();
    expect(openRequest).toEqual({ expectedRevision: 6, nodeIds: expectedIds });

    await bar.getByRole('button', { name: '导出选区' }).click();
    await expect(page.getByRole('status').filter({ hasText: '已导出 23 项' })).toBeVisible();
    const exports = join(fixture.root, 'exports');
    const [exported] = await readdir(exports);
    const exportPaths = await readdir(join(exports, exported!));
    expect(exportPaths.sort()).toEqual(cards.map(({ title }) => `${title}.url`).sort());
    expect(await readFile(join(exports, exported!, '资料 23.url'), 'utf8')).toContain(
      cards.at(-1)!.url,
    );
    expect((await read()).revision).toBe(6);

    await bar.getByRole('button', { name: '复制选区' }).click();
    const duplicated = await revision(7);
    expect(
      duplicated.nodes
        .slice(24)
        .map((node) => node.kind === 'link' && { url: node.url, zoneId: node.zoneId }),
    ).toEqual(cards.map(({ url }) => ({ url, zoneId: null })));
    await expect(page.getByRole('status').filter({ hasText: '已复制选区' })).toBeVisible();
    await page.keyboard.press('Control+z');
    expect((await revision(8)).nodes).toEqual(initial.nodes);

    await bar.getByRole('button', { name: '删除选区' }).click();
    const remove = page.getByRole('dialog', { name: '删除选区' });
    await expect(remove).toContainText('23 张卡片移到回收站');
    await remove.getByRole('button', { name: '取消' }).click();
    expect((await read()).revision).toBe(8);
    await bar.getByRole('button', { name: '删除选区' }).click();
    await remove.getByRole('button', { name: '确认删除' }).click();
    expect((await revision(9)).nodes).toEqual([pinned]);
    await expect(page.getByRole('status').filter({ hasText: '已将选区移到回收站' })).toBeVisible();
    await expect(page.locator('[data-node-id]')).toHaveCount(1);
    await page.keyboard.press('Control+z');
    expect((await revision(10)).nodes).toEqual(initial.nodes);
    await expect(page.locator('[data-node-id]')).toHaveCount(24);

    await selectButton.click();
    await page.getByRole('button', { name: '移动分区 左侧资料' }).click();
    await page.getByRole('button', { name: '全选分区卡片' }).click();
    expect(await selected()).toEqual(
      cards
        .filter(({ zoneId }) => zoneId === left.id)
        .map(({ id }) => id)
        .sort(),
    );
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});

test('creates a zone from only the triangle vertices in one undoable operation', async ({
  page,
}) => {
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await mkdir(join(fixture.root, 'assets'));
    await mkdir(join(fixture.root, 'notes'));
    const nodes: LinkNode[] = [
      [0, -150],
      [-220, 120],
      [220, 120],
      [0, 30],
    ].map(([x, y], i) => ({
      id: randomUUID(),
      kind: 'link',
      title: String(i),
      url: 'https://example.test/',
      favicon: null,
      x: x! + 400,
      y: y! + 260,
      width: 100,
      height: 60,
      zoneId: null,
    }));
    const path = join(fixture.root, 'board.json');
    await writeFile(
      path,
      JSON.stringify({ schemaVersion: 11, boardId: randomUUID(), revision: 0, zones: [], nodes }),
    );
    const read = async () => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const select = async () => {
      for (const node of nodes.slice(0, 3))
        await page
          .locator('[data-node-id="' + node.id + '"]')
          .click({ modifiers: ['Control'], position: { x: 5, y: 45 } });
      await page.getByText('从所选卡片新建分区').click();
    };
    await select();
    await expect(page.getByText('3 张卡片将加入')).toBeVisible();
    await page.getByLabel('分区名称').fill('三角形');
    await page.getByRole('button', { name: '创建分区', exact: true }).click();
    await expect.poll(async () => (await read()).revision).toBe(1);
    const saved = await read();
    expect(saved.zones[0]?.title).toBe('三角形');
    expect(saved.nodes).toEqual(
      nodes.map((n, i) => ({ ...n, zoneId: i === 3 ? null : saved.zones[0]!.id })),
    );
    await page.keyboard.press('Control+z');
    await expect.poll(read).toMatchObject({ revision: 2, nodes, zones: [] });
    await page.keyboard.press('Control+y');
    await expect.poll(read).toMatchObject({ nodes: saved.nodes, zones: saved.zones, revision: 3 });
    const redone = await read();
    await app.stop();
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await select();
    await expect(page.getByText(/3 张将迁出原分区/)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('分区名称')).toHaveCount(0);
    expect(await read()).toEqual(redone);
    await page.getByText('从所选卡片新建分区').click();
    const competing = await page.request.post(app.origin + '/api/v1/board/layout', {
      headers: { Authorization: 'Bearer ' + app.token },
      data: { expectedRevision: 3, zoneOps: [], moves: [{ nodeId: nodes[3]!.id, x: 415, y: 290 }] },
    });
    expect(competing.status()).toBe(200);
    const current = await read();
    await page.getByRole('button', { name: '创建分区', exact: true }).click();
    await expect(page.getByText('画布已有更新，请重新确认分区范围。')).toBeVisible();
    expect(await read()).toEqual(current);
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});

test('transfers a mixed marquee selection and adjusts whole zones without truncating', async ({
  page,
}, info) => {
  const fixture = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await Promise.all([mkdir(join(fixture.root, 'notes')), mkdir(join(fixture.root, 'assets'))]);
    const zones = ['项目', '参考', '素材'].map((title, i) => ({
      title,
      id: randomUUID(),
      x: 40 + i * 340,
      y: 45,
      width: 330,
      height: i === 2 ? 10500 : 350,
    }));
    const nodes: LinkNode[] = Array.from({ length: 207 }, (_, i) => ({
      kind: 'link',
      id: randomUUID(),
      title: '资料 ' + (i + 1),
      url: 'https://example.test/' + i,
      favicon: null,
      x: i < 6 ? 70 + i * 105 : 760 + (i % 2) * 120,
      y: i < 6 ? 150 : 150 + Math.floor((i - 6) / 2) * 100,
      width: 82,
      height: 60,
      zoneId: zones[i < 3 ? 0 : i < 6 ? 1 : 2]!.id,
    }));
    const board: BoardState = {
      schemaVersion: 11,
      boardId: randomUUID(),
      revision: 0,
      zones,
      nodes,
    };
    await writeFile(join(fixture.root, 'board.json'), JSON.stringify(board));
    app = await startBoard(fixture.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    const picker = page.getByRole('combobox', { name: '画布', exact: true });
    for (const name of ['归档', '备份']) {
      await page.getByRole('button', { name: '新建画布' }).click();
      await page.getByRole('textbox', { name: '画布名称' }).fill(name);
      await page.getByRole('button', { name: '创建画布', exact: true }).click();
      await expect(picker.locator('option:checked')).toHaveText(name);
    }
    await picker.selectOption(board.boardId);
    await page.getByRole('button', { name: '框选', exact: true }).click();
    const bounds = (await page.getByRole('region', { name: '画布' }).boundingBox())!;
    await page.mouse.move(bounds.x + 55, bounds.y + 128);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 580, bounds.y + 235, { steps: 6 });
    await page.mouse.up();
    const bar = page.getByRole('group', { name: '选区工具栏' });
    await expect(bar).toContainText('已选 5 张');
    await bar.screenshot({ path: info.outputPath('bar.png') });
    await bar.getByRole('button', { name: '移动到画布' }).click();
    const dialog = page.getByRole('dialog', { name: '移动到画布' });
    const box = (name: string) => dialog.getByRole('checkbox', { name, exact: true });
    await expect(dialog.locator('.copy-member:has(:checked)')).toHaveText([
      '资料 1',
      '资料 2',
      '资料 3',
      '资料 4',
      '资料 5',
    ]);
    const preview = dialog.getByRole('button', { name: '预览落位' });
    const confirm = dialog.getByRole('button', { name: '确认移动' });
    await preview.click();
    await expect(confirm).toBeVisible();
    await dialog.screenshot({ path: info.outputPath('mixed.png') });
    await dialog.getByLabel('目标画布').selectOption({ index: 1 });
    await expect(confirm).toHaveCount(0);
    await preview.click();
    await expect(confirm).toBeVisible();
    await box('全选 参考').click();
    await expect(confirm).toHaveCount(0);
    await expect(dialog).toContainText('已选 6 张');
    await box('全选 参考').uncheck();
    await box('全选 项目').uncheck();
    await expect(preview).toBeDisabled();
    await box('全选 素材').check();
    await expect(dialog.getByRole('alert')).toContainText('201 张，每次最多 200 张');
    await expect(preview).toBeDisabled();
    await dialog.getByRole('button', { name: '展开 素材' }).click();
    await box('资料 7').uncheck();
    await expect(preview).toBeEnabled();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await bar.getByRole('button', { name: '移动到画布' }).click();
    await expect(dialog).toContainText('已选 5 张');
    await preview.click();
    await expect(confirm).toBeVisible();
    const update = await page.request.post(app.origin + ARRANGE_PATH, {
      headers: { Authorization: 'Bearer ' + app.token, [BOARD_HEADER]: board.boardId },
      data: {
        expectedRevision: 0,
        moves: [],
        zoneOps: [{ op: 'upsert', zone: { ...zones[0], title: '项目归集' } }],
      },
    });
    expect(update.ok(), await update.text()).toBe(true);
    await expect(confirm).toHaveCount(0);
    await expect(box('全选 项目归集')).toBeChecked();
  } finally {
    await app?.stop();
    await fixture.dispose();
  }
});
