import { isDeepStrictEqual } from 'node:util';
import type { BoardState } from '@atlasdesk/shared';

export function regionActivity(before: BoardState, after: BoardState, updatedAt: string) {
  if (!before.regionActivity && !after.zones.length && !after.zoneGroups?.length) return;
  const changedZones = new Set<string>();
  if (before.nodes !== after.nodes) {
    const previous = new Map(before.nodes.map((node) => [node.id, node]));
    for (const node of after.nodes) {
      const old = previous.get(node.id);
      previous.delete(node.id);
      if (old === node || (old && isDeepStrictEqual(old, node))) continue;
      if (old?.zoneId) changedZones.add(old.zoneId);
      if (node.zoneId) changedZones.add(node.zoneId);
    }
    for (const { zoneId } of previous.values()) if (zoneId) changedZones.add(zoneId);
  }

  function timestamps<T extends { id: string }>(
    previous: readonly T[],
    current: readonly T[],
    stored: Record<string, string> | undefined,
    changed?: ReadonlySet<string>,
  ) {
    const byId = new Map(previous.map((item) => [item.id, item]));
    const times: Record<string, string> = {};
    for (const item of current) {
      const oldTime = stored?.[item.id];
      if (changed?.has(item.id) || !isDeepStrictEqual(byId.get(item.id), item))
        times[item.id] = updatedAt;
      else if (oldTime) times[item.id] = oldTime;
    }
    return times;
  }

  const zones = timestamps(before.zones, after.zones, before.regionActivity?.zones, changedZones);
  const groups = timestamps(
    before.zoneGroups ?? [],
    after.zoneGroups ?? [],
    before.regionActivity?.groups,
  );
  if (Object.keys(zones).length || Object.keys(groups).length) return { zones, groups };
}
