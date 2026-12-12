import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TagRequest } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { BoardStore } from '../src/storage/board-store.js';

it('serializes batch labeling and reverses merged membership and filter references after restart', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const initial = store.read();
    const nodeIds = initial.nodes.map((n) => n.id);
    const add: TagRequest = {
      action: 'add',
      expectedRevision: 0,
      nodeIds,
      names: ['Study', '阅读'],
      color: '#228877',
    };
    expect(TagRequest.safeParse({ ...add, names: ['Study', ' ＳＴＵＤＹ '] }).success).toBe(false);
    const writes = await Promise.allSettled([store.updateTags(add), store.updateTags(add)]);
    expect(writes.map((w) => w.status)).toEqual(['fulfilled', 'rejected']);
    await store.updateTags({ ...add, expectedRevision: 1, names: ['ＳＴＵＤＹ'] });
    expect(store.read().revision).toBe(1);
    expect(store.read().schemaVersion).toBe(12);
    const tags = store.read().labeling!.tags;
    const from = tags[0]!.id,
      to = tags[1]!.id;
    await store.updateTags({
      action: 'save',
      expectedRevision: 1,
      filter: {
        id: randomUUID(),
        name: '我的阅读',
        scope: 'all',
        kind: '',
        query: '',
        tagId: from,
      },
    });
    const before = store.read().labeling;
    await expect(
      store.updateTags({
        action: 'remove',
        expectedRevision: 2,
        nodeIds,
        tagIds: [from, randomUUID()],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(store.read().labeling).toEqual(before);
    await store.updateTags({ action: 'merge', from, to, expectedRevision: 2 });
    const merged = store.read().labeling!;
    expect(merged.tags).toEqual([tags[1]]);
    expect(merged.filters[0]!.tagId).toBe(to);
    await store.close();
    store = await BoardStore.open(fixture.root);
    expect(store.read().labeling).toEqual(merged);
    await store.applyHistory({ action: 'undo', expectedRevision: 3 });
    expect(store.read().labeling).toEqual(before);
    await store.applyHistory({ action: 'redo', expectedRevision: 4 });
    expect(store.read().labeling).toEqual(merged);
    expect(store.read().nodes).toEqual(initial.nodes);
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});

it('keeps proposals in memory only and expires them on revision change or restart', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const id = store.read().nodes[0]!.id;
    const manifest = () => readFile(join(fixture.root, 'board.json'));
    const before = await manifest();
    store.suggestTags(id, 0, ['建议']);
    expect(store.tagSuggestions().items).toEqual([{ nodeId: id, names: ['建议'] }]);
    await store.close();
    store = await BoardStore.open(fixture.root);
    expect(store.tagSuggestions().items).toEqual([]);
    expect(await manifest()).toEqual(before);
    store.suggestTags(id, 0, ['建议']);
    await store.updateTags({
      action: 'add',
      nodeIds: [id],
      expectedRevision: 0,
      names: ['其他'],
      color: '#228877',
    });
    expect(store.tagSuggestions().items).toEqual([]);
    expect(() => store!.suggestTags(id, 0, ['过期'])).toThrow();
    expect(store.tagSuggestions().items).toEqual([]);
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});
