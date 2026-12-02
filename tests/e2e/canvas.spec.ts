import { copyFile, cp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { demoNodeId, demoNote, temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

test('pans, anchors zoom, saves one scaled drag, and reopens after a process crash', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const notePath = join(root, 'notes', demoNote);
  const markdown = await readFile(notePath, 'utf8');
  const viewport = page.getByRole('region', { name: '画布' });
  const node = page.getByRole('article', { name: 'Markdown 便签' });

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
    if (entry.url().endsWith('/batch-arrange')) writes++;
  });
  await page.mouse.down();
  await page.mouse.move(gripX + 100, gripY + 50, { steps: 8 });
  await expect.poll(async () => (await node.boundingBox())?.x).toBeCloseTo(zoomed.x + 100, 0);
  expect(writes).toBe(0);
  const write = page.waitForResponse((response) => response.url().endsWith('/batch-arrange'));
  await page.mouse.up();
  expect(await (await write).json()).toEqual({ revision: 1, changed: true });
  expect(writes).toBe(1);
  const persisted = JSON.parse(await readFile(join(root, 'board.json'), 'utf8'));
  const zoom = zoomed.width / 320;
  expect(persisted.nodes[0].x).toBeCloseTo(160 + 100 / zoom, 0);
  expect(persisted.nodes[0].y).toBeCloseTo(140 + 50 / zoom, 0);

  await expect(startBoard(root)).rejects.toThrow(/locked/);
  await app.stop('SIGKILL');
  await expect(startBoard(root)).rejects.toThrow(/locked/);
  await clearTestLock(root);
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
  const node = page.getByRole('article', { name: 'Markdown 便签' });
  const box = (await node.boundingBox())!;
  await page.mouse.move(box.x + 25, box.y + 25);
  await page.mouse.down();
  const competing = await request.post(`${origin}/api/v1/batch-arrange`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { expectedRevision: 0, zoneOps: [], moves: [{ nodeId: demoNodeId, x: 470, y: 160 }] },
  });
  expect(competing.status()).toBe(200);
  await page.mouse.move(box.x + 115, box.y + 70, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByText('画布已被其他窗口更新，拖拽位置仍保留。')).toBeVisible();
  expect((await node.boundingBox())?.x).toBeCloseTo(box.x + 90, 0);
  const retry = page.waitForResponse((response) => response.url().endsWith('/batch-arrange'));
  await page.getByRole('button', { name: '按当前位置重试' }).click();
  expect(await (await retry).json()).toEqual({ revision: 2, changed: true });
  await expect(page.getByRole('button', { name: '按当前位置重试' })).toHaveCount(0);
  const saved = await request.get(`${origin}/api/v1/board`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect((await saved.json()).nodes[0]).toMatchObject({ x: 250, y: 185 });
});

test('starts a separate recovery copy from the backup after rejecting a damaged primary', async ({
  request,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const changed = await request.post(`${app.origin}/api/v1/batch-arrange`, {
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
