import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

test('the built desktop serves local assets and requires a valid UI token', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { origin, token } = fixtureBoard.app;
  const health = await request.get(`${origin}/api/v1/health`);
  expect(health.status()).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok' });
  expect((await request.get(`${origin}/api/v1/board`)).status()).toBe(401);

  expect((await page.goto(origin))?.ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'AtlasDesk' })).toBeVisible();
  await expect(page.getByRole('main')).toHaveCSS('display', 'grid');
  await page.getByLabel('UI token').fill('invalid');
  await page.getByRole('button', { name: '连接画布' }).click();
  await expect(page.getByRole('alert')).toHaveText('凭据无效或已失效。');
  await connect(page, token);
  await expect(page.getByRole('status').filter({ hasText: '已连接' })).toBeVisible();
});

test('uses a one-time desktop launch ticket and retains the session on reload', async ({
  page,
  request,
}) => {
  const folder = await temporaryBoard(false);
  try {
    const app = await startBoard(folder.root, { init: true, desktop: true });
    try {
      const [origin, secret] = (
        await readFile(join(folder.root, '.atlasdesk.lock', 'desktop.txt'), 'utf8')
      ).split('\n');
      expect(origin).toBe(app.origin);
      const issue = `${app.origin}/api/v1/ui-session/issue`;
      const redeem = `${app.origin}/api/v1/ui-session/redeem`;
      expect((await request.post(issue)).status()).toBe(401);
      const issued = await request.post(issue, { headers: { Authorization: `Bearer ${secret}` } });
      expect(issued.status()).toBe(200);
      const ticket = await issued.text();
      await page.goto(`${app.origin}/#launch=${ticket}`);
      await expect(page.getByRole('region', { name: '画布' })).toBeVisible();
      expect(new URL(page.url()).hash).toBe('');
      expect(
        (
          await request.post(redeem, { headers: { Origin: app.origin }, data: { ticket } })
        ).status(),
      ).toBe(401);
      expect((await page.context().cookies())[0]).toMatchObject({
        httpOnly: true,
        secure: true,
        sameSite: 'Strict',
      });
      await page.reload();
      await expect(page.getByRole('region', { name: '画布' })).toBeVisible();
      await page.getByRole('button', { name: '断开连接' }).click();
      await expect(page.getByRole('button', { name: '连接画布' })).toBeVisible();
    } finally {
      await app.stop();
    }
  } finally {
    await folder.dispose();
  }
});
