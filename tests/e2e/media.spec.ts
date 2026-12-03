import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { buildApp } from '../../server/src/app.js';
import { BoardStore } from '../../server/src/storage/board-store.js';
import { previewResponse } from '../../server/test/preview-response.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, findPort, startBoard, test } from './board-fixture.js';

async function pasteUrl(page: Page, url: string) {
  await page.getByRole('region', { name: '画布' }).evaluate((element, clip) => {
    element.focus();
    const data = new DataTransfer();
    data.setData('text/plain', clip);
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, url);
}

test('imports a dragged PNG, persists it and displays the local bytes after Windows-compatible restart', async ({
  page,
  fixtureBoard,
}) => {
  const { app, root } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const canvas = page.getByRole('region', { name: '画布' });
  const upload = page.waitForResponse(
    (response) => response.request().method() === 'POST' && response.url().endsWith('/nodes/image'),
  );
  await canvas.evaluate((element, png) => {
    const image = Uint8Array.from(atob(png), (character) => character.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([image], 'dragged-fixture.png', { type: 'image/png' }));
    const bounds = element.getBoundingClientRect();
    const event = {
      dataTransfer: transfer,
      bubbles: true,
      cancelable: true,
      clientX: bounds.left + 720,
      clientY: bounds.top + 300,
    };
    element.dispatchEvent(new DragEvent('dragover', event));
    element.dispatchEvent(new DragEvent('drop', event));
  }, fixturePng.toString('base64'));
  const result = await upload;
  expect(result.status(), await result.text()).toBe(201);
  const created = await result.json();
  expect(created).toMatchObject({ revision: 1, node: { kind: 'image', x: 540, y: 180 } });
  const image = page.getByRole('img', { name: '画布图片' });
  await expect
    .poll(async () => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
    .toBe(16);
  await expect(image).toHaveAttribute('src', /^blob:/);
  const stored = await readFile(join(root, 'assets', `${created.node.asset.id}.png`));
  expect(stored.subarray(0, 8)).toEqual(fixturePng.subarray(0, 8));

  await app.stop('SIGKILL');
  await clearTestLock(root);
  const restarted = await startBoard(root);
  try {
    await page.goto(restarted.origin);
    await connect(page, restarted.token);
    await expect
      .poll(async () => image.evaluate((element) => (element as HTMLImageElement).naturalHeight))
      .toBe(12);
    const response = await page.request.get(
      `${restarted.origin}/api/v1/assets/${created.node.asset.id}`,
      {
        headers: { Authorization: `Bearer ${restarted.token}` },
      },
    );
    expect(await response.body()).toEqual(stored);
  } finally {
    await restarted.stop();
  }
});

test('prioritizes a clipboard image over URL text and leaves Markdown editor paste alone', async ({
  page,
  request,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const canvas = page.getByRole('region', { name: '画布' });
  await canvas.evaluate((element, png) => {
    element.focus();
    const transfer = new DataTransfer();
    transfer.setData('text/plain', 'https://example.com/');
    transfer.items.add(
      new File([Uint8Array.from(atob(png), (character) => character.charCodeAt(0))], 'pasted.png', {
        type: 'image/png',
      }),
    );
    element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
    );
  }, fixturePng.toString('base64'));
  await expect(page.getByRole('img', { name: '画布图片' })).toBeVisible();
  await page.getByRole('button', { name: '新建便签' }).click();
  const editor = page.getByRole('dialog');
  const normalPaste = await editor.getByLabel('Markdown 原文').evaluate((element) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://example.com/inside-note');
    return element.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
    );
  });
  expect(normalPaste).toBe(true);
  await editor.getByLabel('Markdown 原文').fill('https://example.com/inside-note');
  await expect(editor.getByLabel('Markdown 原文')).toHaveValue('https://example.com/inside-note');
  const board = await request.get(`${app.origin}/api/v1/board`, {
    headers: { Authorization: `Bearer ${app.token}` },
  });
  const state = await board.json();
  expect(state.revision).toBe(1);
  expect(state.nodes.filter((node: { kind: string }) => node.kind === 'link')).toEqual([]);
});

