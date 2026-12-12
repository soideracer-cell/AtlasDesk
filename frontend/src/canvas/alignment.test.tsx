import { expect, it } from 'vitest';
import { MAX_AXIS } from '@atlasdesk/shared';
import { alignCards, snapCards } from './alignment.js';

const first = { id: 'a', x: -100, y: -80, width: 40, height: 30 };
const mid = { id: 'b', x: -20, y: -10, width: 21, height: 45 };
const last = { id: 'c', x: 125, y: 100, width: 60, height: 20 };
const cards = [last, first, mid];

it.each([
  ['left', -100, -10],
  ['centerX', 32, -10],
  ['right', 164, -10],
  ['top', -20, -80],
  ['centerY', -20, -2.5],
  ['bottom', -20, 75],
  ['spaceX', 22, -10],
  ['spaceY', -20, 2.5],
] as const)('places unequal cards in world coordinates with %s', (mode, x, y) => {
  const moves = alignCards(cards, mode)!;
  expect(moves.find((m) => m.nodeId === 'b')).toEqual({ nodeId: 'b', x, y });
  if (mode === 'spaceX' || mode === 'spaceY') expect(moves).toHaveLength(1);
  expect(cards.map((c) => c.id)).toEqual(['c', 'a', 'b']);
});

it('rejects too few cards, negative gaps and out-of-bounds alignment', () => {
  expect(alignCards([first, mid], 'spaceY')).toBeUndefined();
  expect(alignCards([first, { ...mid, width: 50 }, { ...last, x: -15 }], 'spaceX')).toBeUndefined();
  expect(alignCards([first, { ...last, x: MAX_AXIS }], 'right')).toBeUndefined();
});
it('compares centers in screen pixels and falls back to grid per axis', () => {
  const moving = { x: -86, y: 10, width: 20, height: 50 };
  const result = snapCards(moving, [first], 1.25, true);
  expect(result.position).toEqual({ x: -90, y: 0 });
  expect(result.guides).toEqual([{ axis: 'x', value: -80, from: -80, to: 50 }]);
  expect(snapCards(moving, [first], 1.5, true).position).toEqual({ x: -96, y: 0 });
  expect(snapCards({ ...moving, y: 500 }, [first], 1, false).guides).toHaveLength(0);
});
it('matches the nearest edge including adjacent cards, at fractional zoom', () => {
  const moving = { x: -58, y: -83, width: 25, height: 50 };
  const result = snapCards(moving, [{ ...first, x: -105 }, first], 0.64, false);
  expect(result.position).toEqual({ x: -60, y: -80 });
  expect(result.guides).toHaveLength(2);
});
