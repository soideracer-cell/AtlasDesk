import { isDeepStrictEqual } from 'node:util';
import type { BoardState } from '@atlasdesk/shared';

type Change = {
  revision: number;
  type: 'node' | 'zone' | 'group';
  id: string;
  op: 'added' | 'updated' | 'deleted';
};
type Scope = readonly (string | null)[];
type ScopedChange = { change: Change; before?: Scope; after?: Scope };

// Only committed IDs, never board snapshots, filenames or note contents.
export class ChangeLog {
  private readonly entries: { revision: number; changes: ScopedChange[] }[] = [];

  record(before: BoardState, after: BoardState) {
    const revision = after.revision;
    const changes: ScopedChange[] = [];
    function diff<T extends { id: string }>(
      type: Change['type'],
      previous: readonly T[],
      current: readonly T[],
      scope: (item: T) => Scope,
    ) {
      const remaining = new Map(previous.map((item) => [item.id, item]));
      for (const item of current) {
        const old = remaining.get(item.id);
        remaining.delete(item.id);
        if (old === item || (old && isDeepStrictEqual(old, item))) continue;
        changes.push({
          change: { revision, type, id: item.id, op: old ? 'updated' : 'added' },
          before: old && scope(old),
          after: scope(item),
        });
      }
      for (const [id, item] of remaining)
        changes.push({ change: { revision, type, id, op: 'deleted' }, before: scope(item) });
    }
    diff('node', before.nodes, after.nodes, ({ zoneId }) => [zoneId]);
    diff('zone', before.zones, after.zones, ({ id }) => [id]);
    diff('group', before.zoneGroups ?? [], after.zoneGroups ?? [], ({ zoneIds }) => zoneIds);
    this.entries.push({ revision, changes });
    if (this.entries.length > 64) this.entries.shift();
  }

  since(since: number, current: number, visible?: (zone: string | null) => boolean) {
    const earliestRevision = this.entries.length ? this.entries[0]!.revision - 1 : current;
    if (since < earliestRevision || (since < current && this.entries.at(-1)?.revision !== current))
      return undefined;
    return this.entries
      .filter((entry) => entry.revision > since)
      .flatMap((entry) =>
        entry.changes.flatMap(({ change, before, after }): Change[] => {
          if (!visible) return [change];
          const wasVisible = before?.every(visible);
          const isVisible = after?.every(visible);
          if (!wasVisible && !isVisible) return [];
          return [{ ...change, op: wasVisible ? (isVisible ? 'updated' : 'deleted') : 'added' }];
        }),
      );
  }
}
