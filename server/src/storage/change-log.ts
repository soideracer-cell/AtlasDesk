import { isDeepStrictEqual } from 'node:util';
import type { BoardState } from '@atlasdesk/shared';

type Change = {
  revision: number;
  type: 'node' | 'zone' | 'group';
  id: string;
  op: 'added' | 'updated' | 'deleted';
};

// Only committed IDs, never board snapshots, filenames or note contents.
export class ChangeLog {
  private readonly entries: { revision: number; changes: Change[] }[] = [];

  record(before: BoardState, after: BoardState) {
    const revision = after.revision;
    const changes: Change[] = [];
    function diff(
      type: Change['type'],
      previous: readonly { id: string }[],
      current: readonly { id: string }[],
    ) {
      const remaining = new Map(previous.map((item) => [item.id, item]));
      for (const item of current) {
        const old = remaining.get(item.id);
        remaining.delete(item.id);
        if (old === item || (old && isDeepStrictEqual(old, item))) continue;
        changes.push({ revision, type, id: item.id, op: old ? 'updated' : 'added' });
      }
      for (const id of remaining.keys()) changes.push({ revision, type, id, op: 'deleted' });
    }
    diff('node', before.nodes, after.nodes);
    diff('zone', before.zones, after.zones);
    diff('group', before.zoneGroups ?? [], after.zoneGroups ?? []);
    this.entries.push({ revision, changes });
    if (this.entries.length > 64) this.entries.shift();
  }

  since(since: number, current: number) {
    const earliestRevision = this.entries.length ? this.entries[0]!.revision - 1 : current;
    if (since < earliestRevision || (since < current && this.entries.at(-1)?.revision !== current))
      return undefined;
    return this.entries.filter((entry) => entry.revision > since).flatMap((entry) => entry.changes);
  }
}
