import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator, type Page } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
import { connectMcp } from '../../server/test/mcp-client.js';
import { seedBrowseBoard } from '../fixtures/browse-board.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { clearTestLock, connect, startBoard, test as base } from './board-fixture.js';

const test = base.extend<{
  browsing: {
    root: string;
    fixture: Awaited<ReturnType<typeof seedBrowseBoard>>;
    app: Awaited<ReturnType<typeof startBoard>>;
  };
}>({
  // eslint-disable-next-line no-empty-pattern
  browsing: async ({}, use) => {
    const dir = await temporaryBoard(false);
    try {
      const fixture = await seedBrowseBoard(dir.root);
      const app = await startBoard(dir.root);
      try {
        await use({ root: dir.root, fixture, app });
      } finally {
        await app.stop();
      }
    } finally {
      await dir.dispose();
    }
  },
});

function surface(page: Page) {
  return page.getByRole('region', { name: '画布', exact: true });
}
function card(page: Page, id: string) {
  return page.locator('[data-node-id="' + id + '"]');
}
function edit(page: Page) {
  return page.getByRole('button', { name: '编辑模式', exact: true });
}
function browse(page: Page) {
  return page.getByRole('button', { name: '浏览模式', exact: true });
}
async function position(target: Locator, dx?: number, dy?: number) {
  await expect(target).toBeVisible();
  const box = (await target.boundingBox())!;
  return { x: box.x + (dx ?? box.width / 2), y: box.y + (dy ?? box.height / 2) };
}
async function drag(page: Page, point: { x: number; y: number }, dx: number, dy: number) {
  await page.mouse.move(point.x, point.y);
  await page.mouse.down();
  await page.mouse.move(point.x + dx, point.y + dy, { steps: 7 });
  await page.mouse.up();
}
const world = (page: Page) => page.locator('.canvas-world');
const transform = (page: Page) =>
  world(page).evaluate((element) => {
    const matrix = new DOMMatrix(getComputedStyle(element).transform);
    return { x: matrix.e, y: matrix.f };
  });
async function readOptional(path: string) {
  return readFile(path, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
}

for (const zoom of [35, 100, 150]) {
  test(`browse pans from every surface at ${zoom}% without layout traffic, history or link activation`, async ({
    page,
    browsing: { root, fixture, app },
  }) => {
    await page.setViewportSize({ width: 1400, height: 960 });
    await page
      .context()
      .route('https://example.com/**', (route) => route.fulfill({ body: 'Synthetic page' }));
    await page.goto(app.origin);
    await connect(page, app.token);
    await expect(edit(page)).toHaveAttribute('aria-pressed', 'true');
    await page.locator('[data-zone-handle="' + fixture.second.id + '"]').click();
    await expect(page.locator('[data-zone-resize]').first()).toBeAttached();
    await browse(page).click();
    await expect(page.locator('[data-zone-resize]')).toHaveCount(0);
    // Explicit zone controls remain usable and should not be our drag target.
    await page.keyboard.press('Escape');
    await edit(page).click();
    await card(page, fixture.note.id).click({ modifiers: ['Control'], position: { x: 42, y: 56 } });
    await browse(page).click();
    await expect(card(page, fixture.note.id)).toHaveAttribute('data-selected-card', 'true');
    if (zoom !== 100) {
      const from = await position(surface(page), 8, 8);
      await page.mouse.move(from.x, from.y);
      await page.mouse.wheel(0, zoom === 35 ? 523 : Math.round(-Math.log(zoom / 100) / 0.002));
    }
    await expect(page.getByLabel('当前缩放')).toHaveText(zoom + '%');
    const boardPath = join(root, 'board.json');
    const historyPath = join(root, 'operation-history.json');
    const before = await readFile(boardPath, 'utf8');
    const history = await readOptional(historyPath);
    const mutations: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/api/v1/') && !['GET', 'HEAD'].includes(request.method()))
        mutations.push(request.method() + ' ' + new URL(request.url()).pathname);
    });
    let popups = 0;
    page.on('popup', () => popups++);
    const link = card(page, fixture.link.id).locator('a.web-card-title');
    const origins: [string, () => Promise<{ x: number; y: number }>][] = [
      ['blank', () => position(surface(page), 22, 220)],
      ['note', () => position(card(page, fixture.note.id), 18, 36)],
      [
        'web title',
        async () => {
          const title = link.locator('span').first();
          await title.hover();
          return position(title);
        },
      ],
      ['image', () => position(card(page, fixture.image.id), 14, 14)],
      ['file', () => position(card(page, fixture.file.id), 14, 14)],
      ['zone title', () => position(page.locator('[data-zone-handle="' + fixture.first.id + '"]'))],
      [
        'zone frame',
        () => position(page.locator('[data-zone-region="' + fixture.first.id + '"]'), 8, 83),
      ],
      [
        'group title',
        () => position(page.locator('[data-zone-group-handle="' + fixture.group.id + '"]')),
      ],
    ];
    for (const [i, [label, origin]] of origins.entries()) {
      const initial = await transform(page);
      const dx = i % 2 ? -27 : 27;
      const dy = i % 2 ? -18 : 18;
      const point = await origin();
      const hit = await page.evaluate(
        ({ x, y }) => document.elementFromPoint(x, y)?.outerHTML.slice(0, 140),
        point,
      );
      await drag(page, point, dx, dy);
      await expect
        .poll(
          async () => {
            const actual = await transform(page);
            return Math.hypot(actual.x - initial.x - dx, actual.y - initial.y - dy);
          },
          { message: label + ': ' + hit },
        )
        .toBeLessThan(1);
    }
    const middleStart = await position(surface(page), 25, 250);
    const beforeMiddle = await transform(page);
    await page.mouse.move(middleStart.x, middleStart.y);
    await page.mouse.down({ button: 'middle' });
    await page.mouse.move(middleStart.x + 20, middleStart.y + 16, { steps: 6 });
    await page.mouse.up({ button: 'middle' });
    await expect
      .poll(async () => {
        const after = await transform(page);
        return Math.hypot(after.x - beforeMiddle.x - 20, after.y - beforeMiddle.y - 16);
      })
      .toBeLessThan(1);
    expect(popups).toBe(0);
    expect(mutations).toEqual([]);
    expect(await readFile(boardPath, 'utf8')).toBe(before);
    expect(await readOptional(historyPath)).toBe(history);
    await expect(page.getByRole('dialog', { name: '核对网址' })).toHaveCount(0);
    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 6000 }),
      link.locator('span').first().click({ timeout: 5000 }),
    ]);
    await popup.waitForURL(fixture.link.url);
    await popup.close();
    expect(popups).toBe(1);
  });
}

