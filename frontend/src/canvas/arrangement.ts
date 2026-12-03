import {
  MAX_AXIS,
  type BatchArrangeRequest,
  type BoardState,
  type CanvasNode,
  type Point,
  type Zone,
} from '@atlasdesk/shared';

export type DragIntent =
  { kind: 'node'; id: string; position: Point } | { kind: 'zone'; id: string; delta: Point };

export function findDropZone(zones: readonly Zone[], node: CanvasNode, position: Point) {
  const x = position.x + node.width / 2;
  const y = position.y + node.height / 2;
  let candidate: string | null = null;
  for (const zone of zones) {
    if (x < zone.x || x > zone.x + zone.width || y < zone.y || y > zone.y + zone.height) continue;
    if (zone.id === node.zoneId) return zone.id;
    candidate = zone.id;
  }
  return candidate;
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
