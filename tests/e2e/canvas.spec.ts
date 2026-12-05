import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { demoNodeId, temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

test('draws a zone around cards, resizes its edges, highlights membership and removes only the zone', async ({
  page,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const card = page.locator(`[data-node-id="${demoNodeId}"]`);
  await page.goto(app.origin);
  await connect(page, app.token);
  await expect(card).toBeVisible();
  const canvas = (await page.getByRole('region', { name: '画布' }).boundingBox())!;
  async function drag(x: number, y: number, toX: number, toY: number) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(toX, toY, { steps: 6 });
  }
  await page.getByRole('button', { name: '整理', exact: true }).click();
  await page.getByRole('button', { name: '新建分区' }).click();
  await expect(page.getByText('拖框划定分区', { exact: false })).toBeVisible();
  await drag(canvas.x + 550, canvas.y + 432, canvas.x + 125, canvas.y + 90);
  await expect(page.locator('[data-zone-preview]')).toBeVisible();
  await expect(card).toHaveAttribute('data-zone-highlight', 'prospective');
  await page.mouse.up();
  await page.getByRole('textbox', { name: '分区名称' }).fill('研究资料');
  await page.getByRole('button', { name: '创建分区' }).click();
  const zone = page.getByRole('group', { name: '研究资料', exact: true });
  const controls = page.getByRole('group', { name: '分区设置 研究资料' });
  await expect(zone).toBeVisible();
  const id = (await zone.getAttribute('data-zone-region'))!;
  await expect(card).toHaveAttribute('data-zone-id', id);
  await expect(controls).toContainText('1 张卡片');

  const edge = page.locator('[data-zone-resize="e"]');
  const before = (await edge.boundingBox())!;
  await drag(before.x + 4, before.y + 55, canvas.x + 270, before.y + 55);
  await expect(controls).toContainText('0 张卡片');
  await page.mouse.up();
  await expect(card).not.toHaveAttribute('data-zone-id', id);
  const after = (await edge.boundingBox())!;
  await drag(after.x + 4, after.y + 50, canvas.x + 530, after.y + 50);
  await page.mouse.up();
  await expect(card).toHaveAttribute('data-zone-id', id);

  const note = (await card.boundingBox())!;
  await drag(note.x + 30, note.y + 105, note.x + 450, note.y + 105);
  await expect(page.getByText('松手移出「研究资料」')).toBeVisible();
  await page.mouse.up();
  await expect(card).not.toHaveAttribute('data-zone-id', id);
  const movedCard = (await card.boundingBox())!;
  await drag(movedCard.x + 32, movedCard.y + 103, movedCard.x - 390, movedCard.y + 103);
  await expect(page.getByText('松手加入「研究资料」')).toBeVisible();
  await expect(zone).toHaveAttribute('data-drop-target', 'true');
  await page.mouse.up();
  await expect(card).toHaveAttribute('data-zone-id', id);

  await page.getByRole('button', { name: '移动分区 研究资料' }).click();
  await controls.getByRole('button', { name: '删除分区', exact: true }).click();
  await controls.getByRole('button', { name: '确认删除分区' }).click();
  await expect(zone).toHaveCount(0);
  await expect(card).toBeVisible();
  const stored = JSON.parse(await readFile(join(root, 'board.json'), 'utf8'));
  expect(stored.zones).toEqual([]);
  expect(stored.nodes.find((node: { id: string }) => node.id === demoNodeId)).toMatchObject({
    zoneId: null,
  });
});

test('pans, anchors zoom, saves one scaled drag, and reopens after a process crash', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const notePath = join(root, 'files', demoNodeId, '便签-123e4567.md');
  const markdown = await readFile(notePath, 'utf8');
  const viewport = page.getByRole('region', { name: '画布' });
  const node = page.locator(`[data-node-id="${demoNodeId}"]`);

  await page.goto(app.origin);
  await connect(page, app.token);
  await expect(node).toHaveCount(1);
  const start = (await node.boundingBox())!;
  const canvas = (await viewport.boundingBox())!;
  await page.mouse.move(canvas.x + 35, canvas.y + 30);
  await page.mouse.down();
  await page.mouse.move(canvas.x + 125, canvas.y + 85, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await node.boundingBox())?.x).toBeCloseTo(start.x + 90, 0);
  const panned = (await node.boundingBox())!;
  expect(panned.y).toBeCloseTo(start.y + 55, 0);

  const gripX = panned.x + panned.width * 0.2;
  const gripY = panned.y + panned.height * 0.2;
  await page.mouse.move(gripX, gripY);
  await page.mouse.wheel(0, -150);
  await expect(page.getByLabel('当前缩放')).not.toHaveText('100%');
  const zoomed = (await node.boundingBox())!;
  expect(zoomed.x + zoomed.width * 0.2).toBeCloseTo(gripX, 0);
  expect(zoomed.y + zoomed.height * 0.2).toBeCloseTo(gripY, 0);

  let writes = 0;
  page.on('request', (entry) => {
    if (entry.url().endsWith('/board/layout')) writes++;
  });
  await page.mouse.down();
  await page.mouse.move(gripX + 100, gripY + 50, { steps: 8 });
  await expect.poll(async () => (await node.boundingBox())?.x).toBeCloseTo(zoomed.x + 100, 0);
  expect(writes).toBe(0);
  const write = page.waitForResponse((response) => response.url().endsWith('/board/layout'));
  await page.mouse.up();
  expect(await (await write).json()).toEqual({ revision: 1, changed: true });
  expect(writes).toBe(1);
  const persisted = JSON.parse(await readFile(join(root, 'board.json'), 'utf8'));
  const zoom = zoomed.width / 320;
  expect(persisted.nodes[0].x).toBeCloseTo(160 + 100 / zoom, 0);
  expect(persisted.nodes[0].y).toBeCloseTo(140 + 50 / zoom, 0);

  await expect(startBoard(root)).rejects.toThrow(/locked/);
  await app.stop('SIGKILL');
  const restarted = await startBoard(root);
  try {
    expect(restarted.token).not.toBe(app.token);
    await page.goto(restarted.origin);
    await connect(page, restarted.token);
    const refreshed = await request.get(`${restarted.origin}/api/v1/board`, {
      headers: { Authorization: `Bearer ${restarted.token}` },
    });
    expect(await refreshed.json()).toEqual(persisted);
    const restored = (await node.boundingBox())!;
    expect(restored.x).toBeCloseTo(persisted.nodes[0].x, 0);
    expect(restored.y).toBeCloseTo((await viewport.boundingBox())!.y + persisted.nodes[0].y, 0);
    expect(await readFile(notePath, 'utf8')).toBe(markdown);
  } finally {
    await restarted.stop();
  }
});

