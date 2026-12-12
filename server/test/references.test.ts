import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { referenceHref, referenceTarget, ReferenceIndex } from '@atlasdesk/shared';
import { temporaryBoard, demoNodeId } from '../../tests/fixtures/temporary-board.js';
import { BoardStore } from '../src/storage/board-store.js';
import { referenceIndex } from '../src/storage/references.js';

it('resolves only exact internal destinations, ignoring examples, fragments and remote URLs', () => {
  const boardId = randomUUID(),
    id = randomUUID();
  const url = referenceHref(boardId, id);
  expect(referenceTarget(url)).toEqual({ boardId, id });
  for (const bad of [
    url + '/',
    url + '?redirect',
    url + '#x',
    'https://example.test/' + url,
    '#atlasdesk/no/' + id,
  ])
    expect(referenceTarget(bad)).toBeUndefined();
});
it('keeps references on zone changes and restart without indexing code blocks or changing the note', async () => {
  const folder = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(folder.root);
    const boardId = store.read().boardId,
      source = randomUUID();
    const link = '[来源](' + referenceHref(boardId, demoNodeId) + ')';
    const markdown = ['# 读书笔记', link, '`' + link + '`', '~~~', link, '~~~'].join('\n');
    await store.createManagedMarkdown({
      id: source,
      expectedRevision: 0,
      name: '笔记.md',
      markdown,
      x: 500,
      y: 10,
    });
    const controller = new AbortController();
    const before = await referenceIndex(store, controller.signal);
    expect(before.links).toEqual([{ source, boardId, id: demoNodeId, description: '来源' }]);
    const zone = { id: randomUUID(), title: '资料', x: -100, y: 220, width: 600, height: 440 };
    await store.arrange({
      expectedRevision: 1,
      zoneOps: [{ op: 'upsert', zone }],
      moves: [{ nodeId: demoNodeId, x: -20, y: 320, zoneId: zone.id }],
    });
    await store.close();
    store = await BoardStore.open(folder.root);
    const after = ReferenceIndex.parse(await referenceIndex(store, controller.signal));
    expect(after.partial).toBe(false);
    expect(after.links).toEqual(before.links);
    expect(after.cards.find((c) => c.id === demoNodeId)?.zone).toBe(zone.title);
    expect((await store.readMarkdown(source)).markdown).toBe(markdown);
    controller.abort();
    await expect(referenceIndex(store, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  } finally {
    await store?.close();
    await folder.dispose();
  }
});
