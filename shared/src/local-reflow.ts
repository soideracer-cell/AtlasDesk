import {
  lockedZoneIds,
  MAX_BOX_SIZE,
  type BatchArrangeRequest,
  type BoardState,
  type CanvasNode,
  type NodeMove,
  type Zone,
} from './board.js';
import { enclosingRect, GRID_SIZE, MAX_AXIS, type Rect } from './geometry.js';
import { undoLayout, type LayoutPlan, type ZoneChange } from './layout-plan.js';
import { appendPositionInZone, ZONE_CONTENT_INSET } from './zone-layout.js';

const clearance = GRID_SIZE / 2;
type ZoneFootprint = { zone: Zone; members: CanvasNode[]; bounds: Rect };
type FootprintChange = { before: Rect; after: Rect; zone: Zone };

export interface LocalReflowPlan extends LayoutPlan {
  zoneId: string;
  cardId: string;
  destination: Rect;
}

type ReflowResult =
  | { kind: 'ready'; plan: LocalReflowPlan }
  | { kind: 'missing' | 'no-space' | 'blocked'; blocker?: string };

const bottom = (rect: Rect) => rect.y + rect.height;
const right = (rect: Rect) => rect.x + rect.width;

function contains(a: Rect, b: Rect) {
  return a.x <= b.x && a.y <= b.y && right(a) >= right(b) && bottom(a) >= bottom(b);
}

function overlapHeight(a: Rect, b: Rect) {
  if (Math.min(right(a), right(b)) <= Math.max(a.x, b.x)) return 0;
  return Math.max(0, Math.min(bottom(a), bottom(b)) - Math.max(a.y, b.y));
}

function addsOverlap(a: Rect, b: Rect, nextA: Rect, nextB: Rect) {
  // Keep legacy nested frames when their containment remains intact.
  if ((contains(a, b) && contains(nextA, nextB)) || (contains(b, a) && contains(nextB, nextA)))
    return false;
  return overlapHeight(nextA, nextB) > overlapHeight(a, b);
}

function footprints(board: BoardState): ZoneFootprint[] {
  return board.zones.map((zone) => {
    const members = board.nodes.filter((node) => node.zoneId === zone.id);
    return { zone, members, bounds: enclosingRect(zone, members) };
  });
}

export function planLocalReflow(board: BoardState, zoneId: string, cardId: string): ReflowResult {
  const original = board.zones.find((zone) => zone.id === zoneId);
  const card = board.nodes.find((node) => node.id === cardId);
  if (!original || !card || card.zoneId !== null) return { kind: 'missing' };
  const locked = lockedZoneIds(board);
  if (locked.has(zoneId)) return { kind: 'blocked', blocker: original.title };

  const existing = board.nodes.filter((node) => node.id !== cardId);
  const loose = existing.filter((node) => node.zoneId === null);
  const members = existing.filter((node) => node.zoneId === zoneId);
  const extended = { ...original, height: Math.min(MAX_BOX_SIZE, MAX_AXIS - original.y) };
  const position =
    appendPositionInZone(original, existing, card) ??
    appendPositionInZone(extended, [...members, ...loose], card);
  if (!position) return { kind: 'no-space' };
  const destination = { ...position, width: card.width, height: card.height };
  const grown = {
    ...original,
    height: Math.max(original.height, bottom(destination) + ZONE_CONTENT_INSET - original.y),
  };
  const primary = {
    zone: original,
    before: enclosingRect(original, members),
    after: enclosingRect(grown, members),
  };
  if (loose.some((node) => addsOverlap(primary.before, node, primary.after, node)))
    return { kind: 'blocked' };

  const zones: ZoneChange[] =
    grown.height === original.height ? [] : [{ before: original, after: grown }];
  const moves: NodeMove[] = [{ nodeId: cardId, ...position, zoneId }];
  const changed: FootprintChange[] = grown.height === original.height ? [] : [primary];
  const placed: FootprintChange[] = [primary];
  const neighbors = footprints(board)
    .filter((item) => item.zone.id !== zoneId)
    .sort((a, b) => a.zone.y - b.zone.y || a.zone.x - b.zone.x);

  // Only a new collision with a changed footprint starts a downstream move.
  // Earlier footprints can then limit how far that move has to travel.
  for (const { zone, members: cards, bounds } of neighbors) {
    const hitting = changed.filter((leader) =>
      addsOverlap(leader.before, bounds, leader.after, bounds),
    );
    if (!hitting.length) {
      placed.push({ zone, before: bounds, after: bounds });
      continue;
    }
    const earlier = hitting.find((leader) => zone.y < leader.zone.y);
    if (earlier || locked.has(zone.id)) return { kind: 'blocked', blocker: zone.title };

    let y = Math.max(...hitting.map((leader) => bottom(leader.after) + clearance));
    const previous = changed.at(-1);
    if (previous && previous !== primary) y = Math.max(y, previous.after.y);
    let after = { ...bounds, y };
    while (bottom(after) <= MAX_AXIS) {
      const nextY = placed.reduce(
        (lowest, leader) =>
          addsOverlap(leader.before, bounds, leader.after, after)
            ? Math.max(lowest, bottom(leader.after) + clearance)
            : lowest,
        after.y,
      );
      if (nextY === after.y) break;
      after = { ...after, y: nextY };
    }
    if (bottom(after) > MAX_AXIS) return { kind: 'no-space', blocker: zone.title };
    if (loose.some((node) => addsOverlap(bounds, node, after, node)))
      return { kind: 'blocked', blocker: zone.title };
    const shift = after.y - bounds.y;
    zones.push({ before: zone, after: { ...zone, y: zone.y + shift } });
    for (const member of cards) {
      moves.push({ nodeId: member.id, x: member.x, y: member.y + shift });
    }
    const change = { zone, before: bounds, after };
    changed.push(change);
    placed.push(change);
  }

  const moved = new Map(moves.map((move) => [move.nodeId, move]));
  if (existing.some((node) => overlapHeight(destination, { ...node, ...moved.get(node.id) }) > 0))
    return { kind: 'blocked' };

  return {
    kind: 'ready',
    plan: {
      base: board,
      zoneId,
      cardId,
      zones,
      destination,
      batch: {
        expectedRevision: board.revision,
        zoneOps: zones.map(({ after }) => ({ op: 'upsert', zone: after })),
        moves,
      },
    },
  };
}

export function undoLocalReflow(
  board: BoardState,
  plan: LocalReflowPlan,
): BatchArrangeRequest | undefined {
  return undoLayout(board, plan, [plan.zoneId]);
}
