import {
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
  | { kind: 'resize-zone'; id: string; edge: ZoneEdge; delta: Point; snap: boolean };

export function findDropZone(zones: readonly Zone[], node: CanvasNode, position: Point) {
  let candidate: string | null = null;
  for (const zone of zones) {
    if (!containsCenter(zone, node, position)) continue;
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

export function translateZone(board: BoardState, id: string, requested: Point) {
  const zone = board.zones.find((item) => item.id === id);
  if (!zone) return;
  const members = board.nodes.filter((node) => node.zoneId === id);
  const points = [zone, ...members];
  function constrain(axis: 'x' | 'y') {
    const coordinates = points.map((point) => point[axis]);
    return Math.min(
      MAX_AXIS - Math.max(...coordinates),
      Math.max(-MAX_AXIS - Math.min(...coordinates), requested[axis]),
    );
  }
  return { zone, members, delta: { x: constrain('x'), y: constrain('y') } };
}

export function plus(point: Point, delta: Point): Point {
  return { x: point.x + delta.x, y: point.y + delta.y };
}

export function arrangementFor(
  board: BoardState,
  intent: DragIntent,
  expectedRevision: number,
): BatchArrangeRequest | undefined {
  if (intent.kind === 'zone') {
    const group = translateZone(board, intent.id, intent.delta);
    if (!group) return;
    return {
      expectedRevision,
      zoneOps: [{ op: 'upsert', zone: { ...group.zone, ...plus(group.zone, group.delta) } }],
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
        zoneId: findDropZone(board.zones, node, intent.position),
      },
    ],
  };
}
