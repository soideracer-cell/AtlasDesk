import { randomUUID } from 'node:crypto';
import {
  applyArrangement,
  Axis,
  GRID_SIZE,
  Id,
  loadBoardArrangement,
  MAX_AXIS,
  MAX_BOX_SIZE,
  MAX_ZONES,
  Revision,
  Zone,
  type BoardState,
  type Rect,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { BoardError, type BoardStore } from '../storage/board-store.js';
import { Cursor, pageStart, pageWindow } from './board-reads.js';

const point = z.strictObject({ x: Axis, y: Axis });
export const SpaceInput = z.strictObject({
  width: Zone.shape.width.default(800),
  height: Zone.shape.height.default(600),
  near: point.optional(),
  gap: z.number().min(0).max(MAX_BOX_SIZE).default(GRID_SIZE),
});
export const CreateInput = SpaceInput.extend({
  expectedRevision: Revision,
  title: Zone.shape.title,
  color: Zone.shape.color,
});
export const MoveInput = z
  .strictObject({
    expectedRevision: Revision,
    zoneId: Id,
    to: point.optional(),
    by: z.strictObject({ dx: z.number(), dy: z.number() }).optional(),
    wholeGroup: z.boolean().optional(),
    allowOverlap: z.boolean().optional(),
  })
  .refine(({ to, by }) => Boolean(to) !== Boolean(by), 'Specify either to or by');
export const ArrangeInput = z.strictObject({
  expectedRevision: Revision,
  mode: z.enum(['compact', 'spacious']).default('compact'),
  lockedZoneIds: z.array(Id).max(MAX_ZONES).default([]),
  dryRun: z.boolean().optional(),
});
const paging = { cursor: Cursor.optional(), limit: z.int().min(1).max(100).default(20) };
export const OverlapInput = z.strictObject({ ...paging, zoneId: Id.optional() });
export const ChangesInput = z.strictObject({ ...paging, since: Revision });

function overlaps(a: Rect, b: Rect) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

// Test the preferred row and the rows immediately above/below each obstacle.
// Sweeping each row in both directions avoids iterating over empty world pixels.
export function findSpace(
  board: BoardState,
  { width, height, near, gap }: z.infer<typeof SpaceInput>,
) {
  const obstacles = [...board.zones, ...board.nodes].sort((a, b) => a.x - b.x);
  const x = Math.min(near?.x ?? 0, MAX_AXIS - width);
  const y = Math.min(near?.y ?? 0, MAX_AXIS - height);
  const rows = new Set([y, -MAX_AXIS, MAX_AXIS - height]);
  for (const box of obstacles) {
    rows.add(Math.floor(box.y - height - gap));
    rows.add(Math.ceil(box.y + box.height + gap));
  }
  let best: Rect | undefined;
  let distance = Infinity;
  for (const top of [...rows].sort((a, b) => Math.abs(a - y) - Math.abs(b - y))) {
    if (Math.abs(top - y) >= distance) break;
    if (top < -MAX_AXIS || top + height > MAX_AXIS) continue;
    let right = x;
    let left = x;
    const blockers = obstacles.filter(
      (box) => top < box.y + box.height + gap && top + height + gap > box.y,
    );
    for (const box of blockers) {
      if (right + width + gap <= box.x) break;
      if (right < box.x + box.width + gap) right = Math.ceil(box.x + box.width + gap);
    }
    for (let i = blockers.length - 1; i >= 0; i--) {
      const box = blockers[i]!;
      if (left < box.x + box.width + gap && left + width + gap > box.x)
        left = Math.floor(box.x - width - gap);
    }
    for (const candidate of [right, left]) {
      if (candidate < -MAX_AXIS || candidate + width > MAX_AXIS) continue;
      const d = Math.hypot(candidate - x, top - y);
      if (d < distance) {
        best = { x: candidate, y: top, width, height };
        distance = d;
      }
    }
  }
  if (!best) throw new BoardError('ZONE_NO_SPACE', 'No free space within board limits');
  return { revision: board.revision, ...best };
}

export async function createZone(store: BoardStore, args: z.infer<typeof CreateInput>) {
  let zone: Zone;
  const receipt = await store.arrangeAtRevision(
    args.expectedRevision,
    (board) => {
      const { x, y, width, height } = findSpace(board, args);
      zone = {
        id: randomUUID(),
        title: args.title,
        x,
        y,
        width,
        height,
        ...(args.color && { color: args.color }),
      };
      return applyArrangement(board, {
        expectedRevision: board.revision,
        zoneOps: [{ op: 'upsert', zone }],
        moves: [],
      });
    },
    'agent',
  );
  return { ...receipt, zone: zone! };
}

export async function moveZone(store: BoardStore, args: z.infer<typeof MoveInput>) {
  let movedZones = 0,
    movedNodes = 0;
  const receipt = await store.arrangeAtRevision(
    args.expectedRevision,
    (board, locked) => {
      const source = board.zones.find((z) => z.id === args.zoneId);
      if (!source) throw new BoardError('NOT_FOUND', 'Zone not found');
      const group = board.zoneGroups?.find((g) => g.zoneIds.includes(source.id));
      if (group && !args.wholeGroup)
        throw new BoardError(
          'ZONE_GROUP_CONFLICT',
          'Grouped zone. Set wholeGroup:true to move all group members.',
        );
      const ids = new Set(group?.zoneIds ?? [source.id]);
      const dx = args.by?.dx ?? args.to!.x - source.x;
      const dy = args.by?.dy ?? args.to!.y - source.y;
      if (dx === 0 && dy === 0) return { candidate: board };
      if ([...ids].some((id) => locked.has(id)))
        throw new BoardError('REGION_LOCKED', 'A locked region prevents this layout change');
      const zones = board.zones.filter((z) => ids.has(z.id));
      const cards = board.nodes.filter((n) => n.zoneId !== null && ids.has(n.zoneId));
      const outside: Rect[] = [
        ...board.zones.filter((z) => !ids.has(z.id)),
        ...board.nodes.filter((n) => n.zoneId === null || !ids.has(n.zoneId)),
      ];
      function translate<T extends Rect>(box: T) {
        const next = { ...box, x: box.x + dx, y: box.y + dy };
        if (
          next.x < -MAX_AXIS ||
          next.y < -MAX_AXIS ||
          next.x + box.width > MAX_AXIS ||
          next.y + box.height > MAX_AXIS
        )
          throw new BoardError('VALIDATION_ERROR', 'Move exceeds board bounds');
        if (!args.allowOverlap && outside.some((other) => overlaps(next, other)))
          throw new BoardError('ZONE_NO_SPACE', 'Target overlaps another card or zone');
        return next;
      }
      movedZones = zones.length;
      movedNodes = cards.length;
      return applyArrangement(board, {
        expectedRevision: board.revision,
        zoneOps: zones.map((z) => ({ op: 'upsert', zone: translate(z) })),
        moves: cards.map((card) => {
          const { id: nodeId, x, y } = translate(card);
          return { nodeId, x, y };
        }),
      });
    },
    'agent',
  );
  return { ...receipt, movedZones, movedNodes };
}

export async function arrangeBoard(store: BoardStore, args: z.infer<typeof ArrangeInput>) {
  const { planBoardArrangement } = await loadBoardArrangement();
  let zoneCount = 0,
    nodeCount = 0;
  const plan = (board: BoardState, locked: ReadonlySet<string>) => {
    if (args.lockedZoneIds.some((id) => !board.zones.some((z) => z.id === id)))
      throw new BoardError('NOT_FOUND', 'Unknown locked zone');
    const result = planBoardArrangement(board, args.mode, new Set(args.lockedZoneIds), locked);
    if (result.kind === 'no-space')
      throw new BoardError('ZONE_NO_SPACE', 'Board layout exceeds world limits');
    if (result.kind !== 'ready') return { candidate: board };
    const { batch } = result.plan;
    zoneCount = batch.zoneOps.length;
    nodeCount = batch.moves.length;
    return applyArrangement(board, batch);
  };
  const receipt = await store.arrangeAtRevision(
    args.expectedRevision,
    (board, locked) => {
      const planned = plan(board, locked);
      return args.dryRun && !('code' in planned) ? { candidate: board } : planned;
    },
    'agent',
  );
  return { ...receipt, dryRun: args.dryRun ?? false, zoneCount, nodeCount };
}

export function checkOverlap(
  board: BoardState,
  { zoneId, cursor, limit }: z.infer<typeof OverlapInput>,
) {
  if (zoneId && !board.zones.some((z) => z.id === zoneId))
    throw new BoardError('NOT_FOUND', 'Zone not found');
  const { start, token } = pageStart(board, cursor, ['check_overlap', zoneId]);
  const boxes = [...board.zones, ...board.nodes].sort((a, b) => a.x - b.x);
  const items: { a: string; b: string; pair: string }[] = [];
  let total = 0;
  for (const [index, a] of boxes.entries()) {
    const aZone = 'zoneId' in a ? a.zoneId : a.id;
    for (let j = index + 1; j < boxes.length; j++) {
      const b = boxes[j]!;
      if (b.x >= a.x + a.width) break;
      const bZone = 'zoneId' in b ? b.zoneId : b.id;
      if (zoneId && aZone !== zoneId && bZone !== zoneId) continue;
      if (aZone === bZone && (!('zoneId' in a) || !('zoneId' in b))) continue;
      if (!overlaps(a, b)) continue;
      if (total++ < start || items.length >= limit) continue;
      items.push({
        a: a.id,
        b: b.id,
        pair: ('zoneId' in a ? 'node' : 'zone') + '-' + ('zoneId' in b ? 'node' : 'zone'),
      });
    }
  }
  if (cursor && start >= total) throw new BoardError('VALIDATION_ERROR', 'Invalid overlap offset');
  return {
    revision: board.revision,
    total,
    items,
    nextCursor: start + limit < total ? token(start + limit) : null,
  };
}

export function changesSince(
  store: BoardStore,
  { since, cursor, limit }: z.infer<typeof ChangesInput>,
) {
  const board = store.read();
  const changes = store.changesSince(since);
  if (!changes) return { revision: board.revision, historyAvailable: false, nextCursor: null };
  const { start, end, nextCursor } = pageWindow(board, changes.length, limit, cursor, [
    'changes_since',
    since,
  ]);
  return {
    revision: board.revision,
    historyAvailable: true,
    total: changes.length,
    items: changes.slice(start, end),
    nextCursor,
  };
}
