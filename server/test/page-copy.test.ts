import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { MAX_PAGE_BYTES } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { LinkPreview } from '../src/media/link-preview.js';
import { RasterSlots } from '../src/media/raster.js';
import { captureInventory } from '../src/storage/backup-files.js';
import { BoardStore } from '../src/storage/board-store.js';
import { previewResponse } from './preview-response.js';

const url = 'https://example.com/';
const html = { 'content-type': 'text/html' };
const oversized = Buffer.alloc(MAX_PAGE_BYTES + 1, 65);
it.each([
  ['redirect loop', 302, { location: '/loop' }, Buffer.alloc(0)],
  ['private redirect', 302, { location: 'http://localhost/test' }, Buffer.alloc(0)],
  ['partial content', 206, html, Buffer.from('text')],
  ['bad length', 200, { ...html, 'content-length': '250' }, Buffer.from('text')],
  ['non-HTML', 200, { 'content-type': 'image/svg+xml' }, Buffer.from('<svg/>')],
  ['scripts only', 200, html, Buffer.from('<script>alert(1)</script>')],
  ['over limit', 200, html, oversized],
  ['compressed over limit', 200, { ...html, 'content-encoding': 'gzip' }, gzipSync(oversized)],
] as const)('rejects article %s', async (_, status, headers, bytes) => {
  const preview = new LinkPreview(
    {
      resolve: async () => ['93.184.216.34'],
      transport: async () => previewResponse(status, headers, bytes),
    },
    new RasterSlots(),
  );
  await expect(preview.captureArticle(url, new AbortController().signal)).rejects.toThrow();
});

it('extracts only static article text and never requests embedded media', async () => {
  let calls = 0;
  const preview = new LinkPreview(
    {
      resolve: async () => ['93.184.216.34'],
      transport: async () => {
        calls++;
        return previewResponse(
          200,
          html,
          Buffer.from(
            '<nav>nav</nav><main>extra<article><h1>标题</h1><p>文<b>字</b></p><img src="/tracker"><style>bad</style><script>bad</script><div hidden>bad</div><iframe src="/bad"></iframe><p>末尾</p></article></main>',
          ),
        );
      },
    },
    new RasterSlots(),
  );
  expect(await preview.captureArticle(url, new AbortController().signal)).toEqual({
    url,
    text: '标题\n文字\n末尾',
  });
  expect(calls).toBe(1);
});

it('serializes competing updates, includes the copy in backups, keeps it through restore, and purges it with the link', async () => {
  const folder = await temporaryBoard();
  const id = randomUUID();
  const store = await BoardStore.open(folder.root);
  try {
    await store.createLink({ id, url, x: 30, y: 20, expectedRevision: 0 });
    const save = (text: string) =>
      store.updatePageCopy(id, { version: null, expectedRevision: 1, action: 'capture' }, url, {
        article: { url, text, savedAt: new Date().toISOString() },
      });
    const writes = await Promise.allSettled([save('第一份'), save('第二份')]);
    expect(writes.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    const before = await store.pageCopy(id);
    expect(before.article?.text).toBe('第一份');
    const inventory = await captureInventory({ board: folder.root, settings: folder.root });
    expect(inventory.some((entry) => entry.path === 'Board/page-copies/' + id + '.json')).toBe(
      true,
    );
    await store.deleteNode(id, 1);
    await expect(store.pageCopy(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const deleted = async () => (await store.listTrash(0)).items[0]!.deletionId;
    await store.applyTrash(id, {
      action: 'restore',
      placement: 'original',
      expectedRevision: 2,
      deletionId: await deleted(),
    });
    expect(await store.pageCopy(id)).toEqual(before);
    await store.deleteNode(id, 3);
    await store.applyTrash(id, {
      action: 'purge',
      confirm: true,
      expectedRevision: 4,
      deletionId: await deleted(),
    });
    await expect(readFile(join(folder.root, 'page-copies', id + '.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  } finally {
    await store.close();
    await folder.dispose();
  }
});
