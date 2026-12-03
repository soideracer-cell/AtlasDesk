import {
  GRID_SIZE,
  MAX_AXIS,
  MAX_BOX_SIZE,
  snapToGrid,
  type Point,
  type Rect,
} from '@atlasdesk/shared';

export const zoneHandles = {
  nw: '左上',
  n: '上',
  ne: '右上',
  e: '右',
  se: '右下',
  s: '下',
  sw: '左下',
  w: '左',
} as const;

export type ZoneEdge = keyof typeof zoneHandles;
const clamp = (value: number, lower: number, upper: number) =>
  Math.min(upper, Math.max(lower, value));

export function drawZone(start: Point, end: Point, snap: boolean): Rect {
  const from = snap ? snapToGrid(start) : start;
  const to = snap ? snapToGrid(end) : end;
  function range(axis: 'x' | 'y') {
    const a = clamp(from[axis], -MAX_AXIS, MAX_AXIS);
    const b = clamp(
      to[axis],
      Math.max(-MAX_AXIS, a - MAX_BOX_SIZE),
      Math.min(MAX_AXIS, a + MAX_BOX_SIZE),
    );
    return { start: Math.min(a, b), size: Math.abs(a - b) };
  }
  const horizontal = range('x');
  const vertical = range('y');
  return { x: horizontal.start, y: vertical.start, width: horizontal.size, height: vertical.size };
}

export function resizeZone(bounds: Rect, edge: ZoneEdge, delta: Point, snap: boolean): Rect {
  let { x, y } = bounds;
  let right = x + bounds.width;
  let bottom = y + bounds.height;
  const minimum = snap ? GRID_SIZE : 12;
  function align(value: number) {
    return snap ? Math.round(value / GRID_SIZE) * GRID_SIZE : value;
  }
  if (edge.includes('w'))
    x = clamp(
      align(x + delta.x),
      Math.max(-MAX_AXIS, right - MAX_BOX_SIZE),
      Math.min(MAX_AXIS, right - Math.min(minimum, bounds.width)),
    );
  if (edge.includes('n'))
    y = clamp(
      align(y + delta.y),
      Math.max(-MAX_AXIS, bottom - MAX_BOX_SIZE),
      Math.min(MAX_AXIS, bottom - Math.min(minimum, bounds.height)),
    );
  if (edge.includes('e'))
    right = clamp(align(right + delta.x), x + Math.min(minimum, bounds.width), x + MAX_BOX_SIZE);
  if (edge.includes('s'))
    bottom = clamp(align(bottom + delta.y), y + Math.min(minimum, bounds.height), y + MAX_BOX_SIZE);
  return { x, y, width: right - x, height: bottom - y };
}

export function containsCenter(zone: Rect, item: Rect, position: Point = item) {
  const x = position.x + item.width / 2;
  const y = position.y + item.height / 2;
  return x >= zone.x && x <= zone.x + zone.width && y >= zone.y && y <= zone.y + zone.height;
}
