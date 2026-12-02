import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { demoNodeId } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test } from './board-fixture.js';

const zone = {
  id: '123e4567-e89b-42d3-a456-426614174094',
  title: '本周任务',
  x: 385,
  y: 137,
  width: 365,
  height: 300,
};
const secondZone = {
  ...zone,
  id: '123e4567-e89b-42d3-a456-426614174095',
  title: '稍后处理',
  x: 745,
};
const secondId = '123e4567-e89b-42d3-a456-426614174003';

test('an independent Agent client groups and moves nodes, the browser animates, and the layout survives restart', async ({
  page,
  playwright,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  const client = await playwright.request.newContext({
    baseURL: app.origin,
    extraHTTPHeaders: { Authorization: `Bearer ${app.agentToken}` },
  });
  try {
    expect(app.agentToken).not.toBe(app.token);
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).hostname === '127.0.0.1') await route.continue();
      else await route.abort();
    });
    await page.goto(app.origin);
    await connect(page, app.token);
    const node = page.locator(`[data-node-id="${demoNodeId}"]`);
    const arrivingNode = page.locator(`[data-node-id="${secondId}"]`);
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 160, 140)');
    await expect(arrivingNode).toHaveCount(0);
    const response = await client.get('/api/v1/snapshot');
    expect(response.status()).toBe(200);
    const initial = await response.json();
    expect(initial.markdownSummaries).toHaveLength(2);
    expect((await client.get('/api/v1/board')).status()).toBe(403);

    const playing = page.waitForFunction(
      (id) =>
        [...document.querySelectorAll('[data-node-id]')]
          .find((node) => node.getAttribute('data-node-id') === id)
          ?.getAnimations()
          .some((animation) => animation.playState === 'running'),
      demoNodeId,
    );
    const committed = await client.post('/api/v1/batch-arrange', {
      data: {
        expectedRevision: initial.board.revision,
        zoneOps: [
          { op: 'upsert', zone },
          { op: 'upsert', zone: secondZone },
        ],
        moves: [
          { nodeId: demoNodeId, x: 405, y: 165, zoneId: zone.id },
          { nodeId: secondId, x: 765, y: 175, zoneId: secondZone.id },
        ],
      },
    });
    expect(await committed.json()).toEqual({ revision: 1, changed: true });
    await playing;
    await expect(node).toHaveCSS('transition-duration', '0.22s');
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
    await expect(node).toHaveAttribute('data-zone-id', zone.id);
    await expect(arrivingNode).toHaveAttribute('data-zone-id', secondZone.id);
    await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
    await expect(page.getByRole('group', { name: secondZone.title })).toBeVisible();
    const saved = await (await client.get('/api/v1/snapshot')).json();
    expect(saved.board).toEqual(JSON.parse(await readFile(join(root, 'board.json'), 'utf8')));

    await page.reload();
    await connect(page, app.token);
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
    await app.stop('SIGKILL');
    await clearTestLock(root);
    const restarted = await startBoard(root);
    try {
      expect(restarted.agentToken).not.toBe(app.agentToken);
      const expired = await client.get(`${restarted.origin}/api/v1/snapshot`);
      expect(expired.status()).toBe(401);
      const after = await client.get(`${restarted.origin}/api/v1/snapshot`, {
        headers: { Authorization: `Bearer ${restarted.agentToken}` },
      });
      expect(await after.json()).toEqual(saved);
      await page.goto(restarted.origin);
      await connect(page, restarted.token);
      await expect(page.getByRole('group', { name: zone.title })).toBeVisible();
      await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 405, 165)');
      await expect(node).toHaveAttribute('data-zone-id', zone.id);
    } finally {
      await restarted.stop();
    }
  } finally {
    await client.dispose();
  }
});

test('honors reduced motion for a remotely arranged node', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(app.origin);
  await connect(page, app.token);
  const node = page.locator(`[data-node-id="${demoNodeId}"]`);
  await expect(node).toHaveCSS('transition-duration', '0s');
  const arranged = await request.post(`${app.origin}/api/v1/batch-arrange`, {
    headers: { Authorization: `Bearer ${app.agentToken}` },
    data: {
      expectedRevision: 0,
      zoneOps: [{ op: 'upsert', zone }],
      moves: [{ nodeId: demoNodeId, x: 400, y: 155, zoneId: zone.id }],
    },
  });
  expect(arranged.status()).toBe(200);
  await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 400, 155)');
  expect(await node.evaluate((element) => element.getAnimations().length)).toBe(0);
});
