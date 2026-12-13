import {
  GRID_SIZE,
  MAX_AXIS,
  MARKDOWN_NODE_SIZE,
  intersects,
  type BoardState,
  type Point,
  type Rect,
} from '@atlasdesk/shared';

// Scan horizontal gaps at the preferred row and at each obstacle edge.
export function notePosition(board: BoardState, view: Rect, preferred: Point): Point | undefined {
  const { width, height } = MARKDOWN_NODE_SIZE;
  const left = Math.max(-MAX_AXIS, view.x),
    right = Math.min(MAX_AXIS, view.x + view.width) - width;
  const top = Math.max(-MAX_AXIS, view.y),
    bottom = Math.min(MAX_AXIS, view.y + view.height) - height;
  if (left > right || top > bottom) return;
  const obstacles = [...board.nodes, ...board.zones]
    .filter((o) => intersects(view, o))
    .sort((a, b) => a.x - b.x);
  for (const gap of [GRID_SIZE / 2, 1]) {
    const rows = new Set([top, bottom, Math.max(top, Math.min(bottom, preferred.y))]);
    for (const o of obstacles) {
      rows.add(o.y - height - gap);
      rows.add(o.y + o.height + gap);
    }
    let best: Point | undefined;
    let distance = Infinity;
    for (const y of rows) {
      const dy = y - preferred.y;
      if (y < top || y > bottom || dy * dy >= distance) continue;
      let start = left;
      function consider(end: number) {
        if (start > end) return;
        const x = Math.max(start, Math.min(end, preferred.x));
        const d = (x - preferred.x) ** 2 + dy ** 2;
        if (d < distance) {
          best = { x, y };
          distance = d;
        }
      }
      for (const o of obstacles) {
        if (o.y >= y + height + gap || o.y + o.height + gap <= y) continue;
        consider(Math.min(right, o.x - width - gap));
        start = Math.max(start, o.x + o.width + gap);
        if (start > right) break;
      }
      consider(right);
    }
    if (best) return best;
  }
}