test('retains a conflicting drag and retries only when requested', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { origin, token } = fixtureBoard.app;
  await page.goto(origin);
  await connect(page, token);
  const node = page.locator(`[data-node-id="${demoNodeId}"]`);
  const box = (await node.boundingBox())!;
  await page.mouse.move(box.x + 25, box.y + 25);
  await page.mouse.down();
  const competing = await request.post(`${origin}/api/v1/board/layout`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { expectedRevision: 0, zoneOps: [], moves: [{ nodeId: demoNodeId, x: 470, y: 160 }] },
  });
  expect(competing.status()).toBe(200);
  await page.mouse.move(box.x + 115, box.y + 70, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByText('画布已被其他窗口更新，拖拽位置仍保留。')).toBeVisible();
  expect((await node.boundingBox())?.x).toBeCloseTo(box.x + 90, 0);
  const retry = page.waitForResponse((response) => response.url().endsWith('/board/layout'));
  await page.getByRole('button', { name: '按当前位置重试' }).click();
  expect(await (await retry).json()).toEqual({ revision: 2, changed: true });
  await expect(page.getByRole('button', { name: '按当前位置重试' })).toHaveCount(0);
  const saved = await request.get(`${origin}/api/v1/board`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect((await saved.json()).nodes[0]).toMatchObject({ x: 250, y: 185 });
});

