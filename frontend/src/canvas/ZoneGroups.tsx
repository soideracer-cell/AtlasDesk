import {
  enclosingRect,
  intersects,
  type Point,
  type Rect,
  type Zone,
  type ZoneGroup,
} from '@atlasdesk/shared';
import { zoneMoveKeys } from './arrangement.js';

export function groupFrames(groups: readonly ZoneGroup[], zones: readonly Zone[]) {
  if (groups.length === 0) return [];
  const byId = new Map(zones.map((zone) => [zone.id, zone]));
  return groups.flatMap((group) => {
    const members = group.zoneIds.flatMap((id) => byId.get(id) ?? []);
    const [first, ...rest] = members;
    return first ? [{ group, bounds: enclosingRect(first, rest) }] : [];
  });
}

export function ZoneGroupFrames({
  frames,
  world,
  selectedId,
  select,
  move,
}: {
  frames: ReturnType<typeof groupFrames>;
  world: Rect;
  selectedId?: string;
  select: (id: string) => void;
  move: (group: ZoneGroup, delta: Point) => void;
}) {
  return frames.map(({ group, bounds }) => {
    if (selectedId !== group.id && !intersects(bounds, world)) return null;
    return (
      <div
        key={group.id}
        className="canvas-zone-group"
        data-zone-group={group.id}
        data-selected={selectedId === group.id}
        style={{ left: bounds.x, top: bounds.y, width: bounds.width, height: bounds.height }}
      >
        <button
          type="button"
          className="zone-handle"
          data-zone-group-handle={group.id}
          title={group.title}
          aria-label={`移动编组 ${group.title}`}
          onClick={() => select(group.id)}
          onKeyDown={(event) => {
            const delta = zoneMoveKeys[event.key];
            if (!delta) return;
            event.preventDefault();
            select(group.id);
            move(group, delta);
          }}
        >
          {group.title}
        </button>
      </div>
    );
  });
}
