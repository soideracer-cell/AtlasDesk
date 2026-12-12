import type { BoardState, Rect } from '@atlasdesk/shared';

export function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

type Box = BoardState['nodes'][number] | BoardState['zones'][number];
export function visitOverlaps(
  board: BoardState,
  zoneId: string | undefined,
  visit: (a: Box, b: Box) => void,
) {
  const boxes = [...board.zones, ...board.nodes].sort((a, b) => a.x - b.x);
  for (const [index, a] of boxes.entries()) {
    const aZone = 'zoneId' in a ? a.zoneId : a.id;
    for (let j = index + 1; j < boxes.length; j++) {
      const b = boxes[j]!;
      if (b.x >= a.x + a.width) break;
      const bZone = 'zoneId' in b ? b.zoneId : b.id;
      if (zoneId && aZone !== zoneId && bZone !== zoneId) continue;
      if (aZone === bZone && (!('zoneId' in a) || !('zoneId' in b))) continue;
      if (!overlaps(a, b)) continue;
      visit(a, b);
    }
  }
}
