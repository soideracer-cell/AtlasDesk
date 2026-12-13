import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import {
  BoardState,
  CREATE_LINK_PATH,
  FILE_NODE_SIZE,
  IMAGE_NODE_SIZE,
  LINK_NODE_SIZE,
  MARKDOWN_NODE_SIZE,
  type CanvasNode,
} from '../../shared/src/index.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('packs mixed cards, appends the ninth card in a new row, and closes the gap on request', async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1440, height: 1240 });
  const folder = await temporaryBoard(false);
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const notes = join(folder.root, 'notes');
    const assets = join(folder.root, 'assets');
    await Promise.all([mkdir(notes), mkdir(assets)]);
    const makers = {
      id: randomUUID(),
      title: '极客与创客',
      x: 70,
      y: 48,
      width: 764,
      height: 1050,
    };
    const neighbor = {
      id: randomUUID(),
      title: '参考资料',
      x: 900,
      y: 48,
      width: 450,
      height: 340,
    };
    const small = { id: randomUUID(), title: '窄分区', x: 900, y: 590, width: 180, height: 120 };
    const contentId = randomUUID();
    const imageId = randomUUID();
    const fileId = randomUUID();
    function position(index: number) {
      return {
        id: randomUUID(),
        zoneId: makers.id,
        x: index % 2 === 0 ? 111 : 482,
        y: 112 + Math.floor(index / 2) * 205 + (index % 2 === 0 ? 7 : 0),
      };
    }
    function link(index: number, title: string) {
      return {
        ...position(index),
        ...LINK_NODE_SIZE,
        kind: 'link' as const,
        url: 'https://example.test/makers',
        title,
        favicon: null,
      };
    }
    const ordered = [
      link(0, '打印项目'),
      {
        ...position(1),
        ...FILE_NODE_SIZE,
        kind: 'file',
        name: '移走的规格.pdf',
        bytes: 7,
        asset: { id: fileId, ext: 'bin' },
      },
      { ...position(2), ...MARKDOWN_NODE_SIZE, kind: 'markdown', name: '实验记录.md', contentId },
      link(3, '打印资料'),
      {
        ...position(4),
        ...IMAGE_NODE_SIZE,
        kind: 'image',
        name: '校准图.png',
        asset: { id: imageId, ext: 'png' },
      },
      link(5, '工具索引'),
      {
        ...position(6),
        ...FILE_NODE_SIZE,
        kind: 'file',
        name: '材料规格.pdf',
        bytes: 7,
        asset: { id: fileId, ext: 'bin' },
      },
      link(7, '材料指南'),
    ] as const satisfies readonly CanvasNode[];
    const neighboring = { ...link(0, '邻区原卡'), x: 930, y: 115, zoneId: neighbor.id };
    const zones = [makers, neighbor, small];
    const manifest = join(folder.root, 'board.json');
    await Promise.all([
      writeFile(
        manifest,
        JSON.stringify({
          schemaVersion: 1,
          boardId: randomUUID(),
          revision: 0,
          zones,
          nodes: [...ordered].reverse().concat(neighboring),
        }),
      ),
      writeFile(join(notes, `${contentId}.md`), '# 实验记录'),
      writeFile(join(assets, `${imageId}.png`), fixturePng),
      writeFile(join(assets, `${fileId}.bin`), 'fixture'),
    ]);
    const read = async () => BoardState.parse(JSON.parse(await readFile(manifest, 'utf8')));
    app = await startBoard(folder.root);
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '移动分区 极客与创客' }).click();
    const controls = page.getByRole('group', { name: '分区设置 极客与创客' });
    const compact = controls.getByRole('button', { name: '收紧分区' });
    await expect(controls).toContainText('8 张卡片');
    await compact.click();
    await expect(page.getByText('已收紧「极客与创客」。')).toBeVisible();
    const packed = await read();
    expect(packed.revision).toBe(1);
    const at = (state: BoardState, id: string) => state.nodes.find((node) => node.id === id);
    for (const [index, card] of ordered.entries()) {
      const leftCard = ordered[index - 1];
      const rowTop = [96, 264, 500, 756][Math.floor(index / 2)];
      expect(at(packed, card.id)).toMatchObject({
        x: index % 2 === 0 ? 86 : 102 + leftCard!.width,
        y: rowTop,
        width: card.width,
        height: card.height,
        zoneId: makers.id,
      });
    }

    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();
    await toolbar.getByLabel('网址', { exact: true }).fill('https://example.test/ninth');
    await toolbar.getByLabel(/自定义标题/).fill('第九张卡片');
    await toolbar.getByRole('button', { name: '添加网址', exact: true }).click();
    await expect(controls).toContainText('9 张卡片');
    const nine = await read();
    const ninth = nine.nodes.find((node) => node.kind === 'link' && node.title === '第九张卡片');
    expect(ninth).toMatchObject({ x: 86, y: 924, zoneId: makers.id });
    expect(nine.nodes.slice(0, packed.nodes.length)).toEqual(packed.nodes);

    const removed = page.getByRole('article', { name: '移走的规格.pdf' });
    const box = await removed.boundingBox();
    if (!box) throw new Error('The card to move must be visible');
    await page.mouse.move(box.x + 65, box.y + 23);
    await page.mouse.down();
    await page.mouse.move(1030, 520, { steps: 8 });
    await page.mouse.up();
    await expect(controls).toContainText('8 张卡片');
    const withGap = await read();
    const moved = at(withGap, ordered[1].id);
    expect(moved).toMatchObject({ zoneId: null });
    expect(withGap.nodes.filter(({ id }) => id !== moved!.id)).toEqual(
      nine.nodes.filter(({ id }) => id !== moved!.id),
    );

    await compact.click();
    await expect(page.getByText('已收紧「极客与创客」。')).toBeVisible();
    const tightened = await read();
    expect(at(tightened, ordered[2].id)).toMatchObject({ x: 438, y: 96, zoneId: makers.id });
    expect(at(tightened, ninth!.id)).toMatchObject({ x: 438, y: 756, zoneId: makers.id });
    expect(at(tightened, moved!.id)).toEqual(moved);
    expect(at(tightened, neighboring.id)).toEqual(neighboring);
    expect(tightened.zones).toEqual(zones);
    expect(tightened.revision).toBe(withGap.revision + 1);
    await compact.click();
    await expect(page.getByText('分区内卡片已收紧。')).toBeVisible();
    expect(await read()).toEqual(tightened);

    const rejected = await request.post(`${app.origin}${CREATE_LINK_PATH}`, {
      headers: { Authorization: `Bearer ${app.token}` },
      data: {
        id: randomUUID(),
        x: 0,
        y: 0,
        zoneId: small.id,
        expectedRevision: tightened.revision,
        url: 'https://example.test/too-large',
      },
    });
    expect(rejected.status()).toBe(422);
    expect(await rejected.json()).toMatchObject({ error: { code: 'ZONE_NO_SPACE' } });
    await page.getByRole('button', { name: '移动分区 窄分区' }).click();
    await page.getByRole('button', { name: '新建便签' }).click();
    await expect(page.getByText(/当前分区无法放入便签/)).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await read()).toEqual(tightened);
  } finally {
    await app?.stop();
    await folder.dispose();
  }
});
