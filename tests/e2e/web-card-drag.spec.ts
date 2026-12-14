import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Locator } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
import { connect, startBoard, test } from './board-fixture.js';

for (const zoom of [35, 100]) {
  test(`moves an existing web card from its link at ${zoom}% without importing or opening it`, async ({
    page,
    fixtureBoard: { root, app },
  }) => {
    const url = 'https://example.test/drag-fixture';
    const surface = page.getByRole('region', { name: '画布', exact: true });
    const review = page.getByRole('dialog', { name: '核对网址' });
    const read = async () =>
      BoardState.parse(JSON.parse(await readFile(join(root, 'board.json'), 'utf8')));
    await page
      .context()
      .route('https://example.test/**', (route) =>
        route.fulfill({ contentType: 'text/plain', body: 'isolated link' }),
      );
    await page.goto(app.origin);
    await connect(page, app.token);
    // This is an external URL drop fixture, not a native Windows file drop.
    async function dropUrl(href: string) {
      await surface.evaluate((canvas, href) => {
        const rect = canvas.getBoundingClientRect();
        const transfer = new DataTransfer();
        transfer.setData('text/uri-list', href);
        canvas.dispatchEvent(
          new DragEvent('drop', {
            bubbles: true,
            cancelable: true,
            dataTransfer: transfer,
            clientX: rect.x + 510,
            clientY: rect.y + 190,
          }),
        );
      }, href);
    }

    await dropUrl(url);
    const card = page
      .locator('.canvas-node-link')
      .filter({ has: page.locator('a[href="' + url + '"]') });
    await expect(card).toHaveCount(1);
    const link = card.locator('a.web-card-title');
    await expect(link).toBeVisible();
    if (zoom === 35) {
      await link.hover();
      // exp(-pixelDelta*0.002), anchored at the card so its title stays visible.
      await page.mouse.wheel(0, 523);
    }
    await expect(page.getByLabel('当前缩放')).toHaveText(zoom + '%');
    const before = await read();
    const firstId = (await card.getAttribute('data-node-id'))!;
    const position = async (id = firstId) => {
      const { x, y } = (await read()).nodes.find((node) => node.id === id)!;
      return { x, y };
    };
    const initial = await position();
    const popups: string[] = [];
    page.on('popup', (popup) => popups.push(popup.url()));
    async function drag(from: Locator, dx: number, dy: number) {
      const box = (await from.boundingBox())!;
      const x = box.x + box.width / 2,
        y = box.y + box.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 10 });
      await page.mouse.up();
    }

    await drag(link.locator('span').first(), 110, 60);
    await expect(review).toHaveCount(0, { timeout: 1500 });
    await expect.poll(() => position()).not.toEqual(initial);
    expect((await read()).nodes).toHaveLength(before.nodes.length);
    expect(popups).toEqual([]);

    const popupPromise = page.waitForEvent('popup');
    await link.click();
    const popup = await popupPromise;
    await popup.waitForURL(url);
    await popup.close();
    expect(popups).toHaveLength(1);

    const moved = await position();
    await drag(card.locator('.web-card-icon'), -46, 33);
    await expect.poll(() => position()).not.toEqual(moved);
    const again = await position();
    expect(popups).toHaveLength(1);
    expect((await read()).nodes).toHaveLength(before.nodes.length);
    await page.keyboard.press('Control+z');
    await expect.poll(() => position()).toEqual(moved);
    await expect(page.getByText('已撤销。', { exact: true })).toBeVisible();
    await page.keyboard.press('Control+y');
    await expect.poll(() => position()).toEqual(again);
    await expect(page.getByText('已重做。', { exact: true })).toBeVisible();

    const note = page.locator('[data-node-id="123e4567-e89b-42d3-a456-426614174001"]');
    const noteId = (await note.getAttribute('data-node-id'))!;
    const noteStart = await position(noteId);
    await note.click({ modifiers: ['Control'], position: { x: 14, y: 50 } });
    await card.locator('.web-card-icon').click({ modifiers: ['Control'] });
    await expect(note).toHaveAttribute('data-selected-card', 'true');
    await expect(card).toHaveAttribute('data-selected-card', 'true');
    await drag(link.locator('span').last(), 60, 52);
    await expect.poll(() => position(noteId)).not.toEqual(noteStart);
    const groupPosition = await position();
    const noteEnd = await position(noteId);
    expect(groupPosition.x - again.x).toBeCloseTo(noteEnd.x - noteStart.x);
    expect(groupPosition.y - again.y).toBeCloseTo(noteEnd.y - noteStart.y);
    expect(popups).toHaveLength(1);
    await expect(review).toHaveCount(0);

    await dropUrl(url + '-external');
    await expect(page.locator('.canvas-node-link')).toHaveCount(2);

    await app.stop();
    const restarted = await startBoard(root);
    try {
      await page.goto(restarted.origin);
      await connect(page, restarted.token);
      await expect(page.locator('a.web-card-title[href="' + url + '"]')).toBeAttached();
      expect(await position()).toEqual(groupPosition);
    } finally {
      await restarted.stop();
    }
  });
}
