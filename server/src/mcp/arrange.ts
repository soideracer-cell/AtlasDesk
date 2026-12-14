import {
  appendPositionInZone,
  applyArrangement,
  BatchArrangeRequest,
  compactZone,
  Id,
  MAX_AXIS,
  MAX_BOX_SIZE,
  MAX_NODES,
  NodeMove,
  Revision,
  ZONE_CONTENT_INSET,
  type BoardState,
  type CanvasNode,
  type Zone,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { BoardError } from '../storage/board-store.js';

const zonePlacement = z.strictObject({ nodeId: Id, placeInZone: Id });
export const AgentArrangeInput = z
  .strictObject({
    expectedRevision: Revision,
    zoneOps: BatchArrangeRequest.shape.zoneOps.default([]),
    moves: z
      .array(z.union([NodeMove, zonePlacement]))
      .max(MAX_NODES)
      .default([])
      .refine(
        (moves) => new Set(moves.map(({ nodeId }) => nodeId)).size === moves.length,
        'Duplicate node move',
      ),
    layout: z.literal('grid').optional(),
    zoneId: Id.optional(),
  })
  .refine(({ layout, zoneId }) => Boolean(layout) === Boolean(zoneId), 'Grid layout needs a zoneId')
  .refine(
    ({ zoneOps, moves, layout }) => zoneOps.length + moves.length > 0 || layout !== undefined,
    'Empty arrangement',
  );

type AgentArrange = z.infer<typeof AgentArrangeInput>;

function roomFor(zone: Zone, width: number): Zone {
  const expanded = Math.max(zone.width, width + 2 * ZONE_CONTENT_INSET);
  if (expanded > MAX_BOX_SIZE || expanded > Math.max(zone.width, MAX_AXIS - zone.x))
    throw new BoardError('ZONE_NO_SPACE', 'The card does not fit within the board limits');
  return { ...zone, width: expanded };
}

function heightFor(zone: Zone, bottom: number) {
  return Math.max(zone.height, bottom + ZONE_CONTENT_INSET - zone.y);
}

function extendBelow(zone: Zone) {
  return { ...zone, height: Math.min(MAX_BOX_SIZE, MAX_AXIS - zone.y) };
}

function place(zone: Zone, card: CanvasNode, otherCards: CanvasNode[]) {
  const wide = roomFor(zone, card.width);
  const position =
    appendPositionInZone(wide, otherCards, card) ??
    appendPositionInZone(extendBelow(wide), otherCards, card);
  if (!position) throw new BoardError('ZONE_NO_SPACE', 'The zone has no free position');
  return { position, next: { ...wide, height: heightFor(zone, position.y + card.height) } };
}

export function planAgentArrangement(
  board: BoardState,
  args: AgentArrange,
  locked: ReadonlySet<string>,
): ReturnType<typeof applyArrangement> & { beforeAutomaticGrowth?: readonly Zone[] } {
  const { expectedRevision, zoneOps, moves, zoneId: gridZone } = args;
  const placements = moves.filter((move) => 'placeInZone' in move);
  const explicit = moves.filter((move) => 'x' in move);
  if (
    board.zones.some(
      ({ id }) =>
        locked.has(id) &&
        (id === gridZone || placements.some(({ placeInZone }) => placeInZone === id)),
    )
  )
    throw new BoardError('REGION_LOCKED', 'A locked region prevents this layout change');
  if (!placements.length && gridZone === undefined)
    return applyArrangement(board, { expectedRevision, zoneOps, moves: explicit });

  const originalNodes = new Map(board.nodes.map((node) => [node.id, node]));
  const pending = new Set(placements.map(({ nodeId }) => nodeId));
  const stagingMoves = placements.map(({ nodeId }) => {
    const card = originalNodes.get(nodeId);
    if (!card) throw new BoardError('NOT_FOUND', 'Node to place not found');
    return { nodeId, x: card.x, y: card.y, zoneId: null };
  });
  const staged = applyArrangement(board, {
    expectedRevision,
    zoneOps,
    moves: [...explicit, ...stagingMoves],
  });
  if ('code' in staged) return staged;
  const nodes = new Map(staged.candidate.nodes.map((node) => [node.id, node]));
  const zones = new Map(staged.candidate.zones.map((zone) => [zone.id, zone]));
  function target(id: string) {
    const zone = zones.get(id);
    if (!zone) throw new BoardError('NOT_FOUND', 'Target zone not found');
    return zone;
  }

  for (const { nodeId, placeInZone } of placements) {
    const card = nodes.get(nodeId)!;
    const { position, next } = place(
      target(placeInZone),
      card,
      [...nodes.values()].filter(({ id }) => !pending.has(id)),
    );
    nodes.set(nodeId, { ...card, ...position, zoneId: placeInZone });
    zones.set(placeInZone, next);
    pending.delete(nodeId);
  }
  if (gridZone !== undefined) {
    const zone = target(gridZone);
    const cards = [...nodes.values()];
    const widest = Math.max(
      0,
      ...cards.filter(({ zoneId }) => zoneId === gridZone).map(({ width }) => width),
    );
    const wide = widest ? roomFor(zone, widest) : zone;
    const initial = compactZone(wide, cards);
    const layout = initial.kind === 'too-small' ? compactZone(extendBelow(wide), cards) : initial;
    if (layout.kind !== 'ready')
      throw new BoardError(
        'ZONE_NO_SPACE',
        'Grid cannot fit without overlapping other cards or exceeding the board limits',
      );
    for (const { nodeId, x, y } of layout.moves) nodes.set(nodeId, { ...nodes.get(nodeId)!, x, y });
    const bottom = Math.max(
      zone.y,
      ...[...nodes.values()]
        .filter(({ zoneId }) => zoneId === gridZone)
        .map(({ y, height }) => y + height),
    );
    zones.set(gridZone, { ...wide, height: heightFor(zone, bottom) });
  }

  const originalZones = new Map(board.zones.map((zone) => [zone.id, zone]));
  const changes: BatchArrangeRequest['zoneOps'] = zoneOps.filter((op) => op.op === 'delete');
  for (const zone of zones.values()) {
    if (zone !== originalZones.get(zone.id)) changes.push({ op: 'upsert', zone });
  }
  const finalMoves = [...nodes.values()]
    .filter((node) => node !== originalNodes.get(node.id))
    .map(({ id: nodeId, x, y, zoneId }) => ({ nodeId, x, y, zoneId }));
  const result = applyArrangement(board, { expectedRevision, zoneOps: changes, moves: finalMoves });
  // Compare only automatic growth, not the explicit geometry supplied in zoneOps.
  return 'code' in result ? result : { ...result, beforeAutomaticGrowth: staged.candidate.zones };
}
