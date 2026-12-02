import { expect } from '@playwright/test';
import { connect, test } from './board-fixture.js';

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