test('moves a zone and its off-screen members, and changes membership at drop', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { origin, token } = fixtureBoard.app;
  const headers = { Authorization: `Bearer ${token}` };
  const zone = {
    id: '123e4567-e89b-42d3-a456-426614174052',
    title: '学习',
    x: 100,
    y: 70,
    width: 450,
    height: 330,
  };
  const offscreen = '123e4567-e89b-42d3-a456-426614174003';
  const linkId = '123e4567-e89b-42d3-a456-426614174053';
  expect(
    (
      await request.post(`${origin}/api/v1/nodes/link`, {
        headers,
        data: { id: linkId, url: 'https://example.test/', x: 685, y: 375, expectedRevision: 0 },
      })
    ).ok(),
  ).toBeTruthy();
  expect(
    (
      await request.post(`${origin}/api/v1/board/layout`, {
        headers,
        data: {
          expectedRevision: 1,
          zoneOps: [{ op: 'upsert', zone }],
          moves: [
            { nodeId: demoNodeId, x: 160, y: 140, zoneId: zone.id },
            { nodeId: offscreen, x: 12500, y: -8000, zoneId: zone.id },
          ],
        },
      })
    ).ok(),
  ).toBeTruthy();
  await page.goto(origin);
  await connect(page, token);

  async function drag(x: number, y: number, dx: number, dy: number) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 6 });
    const save = page.waitForResponse((response) => response.url().endsWith('/board/layout'));
    await page.mouse.up();
    expect((await save).ok()).toBeTruthy();
    await expect(page.getByText('正在确认保存…')).toHaveCount(0);
  }

  const handle = page.getByRole('button', { name: '移动分区 学习' });
  const handleBox = (await handle.boundingBox())!;
  await drag(handleBox.x + 15, handleBox.y + 10, 95, 65);
  const moved = await (await request.get(`${origin}/api/v1/board`, { headers })).json();
  expect(moved).toMatchObject({ revision: 3, zones: [{ x: 195, y: 135 }] });
  expect(moved.nodes[0]).toMatchObject({ id: demoNodeId, x: 255, y: 205, zoneId: zone.id });
  expect(moved.nodes[1]).toMatchObject({ id: offscreen, x: 12595, y: -7935, zoneId: zone.id });

  const note = page.locator(`[data-node-id="${demoNodeId}"]`);
  const noteBox = (await note.boundingBox())!;
  await drag(noteBox.x + 20, noteBox.y + 92, 390, 10);
  await expect(note).not.toHaveAttribute('data-zone-id', zone.id);
  const link = page.locator(`[data-node-id="${linkId}"]`);
  const linkBox = (await link.boundingBox())!;
  await drag(linkBox.x + 32, linkBox.y + linkBox.height - 13, -440, -130);
  await expect(link).toHaveAttribute('data-zone-id', zone.id);
  const board = await (await request.get(`${origin}/api/v1/board`, { headers })).json();
  expect(board).toMatchObject({ revision: 5 });
  expect(board.nodes[0]).toMatchObject({ zoneId: null });
  expect(board.nodes[2]).toMatchObject({ zoneId: zone.id });
});

test('starts a separate recovery copy from the backup after rejecting a damaged primary', async ({
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const changed = await request.post(`${app.origin}/api/v1/board/layout`, {
    headers: { Authorization: `Bearer ${app.token}` },
    data: { expectedRevision: 0, zoneOps: [], moves: [{ nodeId: demoNodeId, x: 490, y: -200 }] },
  });
  expect(await changed.json()).toEqual({ revision: 1, changed: true });

  await app.stop('SIGKILL');
  await clearTestLock(root);
  const original = join(root, 'board.json');
  const damaged = '{"schemaVersion":';
  await writeFile(original, damaged);
  await expect(startBoard(root)).rejects.toThrow(/not valid UTF-8 JSON/);
  expect(await readFile(original, 'utf8')).toBe(damaged);

  const copy = await temporaryBoard(false);
  try {
    await cp(root, copy.root, { recursive: true });
    await copyFile(join(copy.root, 'board.json.bak'), join(copy.root, 'board.json'));
    const restored = await startBoard(copy.root);
    try {
      const board = await request.get(`${restored.origin}/api/v1/board`, {
        headers: { Authorization: `Bearer ${restored.token}` },
      });
      expect(board.status()).toBe(200);
      const previous = await board.json();
      expect(previous.revision).toBe(0);
      expect(previous.nodes[0]).toMatchObject({ id: demoNodeId, x: 160, y: 140 });
      expect(await readFile(original, 'utf8')).toBe(damaged);
    } finally {
      await restored.stop();
    }
  } finally {
    await copy.dispose();
  }
});
