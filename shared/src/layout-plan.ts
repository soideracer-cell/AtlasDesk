import {
  applyArrangement,
  type BatchArrangeRequest,
  type BoardState,
  type CanvasNode,
  type Zone,
} from './board.js';
import type { Rect } from './geometry.js';

export type ZoneChange = { before: Zone; after: Zone };

export interface LayoutPlan {
  base: BoardState;
  zones: ZoneChange[];
  batch: BatchArrangeRequest;
}

const bottom = (rect: Rect) => rect.y + rect.height;
const right = (rect: Rect) => rect.x + rect.width;

function sameRect(a: Rect | undefined, b: Rect) {
  return !!a && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export function undoLayout(
  board: BoardState,
  plan: LayoutPlan,
  additionalZoneIds: readonly string[] = [],
): BatchArrangeRequest | undefined {
  const applied = applyArrangement(plan.base, plan.batch);
  if ('code' in applied) return undefined;
  const after = applied.candidate;
  const zoneIds = new Set([...additionalZoneIds, ...plan.zones.map(({ after }) => after.id)]);
  const involvedGroups = (state: BoardState) =>
    (state.zoneGroups ?? []).filter((group) => group.zoneIds.some((id) => zoneIds.has(id)));
  const currentGroups = new Map(involvedGroups(board).map((group) => [group.id, group]));
  const expectedGroups = involvedGroups(after);
  if (
    currentGroups.size !== expectedGroups.length ||
    expectedGroups.some((group) => {
      const current = currentGroups.get(group.id);
      return (
        !current ||
        current.zoneIds.length !== group.zoneIds.length ||
        group.zoneIds.some((id) => !current.zoneIds.includes(id))
      );
    })
  )
    return undefined;
  const movedIds = new Set(plan.batch.moves.map(({ nodeId }) => nodeId));
  const relevant = (node: CanvasNode) => movedIds.has(node.id) || zoneIds.has(node.zoneId ?? '');
  const currentNodes = new Map(board.nodes.filter(relevant).map((node) => [node.id, node]));
  const expected = after.nodes.filter(relevant);
  if (
    expected.length !== currentNodes.size ||
    expected.some((node) => {
      const current = currentNodes.get(node.id);
      return current?.zoneId !== node.zoneId || !sameRect(current, node);
    })
  )
    return undefined;

  const currentZones = new Map(board.zones.map((zone) => [zone.id, zone]));
  if (
    after.zones.some(
      (zone) =>
        zoneIds.has(zone.id) &&
        (!sameRect(currentZones.get(zone.id), zone) ||
          currentZones.get(zone.id)?.title !== zone.title),
    )
  )
    return undefined;

  const restore = plan.base.nodes.filter(({ id }) => movedIds.has(id));
  const restoredAreas = [...plan.zones.map(({ before }) => before), ...restore];
  const oldZones = new Map(plan.base.zones.map((zone) => [zone.id, zone]));
  const oldNodes = new Map(plan.base.nodes.map((node) => [node.id, node]));
  const overlapsRestoredArea = (rect: Rect) =>
    restoredAreas.some(
      (area) =>
        Math.min(right(area), right(rect)) > Math.max(area.x, rect.x) &&
        Math.min(bottom(area), bottom(rect)) > Math.max(area.y, rect.y),
    );
  if (
    board.zones.some(
      (zone) =>
        !zoneIds.has(zone.id) &&
        !sameRect(oldZones.get(zone.id), zone) &&
        overlapsRestoredArea(zone),
    ) ||
    board.nodes.some(
      (node) =>
        !relevant(node) && !sameRect(oldNodes.get(node.id), node) && overlapsRestoredArea(node),
    )
  )
    return undefined;

  return {
    expectedRevision: board.revision,
    zoneOps: plan.zones.map(({ before }) => ({ op: 'upsert', zone: before })),
    moves: restore.map(({ id, x, y, zoneId }) => ({ nodeId: id, x, y, zoneId })),
  };
}
