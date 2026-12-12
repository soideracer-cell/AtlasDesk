import { writeFile, readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from '@playwright/test';
import type { BoardState } from '../../shared/src/board.js';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { demoNote, temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard } from './board-fixture.js';

test.skip(process.env.ATLASDESK_PERF !== '1', 'opt-in canvas frame sampling');

const assetId = '123e4567-e89b-42d3-a456-426614174098';
const sampleMs = 5_000;

function mixedNodes(count: number): BoardState['nodes'] {
  return Array.from({ length: count }, (_, index) => {
    const base = {
      id: `123e4567-e89b-42d3-a456-42661418${String(index).padStart(4, '0')}`,
      x: 16 + (index % 25) * 317,
      y: 16 + Math.floor(index / 25) * 200,
      zoneId: null,
    };
    if (index % 3 === 0)
      return {
        ...base,
        kind: 'markdown',
        width: 320,
        height: 220,
        contentId: demoNote.slice(0, -3),
      };
    if (index % 3 === 1)
      return {
        ...base,
        kind: 'image',
        width: 360,
        height: 240,
        asset: { id: assetId, ext: 'png' },
      };
    return {
      ...base,
      kind: 'link',
      width: 320,
      height: 112,
      url: 'https://example.com/',
      title: '示例链接',
      favicon: null,
    };
  });
}

for (const count of [500, 2000])
  test(`samples five seconds of drag and zoom over a ${count}-node board`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(90000);
    let requests = 0;
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (
        url.pathname.endsWith('/markdown-preview') ||
        url.pathname.includes('/file-preview/') ||
        url.searchParams.get('view') === 'canvas'
      )
        requests++;
    });
    const directory = await temporaryBoard();
    try {
      const boardFile = join(directory.root, 'board.json');
      const base = JSON.parse(await readFile(boardFile, 'utf8')) as BoardState;
      await writeFile(boardFile, JSON.stringify({ ...base, nodes: mixedNodes(count) }));
      await writeFile(join(directory.root, 'assets', `${assetId}.png`), fixturePng);
      const app = await startBoard(directory.root);
      try {
        await page.goto(app.origin);
        await connect(page, app.token);
        const viewport = page.getByRole('region', { name: '画布' });
        const bounds = await viewport.boundingBox();
        if (!bounds) throw new Error('Canvas must be visible');
        await page.mouse.move(bounds.x + 4, bounds.y + 4);
        await page.mouse.wheel(0, 434);
        await expect(page.getByLabel('当前缩放')).toHaveText('42%');
        await expect
          .poll(() =>
            viewport
              .locator('img')
              .evaluateAll(
                (images) =>
                  images.length > 0 &&
                  images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
              ),
          )
          .toBe(true);

        const visible = await viewport.evaluate((element) => {
          const clip = element.getBoundingClientRect();
          return [...element.querySelectorAll('[data-node-id]')].filter((node) => {
            const rect = node.getBoundingClientRect();
            return (
              rect.right > clip.left &&
              rect.left < clip.right &&
              rect.bottom > clip.top &&
              rect.top < clip.bottom
            );
          }).length;
        });
        expect(visible).toBeGreaterThanOrEqual(60);
        expect(visible).toBeLessThanOrEqual(100);

        const mounted = await viewport.locator('[data-node-id]').count();
        const requestsBeforeDrag = requests;
        const grip = { x: bounds.x + 38, y: bounds.y + 49 };
        await page.mouse.move(grip.x, grip.y);
        await page.mouse.down();
        const frames = page.evaluate(
          (duration) =>
            new Promise<number[]>((resolve) => {
              const intervals: number[] = [];
              let start: number | undefined;
              let previous: number | undefined;
              const frame = (time: number) => {
                start ??= time;
                if (previous !== undefined) intervals.push(time - previous);
                previous = time;
                if (time - start >= duration) resolve(intervals);
                else requestAnimationFrame(frame);
              };
              requestAnimationFrame(frame);
            }),
          sampleMs,
        );

        const start = performance.now();
        while (performance.now() - start < 2400) {
          const phase = (performance.now() - start) / 240;
          await page.mouse.move(
            grip.x + 75 + 50 * Math.sin(phase),
            grip.y + 45 + 25 * Math.cos(phase),
          );
          await delay(14);
        }
        const dragSaved = page.waitForResponse((response) =>
          response.url().endsWith('/board/layout'),
        );
        await page.mouse.up();
        expect((await dragSaved).status()).toBe(200);
        await page.mouse.move(bounds.x + 60, bounds.y + 45);
        let delta = -16;
        while (performance.now() - start < sampleMs) {
          await page.mouse.wheel(0, delta);
          delta *= -1;
          await delay(32);
        }

        const intervals = (await frames).sort((a, b) => a - b);
        expect(intervals.length).toBeGreaterThan(20);
        const median = intervals[Math.floor(intervals.length / 2)] ?? 0;
        const p95 = intervals[Math.ceil(intervals.length * 0.95) - 1] ?? 0;
        console.log(
          JSON.stringify({
            nodes: count,
            mounted,
            requestsBeforeDrag,
            previewRequests: requests,
            visible,
            sampleMs,
            frames: intervals.length,
            browser: browser.version(),
            cpu: cpus()[0]?.model,
            medianMs: median,
            p95Ms: p95,
          }),
        );
      } finally {
        await app.stop();
      }
    } finally {
      await directory.dispose();
    }
  });
