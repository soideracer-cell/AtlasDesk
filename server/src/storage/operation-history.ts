import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import {
  BoardState,
  HistoryAction,
  Id,
  MAX_HISTORY_ENTRIES,
  OperationHistoryItem,
  Revision,
  type HistorySource,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, type DiskOperations } from './atomic-write.js';
import { HistoryPatch, type HistoryPatch as Patch } from './history-patch.js';
import { checkedFile, hasCode } from './paths.js';

const filename = 'operation-history.json';
const retainedBytes = 2 * 1024 * 1024;
const maxJournalBytes = 2 * retainedBytes + 4096;
const Entry = OperationHistoryItem.extend({ patch: HistoryPatch });
const Change = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('append'), entry: Entry }),
  z.strictObject({ type: z.literal('reverse'), id: Id, action: HistoryAction, revision: Revision }),
]);
export type HistoryChange = z.infer<typeof Change>;
const Journal = z.strictObject({
  boardId: Id,
  entries: z.array(Entry).max(MAX_HISTORY_ENTRIES),
  pending: z
    .strictObject({
      revision: Revision,
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      change: Change,
    })
    .optional(),
});
type Entry = z.infer<typeof Entry>;

export function boardManifestDigest(board: BoardState) {
  return createHash('sha256')
    .update(JSON.stringify(BoardState.parse(board)))
    .digest('hex');
}

function apply(entries: readonly Entry[], change: HistoryChange): Entry[] {
  if (change.type === 'reverse') {
    const { revision, id, action } = change;
    return entries.map((entry) =>
      entry.id === id
        ? { ...entry, lastRevision: revision, state: action === 'undo' ? 'undone' : 'applied' }
        : entry,
    );
  }
  const retained = [...entries, change.entry].slice(-MAX_HISTORY_ENTRIES);
  let bytes = Buffer.byteLength(JSON.stringify(retained));
  while (bytes > retainedBytes && retained.length > 1) {
    bytes -= Buffer.byteLength(JSON.stringify(retained.shift())) + 1;
  }
  return retained;
}

export function appendHistory(
  patch: Patch,
  source: HistorySource,
  revision: number,
): HistoryChange {
  return {
    type: 'append',
    entry: {
      id: randomUUID(),
      source,
      kind: patch.kind,
      createdAt: new Date().toISOString(),
      revision,
      lastRevision: revision,
      state: 'applied',
      nodes:
        patch.kind === 'tags'
          ? patch.count
          : patch.kind === 'layout'
            ? patch.nodes.length
            : 'cards' in patch
              ? patch.cards.length
              : 1,
      zones: patch.kind === 'layout' ? patch.zones.length : 0,
      groups: patch.kind === 'layout' ? patch.groups.length : 0,
      patch,
    },
  };
}

export class OperationHistory {
  private constructor(
    private readonly root: string,
    private readonly disk: DiskOperations,
    private entries: Entry[],
    private pending: boolean,
    readonly available: boolean,
  ) {}

  static async open(root: string, board: BoardState, disk: DiskOperations) {
    try {
      const path = await checkedFile(root, root, filename);
      const handle = await open(path, 'r');
      try {
        if ((await handle.stat()).size > maxJournalBytes)
          throw new Error('History exceeds its limit');
        const { boardId, entries, pending } = Journal.parse(
          JSON.parse(await handle.readFile('utf8')),
        );
        if (boardId !== board.boardId) throw new Error('History belongs to another board');
        const committed = entries.filter(({ lastRevision }) => lastRevision <= board.revision);
        const recovered =
          pending?.revision === board.revision && pending.digest === boardManifestDigest(board)
            ? apply(committed, pending.change)
            : committed;
        return new OperationHistory(root, disk, recovered, !!pending, true);
      } finally {
        await handle.close();
      }
    } catch (error) {
      return new OperationHistory(root, disk, [], false, hasCode(error, 'ENOENT'));
    }
  }

  // Time filters refer to recorded operations, not inferred file modification dates.
  activeSince(date: string) {
    const ids = new Set<string>();
    for (const { createdAt, patch } of this.entries) {
      if (createdAt.slice(0, 10) < date) continue;
      if (patch.kind === 'layout') {
        for (const item of [...patch.nodes, ...patch.zones]) ids.add(item.id);
      } else if (patch.kind === 'tags') {
        for (const { before, after } of patch.tags) {
          const a = new Set(before?.value.nodeIds),
            b = new Set(after?.value.nodeIds);
          for (const id of a) if (!b.has(id)) ids.add(id);
          for (const id of b) if (!a.has(id)) ids.add(id);
        }
      } else if ('cards' in patch) {
        for (const card of patch.cards) ids.add(card.id);
      } else ids.add(patch.id);
    }
    return ids;
  }

  list() {
    return [...this.entries].reverse().map((entry) =>
      OperationHistoryItem.parse({
        id: entry.id,
        source: entry.source,
        kind: entry.kind,
        createdAt: entry.createdAt,
        revision: entry.revision,
        lastRevision: entry.lastRevision,
        state: entry.state,
        nodes: entry.nodes,
        zones: entry.zones,
        groups: entry.groups,
      }),
    );
  }

  select(action: HistoryAction, id: string | undefined, revision: number | undefined) {
    const state = action === 'undo' ? 'applied' : 'undone';
    return this.entries.reduce<Entry | undefined>((latest, entry) => {
      if (
        entry.state !== state ||
        (id !== undefined && id !== entry.id) ||
        (revision !== undefined && revision !== entry.revision)
      )
        return latest;
      return !latest || entry.lastRevision > latest.lastRevision ? entry : latest;
    }, undefined);
  }

  async stage(next: BoardState, change?: HistoryChange) {
    if (!this.available || (!change && !this.pending)) return;
    // Retain the settled state until the primary manifest publishes the exact staged revision.
    const pending = change
      ? { revision: next.revision, digest: boardManifestDigest(next), change }
      : undefined;
    const text = JSON.stringify({ boardId: next.boardId, entries: this.entries, pending });
    if (Buffer.byteLength(text) > maxJournalBytes) throw new Error('History exceeds its limit');
    const path = await checkedFile(this.root, this.root, filename, true);
    this.pending = true;
    await atomicWrite(path, text, this.disk);
    this.pending = !!change;
  }

  publish(change?: HistoryChange) {
    if (this.available && change) this.entries = apply(this.entries, change);
  }

  async forgetCard(board: BoardState, id: string) {
    if (!this.available) throw new Error('Operation history is unavailable');
    const retained = this.entries.filter(({ patch }) => {
      if ('cards' in patch) return !patch.cards.some((card) => card.id === id);
      if (patch.kind === 'tags')
        return !patch.tags.some(
          (t) => t.before?.value.nodeIds.includes(id) || t.after?.value.nodeIds.includes(id),
        );
      return patch.kind === 'layout' || patch.id !== id;
    });
    if (retained.length === this.entries.length && !this.pending) return;
    this.entries = retained;
    this.pending = true;
    await this.stage(board);
  }
}
