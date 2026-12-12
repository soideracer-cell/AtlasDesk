import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from '@playwright/test';
import { MATERIAL_HEALTH_PATH, type BoardState } from '../../shared/src/index.js';
import { buildApp } from '../../server/src/app.js';
import { BoardStore } from '../../server/src/storage/board-store.js';
import { allowFileImports } from '../../server/src/storage/import-directory.js';
import { previewResponse } from '../../server/test/preview-response.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, findPort, test } from './board-fixture.js';

test('keeps Inbox and unclassified cards separate, rechecks missing originals, and probes only on explicit consent', async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const folder = await temporaryBoard(false),
    inbox = await temporaryBoard(false);
  let app: ReturnType<typeof buildApp> | undefined, store: BoardStore | undefined;
  try {
    const path = join(inbox.root, '待处理', '原件.txt');
    await mkdir(join(inbox.root, '待处理'));
    await writeFile(path, '原件');
    await mkdir(join(folder.root, 'assets'));
    await mkdir(join(folder.root, 'notes'));
    const id = randomUUID(),
      zone = randomUUID();
    const board: BoardState = {
      boardId: randomUUID(),
      schemaVersion: 1,
      revision: 0,
      zones: [{ id: zone, title: '空白区', x: 5000, y: 0, width: 800, height: 600 }],
      nodes: ['lost', 'lost', 'login', 'slow'].map((term, i) => ({
        id: i ? randomUUID() : id,
        kind: 'link',
        title: i ? '测试' + i : null,
        zoneId: null,
        url: 'https://example.com/' + term,
        x: i < 2 ? 2000 : i * 400,
        y: 100,
        width: 320,
        height: 160,
        favicon: null,
      })),
    };
    const manifest = join(folder.root, 'board.json');
    await writeFile(manifest, JSON.stringify(board));
    store = await BoardStore.open(folder.root);
    const note = randomUUID();
    await store.createManagedMarkdown({
      id: note,
      expectedRevision: 0,
      name: '丢失.md',
      markdown: '测试',
      x: 0,
      y: 0,
    });
    const original = await store.managedPath(note);
    await rename(original, original + '.away');
    const before = await readFile(manifest);
    const token = 'material-health-test',
      port = await findPort(),
      host = '127.0.0.1:' + port,
      origin = 'http://' + host;
    const calls: number[] = [];
    const reveals: string[] = [];
    let resolveCount = 0;
    app = buildApp({
      allowedHosts: [host],
      uiToken: token,
      store,
      revealFile: async (path) => {
        reveals.push(path);
      },
      importDirectory: await allowFileImports(inbox.root, folder.root),
      staticRoot: fileURLToPath(new URL('../../frontend/dist/', import.meta.url)),
      preview: {
        deadlineMs: 1800,
        resolve: async () => {
          resolveCount++;
          return ['93.184.216.34'];
        },
        transport: async ({ url }, _accept, signal) => {
          calls.push(performance.now());
          if (url.pathname === '/slow')
            return new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
            );
          return previewResponse(url.pathname === '/login' ? 401 : 404, {});
        },
      },
    });
    await app.listen({ host: '127.0.0.1', port });
    const endpoint = origin + MATERIAL_HEALTH_PATH;
    expect((await request.get(endpoint)).status()).toBe(401);
    expect(
      (await request.post(endpoint, { data: { nodeId: id, expectedRevision: 1 } })).status(),
    ).toBe(401);
    const headers = { authorization: 'Bearer ' + token };
    expect(
      (
        await request.post(endpoint, { headers, data: { nodeId: id, expectedRevision: 0 } })
      ).status(),
    ).toBe(409);
    expect(
      (
        await request.post(endpoint, {
          headers,
          data: { nodeId: id, expectedRevision: 1, url: 'https://example.org/' },
        })
      ).status(),
    ).toBe(422);
    await page.addInitScript(
      ({ boardId, id }) =>
        localStorage.setItem(
          'atlasdesk.linkTimes.' + boardId,
          JSON.stringify([[id, { opened: Date.now() - 100 * 86400000 }]]),
        ),
      { boardId: board.boardId, id },
    );
    await page.goto(origin);
    await connect(page, token);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await button('展开侧栏').click();
    await button('收件箱与资料健康').click();
    const panel = page.getByRole('dialog', { name: '收件箱与资料健康' });
    const category = panel.getByLabel('报告分类');
    const rows = panel.getByRole('listitem');
    for (const [kind, count] of Object.entries({
      inbox: 1,
      loose: 5,
      untitled: 1,
      unused: 1,
      empty: 1,
      duplicate: 2,
      overlap: 2,
      missing: 1,
    })) {
      await category.selectOption(kind);
      await expect(rows).toHaveCount(count);
      if (kind === 'inbox') {
        await expect(rows).toContainText('待处理/原件.txt');
        expect(reveals).toEqual([]);
        expect(
          (
            await request.post(endpoint + '/reveal', { headers, data: { path: '../board.json' } })
          ).status(),
        ).toBe(422);
        await button('在文件夹中定位').click();
        await expect.poll(() => reveals).toEqual([path]);
      }
    }
    await button('忽略').click();
    await expect(rows).toHaveCount(0);
    await button('已忽略（1）').click();
    await button('恢复显示').click();
    await button('返回待处理（0）').click();
    await expect(rows).toContainText('丢失.md');
    await rename(original + '.away', original);
    await button('离线复查').click();
    await expect(category).toBeVisible();
    await expect(rows).toHaveCount(0);
    expect(resolveCount).toBe(0);
    expect(await readFile(path, 'utf8')).toBe('原件');
    expect(await readFile(manifest)).toEqual(before);
    await category.selectOption('empty');
    await button('定位').click();
    await expect(page.locator('[data-zone-region="' + zone + '"]')).toHaveAttribute(
      'data-search-highlight',
      'true',
    );
    await button('收件箱与资料健康').click();
    await category.selectOption('unused');
    await button('定位').click();
    await expect(page.locator('[data-node-id="' + id + '"]')).toHaveAttribute(
      'data-search-highlight',
      'true',
    );
    await button('收件箱与资料健康').click();
    const run = button('检查全部网址（4）');
    await expect(run).toBeDisabled();
    await panel.getByLabel('允许联网检查').check();
    await run.click();
    await expect(panel).toContainText('本次已检查 4 条网址', { timeout: 15000 });
    for (const [kind, count] of Object.entries({ broken: 2, login: 1, timeout: 1 })) {
      await category.selectOption(kind);
      await expect(rows).toHaveCount(count);
    }
    expect(calls).toHaveLength(4);
    for (let i = 1; i < 4; i++) expect(calls[i]! - calls[i - 1]!).toBeGreaterThanOrEqual(990);
    await category.selectOption('login');
    await button('重试').click();
    await expect(panel).toContainText('本次已检查 1 条网址');
    await run.click();
    await button('取消检查').click();
    await expect(panel).toContainText('已取消');
    expect(calls).toHaveLength(5);
    expect(await readFile(manifest)).toEqual(before);
    expect(await readFile(original, 'utf8')).toBe('测试');
  } finally {
    await app?.close();
    if (!app) await store?.close();
    await folder.dispose();
    await inbox.dispose();
  }
});
