import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { CanvasNode, Zone } from './board.js';
import { MAX_AXIS } from './geometry.js';
import { appendPositionInZone, compactZone } from './zone-layout.js';

const zone: Zone = { id: randomUUID(), title: '资料', x: 100, y: 200, width: 380, height: 500 };

function card(
  x: number,
  y: number,
  width: number,
  height: number,
  zoneId: string | null = zone.id,
): CanvasNode {
  return {
    id: randomUUID(),
    kind: 'link',
    x,
    y,
    width,
    height,
    zoneId,
    title: null,
    url: 'https://example.com/',
    favicon: null,
  };
}

it('packs the visual reading order with top-aligned rows and space for the tallest card', () => {
  const right = card(260, 263, 140, 140);
  const left = card(120, 274, 130, 70);
  const below = card(122, 440, 140, 90);
  const last = card(296, 440, 140, 62);
  const nodes = [last, right, below, left];
  expect(compactZone(zone, nodes)).toEqual({
    kind: 'ready',
    moves: [
      { nodeId: left.id, x: 116, y: 248 },
      { nodeId: right.id, x: 262, y: 248 },
      { nodeId: below.id, x: 116, y: 404 },
      { nodeId: last.id, x: 272, y: 404 },
    ],
  });
  expect(compactZone(zone, [...nodes, card(116, 248, 25, 20, null)])).toEqual({ kind: 'blocked' });
  expect(compactZone({ ...zone, height: 90 }, nodes)).toEqual({ kind: 'too-small' });
});

it('appends after the last row, skips occupied positions, and respects the canvas boundary', () => {
  const size = { width: 140, height: 75 };
  const left = card(116, 248, 140, 90);
  const right = card(272, 248, 140, 52);
  expect(appendPositionInZone(zone, [left], size)).toEqual({ x: 272, y: 248 });
  expect(appendPositionInZone(zone, [left, right], size)).toEqual({ x: 116, y: 354 });

  const obstacle = card(116, 354, 340, 75, null);
  expect(appendPositionInZone(zone, [left, right, obstacle], size)).toEqual({ x: 116, y: 445 });
  expect(appendPositionInZone({ ...zone, x: MAX_AXIS - 100 }, [], size)).toBeUndefined();
});
