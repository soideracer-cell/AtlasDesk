import {
  lockedZoneIds,
  type BoardState,
  type CanvasNode,
  type NodeMove,
  type Zone,
  type ZoneGroup,
} from './board.js';
import { enclosingRect, GRID_SIZE, MAX_AXIS, type Rect } from './geometry.js';
import { type LayoutPlan, type ZoneChange } from './layout-plan.js';

export { undoLayout } from './layout-plan.js';
export type BoardLayoutMode = 'compact' | 'spacious';

type Unit =
  | { kind: 'zones'; zones: Zone[]; cards: CanvasNode[]; bounds: Rect; group?: ZoneGroup }
  | { kind: 'card'; card: CanvasNode; bounds: Rect };

export interface BoardArrangementPlan extends LayoutPlan {
  locked: { id: string; title: string; bounds: Rect; persistent?: true }[];
  groups: { group: ZoneGroup; before: Rect; after: Rect }[];
  loose: { id: string; before: Rect; after: Rect }[];
}

type Result = { kind: 'ready'; plan: BoardArrangementPlan } | { kind: 'unchanged' | 'no-space' };

const bottom = (rect: Rect) => rect.y + rect.height;
const right = (rect: Rect) => rect.x + rect.width;
const canvasSpan = 2 * MAX_AXIS;

function pack(
  units: readonly Unit[],
  obstacles: readonly Rect[],
  gap: number,
  left: number,
  top: number,
  width: number,
) {
  const limit = left + width;
  const positions: Rect[] = [];
  let x = left;
  let y = top;
  let rowHeight = 0;
  for (const { bounds: size } of units) {
    let placed = false;
    while (y + size.height <= MAX_AXIS) {
      let candidateX = x;
      let nextClearRow = Infinity;
      for (const obstacle of obstacles) {
        if (
          y + size.height <= obstacle.y - gap ||
          y >= bottom(obstacle) + gap ||
          right(obstacle) + gap <= candidateX
        )
          continue;
        if (candidateX + size.width <= obstacle.x - gap) break;
        candidateX = right(obstacle) + gap;
        nextClearRow = Math.min(nextClearRow, bottom(obstacle) + gap);
        if (candidateX + size.width > limit) break;
      }
      if (candidateX + size.width <= limit) {
        positions.push({ ...size, x: candidateX, y });
        rowHeight = Math.max(rowHeight, size.height);
        x = candidateX + size.width + gap;
        placed = true;
        break;
      }
      // Wrap completed rows; skip a row-wide obstacle if the new row was empty.
      y = rowHeight > 0 ? y + rowHeight + gap : nextClearRow;
      rowHeight = 0;
      x = left;
    }
    if (!placed) return undefined;
  }
  return positions;
}

export function planBoardArrangement(
  board: BoardState,
  mode: BoardLayoutMode,
  temporaryLocks: ReadonlySet<string>,
  persistentLocks: ReadonlySet<string> = lockedZoneIds(board),
): Result {
  const locked: BoardArrangementPlan['locked'] = [];
  const units: Unit[] = [];
  const groupedZoneIds = new Set<string>();
  function addZones(zones: Zone[], group?: ZoneGroup) {
    const [first, ...rest] = zones;
    if (!first) return;
    const ids = new Set(zones.map(({ id }) => id));
    const cards = board.nodes.filter(({ zoneId }) => zoneId !== null && ids.has(zoneId));
    const bounds = enclosingRect(first, [...rest, ...cards]);
    const persistent = zones.some(({ id }) => persistentLocks.has(id));
    if (persistent || zones.some(({ id }) => temporaryLocks.has(id))) {
      const { id, title } = group ?? first;
      locked.push({ id, title, bounds, ...(persistent && { persistent: true }) });
    } else units.push({ kind: 'zones', zones, cards, bounds, ...(group && { group }) });
  }
  for (const group of board.zoneGroups ?? []) {
    const ids = new Set(group.zoneIds);
    for (const id of ids) groupedZoneIds.add(id);
    addZones(
      board.zones.filter(({ id }) => ids.has(id)),
      group,
    );
  }
  for (const zone of board.zones) {
    if (!groupedZoneIds.has(zone.id)) addZones([zone]);
  }
  for (const card of board.nodes) {
    if (card.zoneId === null) units.push({ kind: 'card', card, bounds: card });
  }
  if (!units.length) return { kind: 'unchanged' };
  units.sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x);

  const gap = mode === 'spacious' ? GRID_SIZE * 2 : GRID_SIZE;
  const columns = Math.ceil(Math.sqrt(units.length));
  const widest = Math.max(...units.map(({ bounds }) => bounds.width));
  const tallest = Math.max(...units.map(({ bounds }) => bounds.height));
  if (widest > canvasSpan || tallest > canvasSpan) return { kind: 'no-space' };
  const averageWidth = units.reduce((sum, { bounds }) => sum + bounds.width, 0) / units.length;
  const width = Math.min(
    canvasSpan,
    Math.max(widest, Math.ceil((averageWidth + gap) * columns - gap)),
  );
  const approximateHeight = Math.min(
    canvasSpan,
    Math.ceil(units.length / columns) * (tallest + gap) - gap,
  );
  const left = Math.min(Math.min(...units.map(({ bounds }) => bounds.x)), MAX_AXIS - width);
  const top = Math.min(
    Math.min(...units.map(({ bounds }) => bounds.y)),
    MAX_AXIS - approximateHeight,
  );
  const obstacles = locked.map(({ bounds }) => bounds).sort((a, b) => a.x - b.x);
  const positions =
    pack(units, obstacles, gap, left, top, width) ??
    pack(units, obstacles, gap, -MAX_AXIS, -MAX_AXIS, width);
  if (!positions) return { kind: 'no-space' };

  const zones: ZoneChange[] = [];
  const groups: BoardArrangementPlan['groups'] = [];
  const loose: BoardArrangementPlan['loose'] = [];
  const moves: NodeMove[] = [];
  for (const [index, unit] of units.entries()) {
    const target = positions[index]!;
    const dx = target.x - unit.bounds.x;
    const dy = target.y - unit.bounds.y;
    if (dx === 0 && dy === 0) continue;
    if (unit.kind === 'zones') {
      for (const before of unit.zones)
        zones.push({ before, after: { ...before, x: before.x + dx, y: before.y + dy } });
      if (unit.group) groups.push({ group: unit.group, before: unit.bounds, after: target });
      for (const card of unit.cards)
        moves.push({ nodeId: card.id, x: card.x + dx, y: card.y + dy });
    } else {
      loose.push({ id: unit.card.id, before: unit.bounds, after: target });
      moves.push({ nodeId: unit.card.id, x: target.x, y: target.y });
    }
  }
  if (!zones.length && !moves.length) return { kind: 'unchanged' };
  return {
    kind: 'ready',
    plan: {
      base: board,
      zones,
      locked,
      groups,
      loose,
      batch: {
        expectedRevision: board.revision,
        zoneOps: zones.map(({ after }) => ({ op: 'upsert', zone: after })),
        moves,
      },
    },
  };
}