test('Space and H/V respect controls, IME and cancellation, then restore layout editing', async ({
  page,
  browsing: { root, fixture, app },
}) => {
  await page.goto(app.origin);
  await connect(page, app.token);
  const view = surface(page);
  const note = card(page, fixture.note.id);
  const path = join(root, 'board.json');
  const read = async () => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));
  const before = await read();
  await view.focus();
  await page.keyboard.down('Space');
  await expect(view).toHaveAttribute('data-pan-only', 'true');
  const from = await position(note, 100, 70);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 28, from.y + 10, { steps: 5 });
  await expect(view).toHaveAttribute('data-panning', 'true');
  await expect(view).toHaveCSS('cursor', 'grabbing');
  await page.keyboard.up('Space');
  await page.mouse.move(from.x + 60, from.y + 18, { steps: 5 });
  await page.mouse.up();
  await expect(view).toHaveAttribute('data-pan-only', 'false');
  await expect.poll(() => transform(page)).toEqual({ x: 60, y: 18 });
  expect(await read()).toEqual(before);
  await page.keyboard.down('Space');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(view).toHaveAttribute('data-pan-only', 'false');
  await page.keyboard.up('Space');

  await view.focus();
  await page.keyboard.down('Space');
  const captureStarted = view.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        element.addEventListener(
          'gotpointercapture',
          (event) => resolve((event as PointerEvent).pointerId),
          { once: true },
        );
      }),
  );
  const captureStart = await position(note, 100, 70);
  await page.mouse.move(captureStart.x, captureStart.y);
  await page.mouse.down();
  await page.mouse.move(captureStart.x + 20, captureStart.y + 10, { steps: 5 });
  const pointerId = await captureStarted;
  await view.evaluate((element, id) => element.releasePointerCapture(id), pointerId);
  await page.mouse.move(captureStart.x + 30, captureStart.y + 15);
  await expect(view).toHaveAttribute('data-pan-only', 'false');
  await expect(view).toHaveAttribute('data-panning', 'false');
  await page.mouse.up();
  await page.keyboard.up('Space');
  expect(await read()).toEqual(before);
  await view.dispatchEvent('keydown', { key: 'h', code: 'KeyH', isComposing: true, bubbles: true });
  await expect(edit(page)).toHaveAttribute('aria-pressed', 'true');

  const grip = await position(note, 95, 55);
  await page.mouse.move(grip.x, grip.y);
  await page.mouse.down();
  await page.mouse.move(grip.x + 40, grip.y + 18, { steps: 6 });
  await page.keyboard.press('h');
  await page.mouse.up();
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
  expect(await read()).toEqual(before);

  await page.keyboard.press('Space');
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
  await note.locator('.note-card-preview').dblclick({ position: { x: 36, y: 18 } });
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: '源码', exact: true }).click();
  const input = editor.getByRole('textbox', { name: 'Markdown 原文' });
  await input.fill('');
  await input.pressSequentially('h v');
  await input.press('End');
  await input.press('Space');
  await expect(input).toHaveValue('h v ');
  await editor.getByRole('button', { name: '保存便签' }).click();
  await expect(editor).toHaveCount(0);
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');

  await edit(page).focus();
  await page.keyboard.press('Space');
  await expect(edit(page)).toHaveAttribute('aria-pressed', 'true');
  const editStart = await read();
  await drag(page, await position(note, 95, 55), 22, 13);
  await expect.poll(async () => (await read()).revision).toBe(editStart.revision + 1);
  await expect(view).toHaveAttribute('data-pan-only', 'false');
});

