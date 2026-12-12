import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { allowFileImports } from '../src/storage/import-directory.js';
import { BoardStore } from '../src/storage/board-store.js';
import { inspectMaterials } from '../src/storage/material-health.js';
import { LinkPreview } from '../src/media/link-preview.js';
import { RasterSlots } from '../src/media/raster.js';
import { previewResponse } from './preview-response.js';

it('pages the authorized Inbox read-only, reports partial failures and never exposes its absolute root', async () => {
  const fixture = await temporaryBoard(),
    inbox = await temporaryBoard(false);
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const controller = new AbortController();
    const scan = () => inspectMaterials(store!, directory, controller.signal);
    const directory = await allowFileImports(inbox.root, fixture.root);
    const before = await readFile(join(fixture.root, 'board.json'));
    await mkdir(join(inbox.root, 'folder'));
    await writeFile(join(inbox.root, 'folder', '文件.txt'), '内容');
    await Promise.all(
      Array.from({ length: 201 }, (_, i) => writeFile(join(inbox.root, i + '.txt'), 'x')),
    );
    const report = await scan();
    expect(report.inbox.state).toBe('ready');
    expect(report.inbox.paths).toHaveLength(202);
    expect(report.inbox.paths).toContain('folder/文件.txt');
    expect(JSON.stringify(report)).not.toContain(inbox.root);
    expect(await readFile(join(inbox.root, 'folder', '文件.txt'), 'utf8')).toBe('内容');
    expect(await readFile(join(fixture.root, 'board.json'))).toEqual(before);
    vi.spyOn(directory, 'list').mockRejectedValueOnce(new Error('not accessible'));
    expect((await scan()).inbox.state).toBe('partial');
    expect((await inspectMaterials(store, undefined, controller.signal)).inbox.state).toBe(
      'disabled',
    );
    controller.abort();
    await expect(scan()).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    await store?.close();
    await fixture.dispose();
    await inbox.dispose();
  }
});

it.each([
  [200, 'ok'],
  [401, 'login'],
  [403, 'restricted'],
  [404, 'broken'],
  [410, 'broken'],
  [429, 'unknown'],
  [503, 'unknown'],
] as const)(
  'distinguishes HTTP %i as %s and closes without reading the response body',
  async (status, outcome) => {
    const response = previewResponse(status, {});
    response.close = vi.fn();
    const body = vi.spyOn(response.body, Symbol.asyncIterator);
    const preview = new LinkPreview(
      { resolve: async () => ['93.184.216.34'], transport: async () => response },
      new RasterSlots(),
    );
    expect(await preview.check('https://example.com/', new AbortController().signal)).toEqual({
      status,
      outcome,
    });
    expect(response.close).toHaveBeenCalledOnce();
    expect(body).not.toHaveBeenCalled();
  },
);

it('checks redirects against the same public target rules and cancels in-flight requests', async () => {
  const transport = vi.fn(async () => previewResponse(302, { location: 'http://127.0.0.1/' }));
  const preview = new LinkPreview(
    { resolve: async () => ['93.184.216.34'], transport },
    new RasterSlots(),
  );
  expect(await preview.check('https://example.com/', new AbortController().signal)).toEqual({
    outcome: 'unknown',
  });
  expect(transport).toHaveBeenCalledOnce();
  const controller = new AbortController();
  let ready!: () => void;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const blocking = new LinkPreview(
    {
      resolve: async () => ['93.184.216.34'],
      transport: async (_target, _accept, signal) => {
        ready();
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
        );
      },
    },
    new RasterSlots(),
  );
  const work = blocking.check('https://example.com/', controller.signal);
  await started;
  expect(await blocking.check('https://example.com/', controller.signal)).toEqual({
    outcome: 'busy',
  });
  controller.abort();
  await expect(work).rejects.toMatchObject({ name: 'AbortError' });
});
