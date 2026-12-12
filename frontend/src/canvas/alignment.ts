import {
  enclosingRect,
  MAX_AXIS,
  snapToGrid,
  type NodeMove,
  type Point,
  type Rect,
} from '@atlasdesk/shared';

export const alignments = {
  left: '左对齐',
  centerX: '水平居中',
  right: '右对齐',
  top: '顶部对齐',
  centerY: '垂直居中',
  bottom: '底部对齐',
  spaceX: '水平等距',
  spaceY: '垂直等距',
} as const;
export type Alignment = keyof typeof alignments;
type Card = Rect & { id: string };

export function alignCards(cards: readonly Card[], mode: Alignment): NodeMove[] | undefined {
  const distribute = mode === 'spaceX' || mode === 'spaceY';
  if (cards.length < (distribute ? 3 : 2)) return;
  const axis =
    mode === 'left' || mode === 'centerX' || mode === 'right' || mode === 'spaceX' ? 'x' : 'y';
  const size = axis === 'x' ? 'width' : 'height';
  const bounds = enclosingRect(cards[0]!, cards.slice(1));
  function move(card: Card, value: number): NodeMove {
    return { nodeId: card.id, x: card.x, y: card.y, [axis]: value };
  }
  if (distribute) {
    const ordered = [...cards].sort((a, b) => a[axis] - b[axis]);
    const first = ordered[0]!,
      last = ordered[ordered.length - 1]!;
    const span = last[axis] - first[axis];
    const space = span - ordered.slice(0, -1).reduce((total, c) => total + c[size], 0);
    if (space < 0) return;
    const gap = space / (ordered.length - 1);
    let occupied = first[size];
    return ordered.slice(1, -1).map((card, i) => {
      const result = move(card, first[axis] + occupied + gap * (i + 1));
      occupied += card[size];
      return result;
    });
  }
  const ratio =
    mode === 'left' || mode === 'top' ? 0 : mode === 'right' || mode === 'bottom' ? 1 : 0.5;
  const moves = cards.map((c) => move(c, bounds[axis] + (bounds[size] - c[size]) * ratio));
  if (moves.some((m) => Math.abs(m[axis]) > MAX_AXIS)) return;
  return moves;
}

export type Guide = { axis: keyof Point; value: number; from: number; to: number };
const tolerancePx = 5;
const neighborGapPx = 240;

// Snap each axis independently. Compare edges with edges, and centers with centers.
export function snapCards(moving: Rect, neighbors: readonly Rect[], zoom: number, grid: boolean) {
  const position = grid ? snapToGrid(moving) : { x: moving.x, y: moving.y };
  const matches: { axis: keyof Point; value: number; other: Rect }[] = [];
  for (const axis of ['x', 'y'] as const) {
    const size = axis === 'x' ? 'width' : 'height';
    const cross = axis === 'x' ? 'y' : 'x';
    const extent = cross === 'x' ? 'width' : 'height';
    let best = tolerancePx / zoom;
    let match: (typeof matches)[number] | undefined;
    for (const other of neighbors) {
      const gap = Math.max(
        other[cross] - moving[cross] - moving[extent],
        moving[cross] - other[cross] - other[extent],
      );
      if (gap * zoom > neighborGapPx) continue;
      if (
        other[axis] > moving[axis] + moving[size] + best ||
        moving[axis] > other[axis] + other[size] + best
      )
        continue;
      for (const [source, target] of anchors) {
        const value = other[axis] + target * other[size];
        const candidate = value - source * moving[size];
        const distance = Math.abs(candidate - moving[axis]);
        if (distance > best || (match && distance === best) || Math.abs(candidate) > MAX_AXIS)
          continue;
        position[axis] = candidate;
        best = distance;
        match = { axis, value, other };
      }
    }
    if (match) matches.push(match);
  }
  const guides = matches.map(({ axis, value, other }): Guide => {
    const cross = axis === 'x' ? 'y' : 'x';
    const extent = cross === 'x' ? 'width' : 'height';
    return {
      axis,
      value,
      from: Math.min(other[cross], position[cross]),
      to: Math.max(other[cross] + other[extent], position[cross] + moving[extent]),
    };
  });
  return { position, guides };
}
const anchors = [
  [0, 0],
  [1, 1],
  [0.5, 0.5],
  [0, 1],
  [1, 0],
] as const;
