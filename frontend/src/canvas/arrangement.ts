import {
  GRID_SIZE,
  MAX_AXIS,
  type BatchArrangeRequest,
  type BoardState,
  type CanvasNode,
  type NodeMove,
  type Point,
  type Rect,
  type Zone,
} from '@atlasdesk/shared';
import { containsCenter, resizeZone, type ZoneEdge } from './zone-geometry.js';

export type DragIntent =
  | { kind: 'node'; id: string; position: Point }
  | { kind: 'zone'; id: string; delta: Point }
  | { kind: 'zone-group'; id: string; zoneIds: readonly string[]; delta: Point }
  | { kind: 'selection'; id: string; nodeIds: string[]; delta: Point }
  | { kind: 'resize-zone'; id: string; edge: ZoneEdge; delta: Point; snap: boolean };
type ZoneTranslation = Extract<DragIntent, { kind: 'zone' | 'zone-group' }>;

export const zoneMoveKeys: Readonly<Record<string, Point>> = {
  ArrowUp: { x: 0, y: -GRID_SIZE },
  ArrowDown: { x: 0, y: GRID_SIZE },
  ArrowLeft: { x: -GRID_SIZE, y: 0 },
  ArrowRight: { x: GRID_SIZE, y: 0 },
};

export function findDropZone(
  zones: readonly Zone[],
  node: Pick<CanvasNode, 'width' | 'height' | 'zoneId'>,
  position: Point,
) {
  const bounds = { ...position, width: node.width, height: node.height };
  let candidate: string | null = null;
  for (const zone of zones) {
    if (!containsCenter(zone, bounds)) continue;
    if (zone.id === node.zoneId) return zone.id;
    candidate = zone.id;
  }
  return candidate;
}

export function zoneMembers(nodes: readonly CanvasNode[], bounds: Rect, id?: string) {
  return nodes.filter(
    (node) => (node.zoneId === null || node.zoneId === id) && containsCenter(bounds, node),
  );
}

export function zonePlacement(
  board: BoardState,
  zone: Zone,
  expectedRevision: number,
): BatchArrangeRequest {
  const inside = new Set(zoneMembers(board.nodes, zone, zone.id).map(({ id }) => id));
  const moves = board.nodes.flatMap<NodeMove>((node) => {
    if (inside.has(node.id) && node.zoneId === null)
      return [{ nodeId: node.id, x: node.x, y: node.y, zoneId: zone.id }];
    if (!inside.has(node.id) && node.zoneId === zone.id)
      return [{ nodeId: node.id, x: node.x, y: node.y, zoneId: null }];
    return [];
  });
  return { expectedRevision, zoneOps: [{ op: 'upsert', zone }], moves };
}

export function zoneRemoval(board: BoardState, id: string): BatchArrangeRequest {
  return {
    expectedRevision: board.revision,
    zoneOps: [{ op: 'delete', zoneId: id }],
    moves: board.nodes
      .filter((node) => node.zoneId === id)
      .map((node) => ({ nodeId: node.id, x: node.x, y: node.y, zoneId: null })),
  };
}

export function translateZones(board: BoardState, intent: ZoneTranslation) {
  if (intent.kind === 'zone-group') {
    const group = board.zoneGroups?.find(({ id }) => id === intent.id);
    if (
      group?.zoneIds.length !== intent.zoneIds.length ||
      intent.zoneIds.some((id) => !group.zoneIds.includes(id))
    )
      return;
  }
  const ids = new Set(intent.kind === 'zone' ? [intent.id] : intent.zoneIds);
  const zones = board.zones.filter(({ id }) => ids.has(id));
  if (zones.length !== ids.size) return;
  const members = board.nodes.filter(({ zoneId }) => zoneId !== null && ids.has(zoneId));
  const points = [...zones, ...members];
  function constrain(axis: 'x' | 'y') {
    const coordinates = points.map((point) => point[axis]);
    return Math.min(
      MAX_AXIS - Math.max(...coordinates),
      Math.max(-MAX_AXIS - Math.min(...coordinates), intent.delta[axis]),
    );
  }
  return { zones, members, ids, delta: { x: constrain('x'), y: constrain('y') } };
}

export function plus(point: Point, delta: Point): Point {
  return { x: point.x + delta.x, y: point.y + delta.y };
}

export function arrangementFor(
  board: BoardState,
  intent: Exclude<DragIntent, { kind: 'selection' }>,
  expectedRevision: number,
  dropZones: readonly Zone[] = board.zones,
): BatchArrangeRequest | undefined {
  if (intent.kind === 'zone' || intent.kind === 'zone-group') {
    const group = translateZones(board, intent);
    if (!group) return;
    return {
      expectedRevision,
      zoneOps: group.zones.map((zone) => ({
        op: 'upsert',
        zone: { ...zone, ...plus(zone, group.delta) },
      })),
      moves: group.members.map((node) => ({ nodeId: node.id, ...plus(node, group.delta) })),
    };
  }
  if (intent.kind === 'resize-zone') {
    const zone = board.zones.find(({ id }) => id === intent.id);
    if (!zone) return;
    return zonePlacement(
      board,
      { ...zone, ...resizeZone(zone, intent.edge, intent.delta, intent.snap) },
      expectedRevision,
    );
  }
  const node = board.nodes.find((item) => item.id === intent.id);
  if (!node) return;
  return {
    expectedRevision,
    zoneOps: [],
    moves: [
      {
        nodeId: node.id,
        ...intent.position,
        zoneId: findDropZone(dropZones, node, intent.position),
      },
    ],
  };
}