test('persists across reload, board switches and service restart; Agent edits still sync', async ({
  page,
  browsing: { root, fixture, app },
}) => {
  await page.goto(app.origin);
  await connect(page, app.token);
  await browse(page).click();
  const viewport = surface(page);
  await viewport.focus();
  await page.keyboard.press('Space');
  await page.reload();
  if (await page.getByLabel('UI token').isVisible()) await connect(page, app.token);
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
  const agent = await connectMcp(root);
  try {
    const snapshot = await agent.snapshot();
    const source = snapshot.board.nodes.find((node) => node.id === fixture.link.id)!;
    const changed = await agent.arrange({
      expectedRevision: snapshot.board.revision,
      zoneOps: [],
      moves: [{ nodeId: source.id, x: source.x + 37, y: source.y + 14 }],
    });
    expect(changed).toMatchObject({ revision: snapshot.board.revision + 1 });
    await expect(card(page, source.id)).toHaveCSS(
      'transform',
      `matrix(1, 0, 0, 1, ${source.x + 37}, ${source.y + 14})`,
    );
  } finally {
    await agent.close();
  }
  const selector = page.getByRole('combobox', { name: '画布', exact: true });
  const original = await selector.inputValue();
  await page.getByRole('button', { name: '新建画布' }).click();
  await page.getByRole('textbox', { name: '画布名称' }).fill('浏览模式副板');
  await page.getByRole('button', { name: '创建画布', exact: true }).click();
  await expect(selector.locator('option:checked')).toHaveText('浏览模式副板');
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
  await selector.selectOption(original);
  await expect(card(page, fixture.note.id)).toBeVisible();
  await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');

  const port = Number(new URL(app.origin).port);
  await app.stop();
  if (process.platform === 'win32')
    await clearTestLock(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  const reopened = await startBoard(root, { port });
  try {
    await page.goto(reopened.origin);
    if (await page.getByLabel('UI token').isVisible()) await connect(page, reopened.token);
    await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
  } finally {
    await reopened.stop();
  }
});

for (const width of [600, 1100]) {
  test(`mode buttons and workspace menu do not overlap at ${width}px`, async ({
    page,
    browsing: { app },
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(app.origin);
    await connect(page, app.token);
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    const targets = [
      edit(page),
      browse(page),
      page.getByRole('button', { name: '框选', exact: true }),
      page.getByRole('button', { name: '整理', exact: true }),
      page.getByRole('button', { name: '新建便签', exact: true }),
    ];
    for (const button of targets) {
      await expect(button).toBeInViewport();
      expect(
        await button.evaluate((element) => {
          const box = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
          );
        }),
      ).toBe(true);
    }
    await browse(page).click();
    await page.getByRole('button', { name: '整理', exact: true }).click();
    const share = page.getByRole('button', { name: '共享管理', exact: true });
    await expect(share).toBeVisible();
    await expect(page.getByRole('button', { name: '新建分区', exact: true })).toBeDisabled();
    await page.keyboard.press('v');
    await expect(browse(page)).toHaveAttribute('aria-pressed', 'true');
    await share.click();
    const management = page.getByRole('dialog', { name: '共享管理' });
    await expect(management).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(management).not.toBeVisible();
    await expect(toolbar).toBeVisible();
    if (width === 1100) {
      await page.getByRole('button', { name: '搜索画布', exact: true }).click();
      const field = page.getByRole('searchbox', { name: '搜索关键词' });
      await field.fill('浏览体验');
      await expect(page.getByRole('list', { name: '搜索结果' })).toContainText('浏览体验');
      await page
        .getByRole('dialog', { name: '搜索当前画布' })
        .getByRole('button', { name: '关闭' })
        .click();
      const openFile = page.waitForRequest(
        (request) => request.method() === 'POST' && request.url().endsWith('/open-file'),
        { timeout: 6000 },
      );
      // Assert entry into the existing open route without launching a system editor during this browser test.
      await page.route('**/open-file', (route) => route.fulfill({ status: 204 }));
      await page
        .locator('.canvas-node-file')
        .getByRole('button', { name: '打开', exact: true })
        .click();
      await openFile;
    }
  });
}
