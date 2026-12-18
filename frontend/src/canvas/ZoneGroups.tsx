import {
  enclosingRect,
  intersects,
  type Point,
  type Rect,
  type Zone,
  type ZoneGroup,
} from '@atlasdesk/shared';
import { zoneMoveKeys } from './arrangement.js';
import { RegionTitle, type regionSummaries } from './RegionControls.js';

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
  summaries,
  locked,
  canMove,
  select,
  focus,
  move,
}: {
  frames: ReturnType<typeof groupFrames>;
  world: Rect;
  selectedId?: string;
  summaries: ReturnType<typeof regionSummaries>['groups'];
  locked: ReadonlySet<string>;
  canMove: boolean;
  select: (id: string) => void;
  focus: (id: string) => void;
  move: (group: ZoneGroup, delta: Point) => void;
}) {
  return frames.map(({ group, bounds }) => {
    if (selectedId !== group.id && !intersects(bounds, world)) return null;
    const isLocked = group.zoneIds.some((id) => locked.has(id));
    return (
      <div
        key={group.id}
        className="canvas-zone-group"
        data-zone-group={group.id}
        data-selected={selectedId === group.id}
        data-collapsed={!!group.settings?.collapsed}
        data-locked={isLocked}
        style={{
          left: bounds.x,
          top: bounds.y,
          width: group.settings?.collapsed ? 0 : bounds.width,
          height: group.settings?.collapsed ? 0 : bounds.height,
        }}
      >
        <button
          type="button"
          className="zone-handle"
          data-zone-group-handle={group.id}
          title={group.settings?.description ?? group.title}
          aria-label={`${canMove ? '移动编组' : '选择编组'} ${group.title}`}
          onClick={() => select(group.id)}
          onDoubleClick={() => focus(group.id)}
          onKeyDown={(event) => {
            const delta = zoneMoveKeys[event.key];
            if (!delta || isLocked || !canMove) return;
            event.preventDefault();
            select(group.id);
            move(group, delta);
          }}
        >
          <RegionTitle region={group} summary={summaries.get(group.id)} locked={isLocked} />
        </button>
      </div>
    );
  });
}
