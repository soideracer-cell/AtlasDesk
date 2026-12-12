import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { BoardError, BoardStore } from '../src/storage/board-store.js';

it('preserves source URLs through a restart, serializes retries and leaves all-skipped batches untouched', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const originalUrl = 'HTTPS://例子.COM:443/资料?b=2&a=1#首页';
    const url = new URL(originalUrl).href;
    const links = [
      originalUrl,
      url,
      url.replace('b=2&a=1', 'a=1&b=2'),
      url.replace('#', '#second'),
      url.replace('/%', '/other%'),
      url.replace('https:', 'http:'),
    ];
    const batch = {
      expectedRevision: 0,
      duplicates: 'skip' as const,
      items: links.map((url) => ({ kind: 'link' as const, url })),
    };
    const writes = await Promise.allSettled([store.importItems(batch), store.importItems(batch)]);
    expect(writes[0]).toMatchObject({
      status: 'fulfilled',
      value: { added: 5, skipped: 1, failed: 0, skippedIndices: [1] },
    });
    expect(writes[1]).toMatchObject({ status: 'rejected', reason: { code: 'REVISION_CONFLICT' } });
    const saved = store.read();
    expect(saved.nodes.slice(-5)[0]).toMatchObject({ url, originalUrl });
    await store.close();
    store = await BoardStore.open(fixture.root);
    expect(store.read()).toEqual(saved);
    const manifest = () => readFile(join(fixture.root, 'board.json'));
    const before = await manifest();
    expect(await store.importItems({ ...batch, expectedRevision: 1 })).toMatchObject({
      revision: 1,
      changed: false,
      added: 0,
      skipped: 6,
    });
    await expect(
      store.importItems({
        expectedRevision: 1,
        items: [
          { kind: 'link', url: 'https://new.example/' },
          { kind: 'link', url: 'javascript:void(0)' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(
      store.importItems(
        {
          expectedRevision: 1,
          duplicates: 'skip',
          items: [
            { kind: 'link', url },
            { kind: 'file', path: 'missing.txt' },
          ],
        },
        async () => {
          throw new BoardError('NOT_FOUND', 'Missing file');
        },
      ),
    ).rejects.toThrow('Item 2: Missing file');
    expect(await manifest()).toEqual(before);
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});
