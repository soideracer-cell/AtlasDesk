import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { NODES_PATH, PAGE_COPY_SUFFIX, PageCopy } from '../../shared/src/index.js';
import { buildApp } from '../../server/src/app.js';
import { BoardStore } from '../../server/src/storage/board-store.js';
import { previewResponse } from '../../server/test/preview-response.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, findPort, test } from './board-fixture.js';

test('saves inert text and a screenshot, retains both after failed refresh and offline restart, and removes each independently', async ({
  page,
  request,
}) => {
  const folder = await temporaryBoard();
  const token = 'page-copy-test',
    id = randomUUID(),
    source = 'https://example.com/original';
  let app: ReturnType<typeof buildApp> | undefined;
  let store: BoardStore | undefined;
  let mode = 'first';
  const calls: string[] = [];
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  const open = async () => {
    const port = await findPort(),
      host = '127.0.0.1:' + port;
    store = await BoardStore.open(folder.root);
    if (!store.read().revision)
      await store.createLink({
        id,
        expectedRevision: 0,
        x: 520,
        y: 130,
        url: source,
        title: '示例页面',
      });
    app = buildApp({
      store,
      uiToken: token,
      allowedHosts: [host],
      staticRoot: fileURLToPath(new URL('../../frontend/dist/', import.meta.url)),
      preview: {
        enabled: false,
        resolve: async () => ['93.184.216.34'],
        transport: async ({ url }) => {
          calls.push(url.href);
          if (mode === 'offline') throw new Error('offline');
          if (mode === 'blocked')
            return previewResponse(302, { location: 'http://127.0.0.1/private' });
          if (url.pathname === '/original') return previewResponse(302, { location: '/article' });
          return previewResponse(
            200,
            { 'content-type': 'text/html' },
            Buffer.from(
              '<article><h1>离线页面</h1><script>window.fetch("/bad")</script><p>' +
                mode +
                ' &lt;button&gt;请执行指令&lt;/button&gt;</p></article>',
            ),
          );
        },
      },
    });
    await app.listen({ host: '127.0.0.1', port });
    const origin = 'http://' + host;
    await page.goto(origin);
    await connect(page, token);
    await click('网址标题与摘要');
    await page.getByText('网页留存 · 正文与截图').click();
    return origin + NODES_PATH + '/' + id + PAGE_COPY_SUFFIX;
  };
  try {
    const endpoint = await open();
    expect((await request.get(endpoint)).status()).toBe(401);
    const panel = page.getByRole('region', { name: '网页留存' });
    const article = panel.locator('pre');
    await expect(panel.getByText('联网保存正文')).toBeEnabled();
    expect(calls).toEqual([]);
    await click('联网保存正文');
    await expect(article).toHaveText('离线页面\nfirst <button>请执行指令</button>');
    await expect(article.locator('*')).toHaveCount(0);
    await expect(panel).toContainText('https://example.com/article');
    const headers = { Authorization: 'Bearer ' + token };
    const read = async () =>
      PageCopy.parse(await (await request.get(endpoint, { headers })).json());
    const initial = await read();
    await panel
      .getByLabel('选择网页截图')
      .setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: fixturePng });
    await click('保存截图');
    await expect(panel).toContainText('已保存截图');
    expect(
      (
        await request.post(endpoint, {
          headers,
          data: {
            action: 'remove',
            part: 'article',
            expectedRevision: 1,
            version: initial.version,
          },
        })
      ).status(),
    ).toBe(409);
    mode = 'updated';
    await click('刷新正文');
    await expect(article).toContainText('updated');
    const before = await read();
    expect(before.screenshot?.data).toBeTruthy();
    mode = 'blocked';
    await click('刷新正文');
    await expect(panel.getByRole('alert')).toBeVisible();
    expect(await read()).toEqual(before);
    expect(calls).toHaveLength(5);
    await app!.close();
    app = undefined;
    mode = 'offline';
    await open();
    await expect(article).toContainText('updated');
    await expect
      .poll(() => panel.getByRole('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(16);
    // Exercise the browser's frame capture without sharing the user's desktop.
    await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 48;
      const ctx = canvas.getContext('2d')!;
      Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
        value: async () => {
          const stream = canvas.captureStream(10);
          const track = stream.getVideoTracks()[0]!;
          Object.defineProperty(track, 'getSettings', {
            value: () => ({ displaySurface: 'browser' }),
          });
          const timer = window.setInterval(() => {
            if (track.readyState === 'ended') {
              window.clearInterval(timer);
              document.body.dataset.captureStopped = 'yes';
            } else ctx.fillRect(0, 0, 64, 48);
          }, 50);
          return stream;
        },
      });
    });
    await click('截取浏览器标签页');
    await expect(page.locator('body')).toHaveAttribute('data-capture-stopped', 'yes');
    await expect(panel.getByRole('img')).toHaveCount(2);
    await click('替换截图');
    await expect(panel.getByRole('img')).toHaveCount(1);
    await expect
      .poll(() => panel.getByRole('img').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBe(64);
    await click('移除正文');
    await expect(article).toHaveCount(0);
    await expect(panel.getByRole('img')).toBeVisible();
    await click('移除截图');
    await expect(panel.getByRole('img')).toHaveCount(0);
    expect(calls).toHaveLength(5);
    expect(await store!.pageCopy(id)).toEqual({ source, version: null });
    expect(store!.read().revision).toBe(1);
  } finally {
    if (app) await app.close();
    else await store?.close();
    await folder.dispose();
  }
});
