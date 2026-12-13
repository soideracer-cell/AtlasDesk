import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanvasNode,
  Id,
  MarkdownNode,
  MAX_BOARD_BYTES,
  MAX_NODES,
  Revision,
  Zone,
  intersects,
  type BoardState,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, type DiskOperations } from './atomic-write.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const folder = 'transfer-undo';
const Position = MarkdownNode.pick({
  id: true,
  x: true,
  y: true,
  width: true,
  height: true,
  zoneId: true,
});
const Snapshot = z.strictObject({
  boardId: Id,
  revision: Revision,
  nodes: z.array(CanvasNode).min(1).max(MAX_NODES),
  zones: z.array(Zone),
  positions: z.array(Position).max(MAX_NODES),
  shifted: z.array(Position).max(MAX_NODES),
});
type Snapshot = z.infer<typeof Snapshot>;

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function transferNodeDigest(nodes: readonly CanvasNode[]) {
  const sorted = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  return digest(JSON.stringify(sorted.map((node) => CanvasNode.parse(node))));
}

function position({ id, x, y, width, height, zoneId }: CanvasNode) {
  return { id, x, y, width, height, zoneId };
}

function samePosition(a: ReturnType<typeof position>, b: ReturnType<typeof position>) {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.zoneId === b.zoneId
  );
}

export function captureMoveUndo(
  board: BoardState,
  remaining: CanvasNode[],
  ids: readonly string[],
): Snapshot {
  const selected = new Set(ids);
  const after = new Map(remaining.map((node) => [node.id, node]));
  const nodes = board.nodes.filter(({ id }) => selected.has(id));
  const shifted = board.nodes.flatMap((node) => {
    const next = after.get(node.id);
    return next && !samePosition(node, next) ? [position(next)] : [];
  });
  const zoneIds = new Set([
    ...nodes.map(({ zoneId }) => zoneId),
    ...shifted.map(({ zoneId }) => zoneId),
  ]);
  return {
    boardId: board.boardId,
    revision: board.revision,
    nodes,
    positions: board.nodes.map(position),
    shifted,
    zones: board.zones.filter(({ id }) => zoneIds.has(id)),
  };
}

export async function saveMoveUndo(
  root: string,
  id: string,
  snapshot: Snapshot,
  disk: DiskOperations,
) {
  await mkdir(join(root, folder), { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, 'EEXIST')) throw error;
  });
  const directory = await checkedDirectory(root, folder);
  const path = await checkedFile(directory, directory, `${id}.json`, true);
  const text = JSON.stringify(Snapshot.parse(snapshot));
  if (Buffer.byteLength(text) > MAX_BOARD_BYTES)
    throw new Error('Undo snapshot exceeds its size limit');
  await atomicWrite(path, text, disk);
  return digest(text);
}

export async function loadMoveUndo(root: string, id: string, expected: string) {
  const directory = await checkedDirectory(root, folder);
  const path = await checkedFile(directory, directory, `${id}.json`);
  if ((await lstat(path)).size > MAX_BOARD_BYTES)
    throw new Error('Undo snapshot exceeds its size limit');
  const text = await readFile(path, 'utf8');
  if (digest(text) !== expected) throw new Error('Undo snapshot digest mismatch');
  return Snapshot.parse(JSON.parse(text));
}

export function restoreMoveNodes(board: BoardState, original: Snapshot, restoredZone?: Zone) {
  const byId = new Map(board.nodes.map((node) => [node.id, node]));
  if (
    board.nodes.length + original.nodes.length > MAX_NODES ||
    original.nodes.some(({ id }) => byId.has(id))
  )
    return;
  if (
    original.zones.some((zone) => {
      const current = board.zones.find(({ id }) => id === zone.id);
      return (
        !current ||
        current.x !== zone.x ||
        current.y !== zone.y ||
        current.width !== zone.width ||
        current.height !== zone.height
      );
    })
  )
    return;

  const originalPositions = new Map(original.positions.map((entry) => [entry.id, entry]));
  const restored = new Map(original.nodes.map((node) => [node.id, node]));
  for (const after of original.shifted) {
    const before = originalPositions.get(after.id);
    const current = byId.get(after.id);
    if (!before || !current || !samePosition(current, after)) return;
    restored.set(before.id, { ...current, x: before.x, y: before.y });
  }
  const newObstacles = board.nodes.filter((node) => {
    if (restored.has(node.id)) return false;
    const before = originalPositions.get(node.id);
    return !before || !samePosition(node, before);
  });
  if (restoredZone && newObstacles.some((node) => intersects(restoredZone, node))) return;
  for (const node of restored.values()) {
    if (newObstacles.some((other) => intersects(node, other))) return;
    byId.set(node.id, node);
  }
  // Restore the drawing order of existing cards while retaining later additions.
  const ordered = original.positions.flatMap(({ id }) => {
    const node = byId.get(id);
    byId.delete(id);
    return node ? [node] : [];
  });
  return [...ordered, ...byId.values()];
}
