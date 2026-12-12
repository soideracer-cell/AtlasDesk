import { randomUUID } from 'node:crypto';
import type { BoardState } from '@atlasdesk/shared';
import { expect, it, vi } from 'vitest';
import { BoardSearch } from '../src/storage/board-search.js';

it('caches full text by board and content version and reports unreadable notes without suppressing matches', async () => {
  const contentId = randomUUID();
  const unreadableId = randomUUID();
  const note = {
    kind: 'markdown',
    id: randomUUID(),
    contentId,
    zoneId: null,
    x: 0,
    y: 0,
    width: 320,
    height: 220,
  } as const;
  const board: BoardState = {
    schemaVersion: 1,
    boardId: randomUUID(),
    revision: 0,
    zones: [],
    nodes: [note, { ...note, id: randomUUID(), contentId: unreadableId }],
  };
  const read = vi.fn(async (id: string) => {
    if (id === unreadableId) throw new Error('Unreadable note');
    return { contentId: id, markdown: id === contentId ? '末尾含 [M600.+]' : '新的正文版本' };
  });
  const search = new BoardSearch();
  const signal = new AbortController().signal;
  const first = await search.search(board, '[m600.+]', read, signal);
  expect(first).toMatchObject({
    boardId: board.boardId,
    incomplete: true,
    hits: [{ id: note.id, snippet: { before: '末尾含 ', match: '[M600.+]', after: '' } }],
  });

  expect((await search.search(board, '末尾', read, signal)).hits).toHaveLength(1);
  expect(read.mock.calls.filter(([id]) => id === contentId)).toHaveLength(1);

  const updated = { ...board, revision: 1, nodes: [{ ...note, contentId: randomUUID() }] };
  expect((await search.search(updated, '末尾', read, signal)).hits).toHaveLength(0);
  expect((await search.search(updated, '新的正文版本', read, signal)).hits).toHaveLength(1);

  const other = { ...board, boardId: randomUUID(), nodes: [note] };
  const readOther = vi.fn(async () => ({ contentId, markdown: '另一个画布' }));
  expect((await search.search(other, '末尾', readOther, signal)).hits).toHaveLength(0);
  expect(readOther).toHaveBeenCalledOnce();
});

it('combines link metadata, tag, zone and activity filters before reading note content', async () => {
  const zoneId = randomUUID(),
    id = randomUUID();
  const board: BoardState = {
    schemaVersion: 12,
    boardId: randomUUID(),
    revision: 4,
    zones: [
      {
        id: zoneId,
        title: '分区',
        x: 0,
        y: 0,
        width: 800,
        height: 600,
        settings: { description: '每周素材' },
      },
    ],
    nodes: [
      {
        id,
        kind: 'link',
        zoneId,
        url: 'https://EXAMPLE.test/review',
        title: '文档',
        description: '测试描述',
        favicon: null,
        x: 40,
        y: 50,
        width: 320,
        height: 160,
      },
      {
        id: randomUUID(),
        kind: 'markdown',
        zoneId: null,
        contentId: randomUUID(),
        x: 920,
        y: 100,
        width: 320,
        height: 220,
      },
    ],
    labeling: {
      tags: [{ id: randomUUID(), name: 'ReviewTag', color: '#abc123', nodeIds: [id] }],
      filters: [],
    },
  };
  const reader = new BoardSearch();
  const read = vi.fn(async () => {
    throw new Error('Unexpected read');
  });
  const signal = new AbortController().signal;
  for (const term of ['描述', 'example.test', 'reviewtag', '文档']) {
    const result = await reader.search(board, term, read, signal, {
      zoneId,
      kind: 'link',
      tag: 'ＲｅｖｉｅｗＴａｇ',
      active: new Set([id]),
    });
    expect(result).toMatchObject({ hits: [{ id }], incomplete: false, total: 1 });
  }
  expect(await reader.search(board, '素材', read, signal, { zoneId })).toMatchObject({
    hits: [{ id: zoneId, kind: 'zone' }],
  });
  expect((await reader.search(board, '文档', read, signal, { active: new Set() })).total).toBe(0);
  expect(read).not.toHaveBeenCalled();
});