test('keeps a clickable local badge with browser egress denied and remote metadata disabled', async ({
  page,
  fixtureBoard,
}) => {
  const { app } = fixtureBoard;
  let externalRequests = 0;
  await page.route('**/*', async (route) => {
    if (new URL(route.request().url()).origin === app.origin) await route.continue();
    else {
      externalRequests++;
      await route.abort();
    }
  });
  await page.goto(app.origin);
  await connect(page, app.token);
  await pasteUrl(page, 'https://example.com/atlasdesk#offline');
  const card = page.getByRole('article', { name: '网站卡片' });
  await expect(card.getByRole('link', { name: 'example.com' })).toHaveAttribute(
    'href',
    'https://example.com/atlasdesk#offline',
  );
  await expect(card.getByRole('link', { name: 'example.com' })).toHaveAttribute('target', '_blank');
  await expect(card.locator('img')).toHaveCount(0);
  expect(externalRequests).toBe(0);
  await page.reload();
  await connect(page, app.token);
  await expect(card.getByRole('link', { name: 'example.com' })).toBeVisible();
});

test('automatically fetches pasted link metadata and preserves it through an outage', async ({
  page,
}) => {
  const folder = await temporaryBoard();
  const host = `127.0.0.1:${await findPort()}`;
  const origin = `http://${host}`;
  const token = 'playwright-media-e2e-token';
  let offline = false;
  let outbound = 0;
  const app = buildApp({
    allowedHosts: [host],
    uiToken: token,
    staticRoot: fileURLToPath(new URL('../../frontend/dist/', import.meta.url)),
    store: await BoardStore.open(folder.root),
    autoPreview: true,
    preview: {
      resolve: async () => {
        if (offline) throw new Error('External DNS is unavailable');
        return ['93.184.216.34'];
      },
      transport: async ({ url }) => {
        outbound++;
        if (url.pathname === '/icon.png')
          return previewResponse(200, { 'content-type': 'image/png' }, fixturePng);
        return previewResponse(
          200,
          { 'content-type': 'text/html' },
          Buffer.from(
            '<title>示例网页标题</title><meta property="og:description" content="示例网页的公开简介。"><link rel="icon" href="/icon.png">',
          ),
        );
      },
    },
  });
  try {
    await app.listen({ host: '127.0.0.1', port: Number(host.split(':')[1]) });
    await page.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin === origin) await route.continue();
      else await route.abort();
    });
    await page.goto(origin);
    await connect(page, token);
    await pasteUrl(page, 'https://example.com/ready');
    const cached = page.getByRole('article', { name: '示例网页标题' });
    await expect(cached.getByText('示例网页的公开简介。')).toBeVisible();
    await expect(cached.getByRole('link', { name: '示例网页标题' })).toHaveAttribute(
      'href',
      'https://example.com/ready',
    );
    await expect
      .poll(() =>
        cached.locator('img').evaluate((element) => (element as HTMLImageElement).naturalWidth),
      )
      .toBe(16);
    await expect(cached.locator('img')).toHaveAttribute('src', /^blob:/);

    offline = true;
    const retry = page.waitForResponse((response) => response.url().endsWith('/refresh-preview'));
    await cached.getByRole('button', { name: '刷新网页预览' }).click();
    expect(await (await retry).json()).toMatchObject({
      revision: 2,
      outcome: 'unavailable',
      changed: false,
    });
    await expect(page.getByText('无法获取网页预览，链接仍可使用。')).toBeVisible();
    await expect(cached.locator('img')).toBeVisible();
    await expect(cached.getByText('示例网页的公开简介。')).toBeVisible();

    await pasteUrl(page, 'https://example.org/still-available');
    await expect(page.getByRole('link', { name: 'example.org' })).toHaveAttribute(
      'href',
      'https://example.org/still-available',
    );
    expect(outbound).toBe(2);
    await page.getByRole('region', { name: '画布' }).hover({ position: { x: 500, y: 250 } });
    await page.mouse.wheel(0, 900);
    await expect(cached).toHaveAttribute('data-simple', 'true');
    await expect(cached.locator('.canvas-link-mark img')).toBeVisible();
    const fallback = page.getByRole('article', { name: '网站卡片' });
    await expect(fallback.locator('.canvas-link-mark')).toHaveText('E');

    await app.close();
    const reopened = await startBoard(folder.root, { offline: true });
    try {
      await page.unroute('**/*');
      await page.route('**/*', async (route) => {
        if (new URL(route.request().url()).origin === reopened.origin) await route.continue();
        else await route.abort();
      });
      await page.goto(reopened.origin);
      await connect(page, reopened.token);
      await expect(cached.getByText('示例网页的公开简介。')).toBeVisible();
      await expect(cached.locator('img')).toHaveAttribute('src', /^blob:/);
    } finally {
      await reopened.stop();
    }
  } finally {
    await app.close();
    await folder.dispose();
  }
});
