import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { BoardState, LinkNode } from '@atlasdesk/shared';
import { allCards, browseCards, useCardBrowser } from './card-browser.js';

const nodes: LinkNode[] = ['资料 10', '资料 2', '资料 2'].map((title, i) => ({
  id: String(i),
  kind: 'link',
  title,
  url: 'https://example.test/Item' + i,
  favicon: null,
  zoneId: i === 2 ? null : 'a',
  x: 4 - i,
  y: 0,
  width: 10,
  height: 10,
}));
test('combines scope, type and URL without mutating the board or losing duplicate titles', () => {
  const cards = (scope: string, query = '') =>
    browseCards(nodes, { scope, kind: 'link', query }, 'title', new Set(['0', '2']), [
      '1',
      '0',
    ]).map((node) => node.id);
  expect(cards('all')).toEqual(['1', '2', '0']);
  expect(cards('a', ' item1 ')).toEqual(['1']);
  expect(cards('loose')).toEqual(['2']);
  expect(cards('favorites')).toEqual(['2', '0']);
  expect(cards('recent')).toEqual(['1', '0']);
  expect(nodes.map((node) => node.id)).toEqual(['0', '1', '2']);
});
test('restores stars and most recent distinct destinations only on the same board', () => {
  const mount = (boardId: string) =>
    renderHook(() =>
      useCardBrowser({
        boardId,
        zones: [],
        nodes,
        revision: 1,
        schemaVersion: 11,
      } satisfies BoardState),
    );
  const first = mount('first');
  act(() => first.result.current.star('2'));
  act(() => first.result.current.opened(['0', '2']));
  for (const id of ['0', '2', '0']) act(() => first.result.current.visit(id));
  first.unmount();
  const second = mount('second');
  expect(second.result.current.favorites.size).toBe(0);
  expect(second.result.current.times.size).toBe(0);
  act(() => second.result.current.setFilter({ ...allCards, scope: 'recent' }));
  expect(second.result.current.cards).toHaveLength(0);
  second.unmount();
  const again = mount('first');
  act(() => {
    again.result.current.setOrder('recent');
    again.result.current.setFilter({ ...allCards, scope: 'recent' });
  });
  expect(again.result.current.cards.map((node) => node.id)).toEqual(['0', '2']);
  expect(again.result.current.favorites.has('2')).toBe(true);
  expect(again.result.current.times.get('0')?.opened).toBeGreaterThan(0);
  expect(again.result.current.times.get('2')?.opened).toBe(
    again.result.current.times.get('0')?.opened,
  );
  expect(again.result.current.times.has('1')).toBe(false);
  act(() => again.result.current.star('2'));
  expect(again.result.current.favorites.size).toBe(0);
  again.unmount();
});
