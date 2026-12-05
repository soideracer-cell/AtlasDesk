export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

export interface Camera {
  offset: Point;
  zoom: number;
}

export const MAX_AXIS = 1_000_000;
export const GRID_SIZE = 32;

export function snapToGrid({ x, y }: Point): Point {
  return {
    x: Math.round(x / GRID_SIZE) * GRID_SIZE || 0,
    y: Math.round(y / GRID_SIZE) * GRID_SIZE || 0,
  };
}

export function screenToWorld(screen: Point, { offset, zoom }: Camera): Point {
  return { x: (screen.x - offset.x) / zoom, y: (screen.y - offset.y) / zoom };
}

export function worldToScreen(world: Point, { offset, zoom }: Camera): Point {
  return { x: world.x * zoom + offset.x, y: world.y * zoom + offset.y };
}

export function zoomAt(camera: Camera, pointer: Point, requestedZoom: number): Camera {
  const anchor = screenToWorld(pointer, camera);
  const zoom = Math.min(4, Math.max(0.1, requestedZoom));
  return { offset: { x: pointer.x - anchor.x * zoom, y: pointer.y - anchor.y * zoom }, zoom };
}

export function dragPosition(screen: Point, camera: Camera, grabOffset: Point): Point {
  const world = screenToWorld(screen, camera);
  return {
    x: Math.max(-MAX_AXIS, Math.min(MAX_AXIS, world.x - grabOffset.x)),
    y: Math.max(-MAX_AXIS, Math.min(MAX_AXIS, world.y - grabOffset.y)),
  };
}

export function visibleWorld(camera: Camera, size: Pick<Rect, 'width' | 'height'>): Rect {
  const margin = 128;
  return {
    ...screenToWorld({ x: -margin, y: -margin }, camera),
    width: (size.width + 2 * margin) / camera.zoom,
    height: (size.height + 2 * margin) / camera.zoom,
  };
}

export function intersects(a: Rect, b: Rect): boolean {
  return (
    a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
  );
}

export function enclosingRect(first: Rect, others: readonly Rect[]): Rect {
  const x = Math.min(first.x, ...others.map((rect) => rect.x));
  const y = Math.min(first.y, ...others.map((rect) => rect.y));
  return {
    x,
    y,
    width: Math.max(first.x + first.width, ...others.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(first.y + first.height, ...others.map((rect) => rect.y + rect.height)) - y,
  };
}
