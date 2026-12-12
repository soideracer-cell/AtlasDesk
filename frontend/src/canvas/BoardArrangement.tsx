import {
  loadBoardArrangement,
  lockedZoneIds,
  type BoardArrangementPlan,
  type BoardLayoutMode,
  type BoardState,
  type CanvasNode,
  type Rect,
  type Zone,
} from '@atlasdesk/shared';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { BoardActions } from '../api/use-board.js';

const layouts = { compact: '紧凑', spacious: '宽松' } as const;

function rectangleStyle({ x, y, width, height }: Rect) {
  return { left: x, top: y, width, height };
}

function BoardGhosts({
  plan,
  label,
}: {
  plan: BoardArrangementPlan;
  label: (node: CanvasNode) => string;
}) {
  const names = new Map(plan.base.nodes.map((node) => [node.id, label(node)]));
  const grouped = new Set(plan.groups.flatMap(({ group }) => group.zoneIds));
  const targets = new Map(plan.zones.map(({ after }) => [after.id, after]));
  const changes: {
    id: string;
    before: Rect;
    after: Rect;
    title: string | undefined;
    members?: Zone[];
  }[] = [
    ...plan.groups.map(({ group, before, after }) => ({
      id: group.id,
      before,
      after,
      title: `${group.title} · ${group.zoneIds.length} 个分区`,
      members: group.zoneIds.flatMap((id) => targets.get(id) ?? []),
    })),
    ...plan.zones
      .filter(({ before }) => !grouped.has(before.id))
      .map(({ before, after }) => ({
        id: before.id,
        before,
        after,
        title: after.title,
      })),
    ...plan.loose.map((item) => ({ ...item, title: names.get(item.id) })),
  ];
  return (
    <div className="local-reflow-ghosts board-layout-ghosts" aria-hidden="true">
      {changes.map(({ id, before, after, title, members }) => (
        <div key={id}>
          <div
            className="local-reflow-before"
            style={rectangleStyle(before)}
            data-board-layout-before={id}
          />
          <div
            className={
              members ? 'local-reflow-after board-layout-group-target' : 'local-reflow-after'
            }
            style={rectangleStyle(after)}
            data-board-layout-after={id}
          >
            {title && <span>{title}</span>}
            {members?.map((zone) => (
              <div
                key={zone.id}
                className="board-layout-member"
                style={rectangleStyle({ ...zone, x: zone.x - after.x, y: zone.y - after.y })}
                data-board-layout-member={zone.id}
              >
                <span>{zone.title}</span>
              </div>
            ))}
          </div>
        </div>
      ))}
      {plan.locked.map(({ id, title, bounds, persistent }) => (
        <div
          key={id}
          className="board-layout-locked"
          style={rectangleStyle(bounds)}
          data-board-layout-locked={id}
        >
          <span>
            {title} · {persistent ? '持久锁定' : '本次锁定'}
          </span>
        </div>
      ))}
    </div>
  );
}

export default function BoardArrangement({
  board,
  busy,
  world,
  save,
  run,
  frame,
  label,
  close,
  applied,
}: {
  board: BoardState;
  busy: boolean;
  world: HTMLDivElement | null;
  save: BoardActions['saveArrangement'];
  run: (job: () => Promise<string>) => Promise<void>;
  frame: (rectangles: Rect[]) => void;
  label: (node: CanvasNode) => string;
  close: () => void;
  applied: (revision: number) => void;
}) {
  const [mode, setMode] = useState<BoardLayoutMode>('compact');
  const [locked, setLocked] = useState<ReadonlySet<string>>(() => new Set());
  const [plan, setPlan] = useState<BoardArrangementPlan | null>(null);
  const [message, setMessage] = useState('');
  const stale = plan !== null && plan.base.revision !== board.revision;
  const groups = board.zoneGroups ?? [];
  const persistent = lockedZoneIds(board);
  const grouped = new Set(groups.flatMap(({ zoneIds }) => zoneIds));
  const lockOptions = [
    ...groups.map(({ id, title, zoneIds }) => ({ id, title: `${title}（整组）`, zoneIds })),
    ...board.zones
      .filter(({ id }) => !grouped.has(id))
      .map(({ id, title }) => ({ id, title, zoneIds: [id] })),
  ];

  function preview() {
    void run(async () => {
      const planner = await loadBoardArrangement().catch(() => undefined);
      if (!planner) return '整板整理加载失败。';
      const result = planner.planBoardArrangement(board, mode, locked);
      if (result.kind !== 'ready') {
        setPlan(null);
        setMessage(
          result.kind === 'unchanged'
            ? '没有需要移动的分区或卡片。'
            : '当前配置无法在画布边界内排开。',
        );
        return '';
      }
      setMessage('');
      setPlan(result.plan);
      frame([
        ...board.zones,
        ...board.nodes,
        ...result.plan.zones.map(({ after }) => after),
        ...result.plan.loose.map(({ after }) => after),
      ]);
      return '';
    });
  }

  function apply() {
    if (!plan || stale) return;
    void run(async () => {
      const result = await save(plan.batch);
      if (result.kind === 'conflict') return '画布已更新，请重新预览。';
      if (result.kind === 'failed') return result.message;
      applied(result.revision);
      close();
      return '已应用整板整理。';
    });
  }

  return (
    <>
      {world && plan && createPortal(<BoardGhosts plan={plan} label={label} />, world)}
      <section
        className="local-reflow-panel board-arrangement-panel"
        aria-label={plan ? '整板整理预览' : '整板整理设置'}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) close();
        }}
      >
        <h2>{plan ? '整板整理预览' : '整板整理'}</h2>
        {plan ? (
          <>
            <p>
              {layouts[mode]}布局将移动 {plan.zones.length} 个分区和 {plan.loose.length}{' '}
              张未分区卡片。
            </p>
            {([true, false] as const).map((lasting) => {
              const names = plan.locked.filter(({ persistent }) => !!persistent === lasting);
              return (
                names.length > 0 && (
                  <p className="board-arrangement-locked-names" key={String(lasting)}>
                    {lasting ? '持久锁定' : '本次锁定'} {names.map(({ title }) => title).join('、')}
                  </p>
                )
              );
            })}
            <p>虚线表示原位置，蓝框表示目标位置，绿框表示锁定位置。</p>
            {stale && <p role="status">画布已更新，请重新预览后再应用。</p>}
            <div className="local-reflow-actions">
              <button type="button" disabled={busy} onClick={close}>
                取消预览
              </button>
              <button type="button" disabled={busy} onClick={() => setPlan(null)}>
                调整选项
              </button>
              {stale ? (
                <button type="button" className="note-primary" disabled={busy} onClick={preview}>
                  重新预览
                </button>
              ) : (
                <button type="button" className="note-primary" disabled={busy} onClick={apply}>
                  应用整板布局
                </button>
              )}
            </div>
          </>
        ) : (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              preview();
            }}
          >
            <fieldset className="board-layout-modes" disabled={busy}>
              <legend>布局间距</legend>
              {(['compact', 'spacious'] as const).map((choice) => (
                <label key={choice}>
                  <input
                    type="radio"
                    name="board-layout-mode"
                    checked={mode === choice}
                    onChange={() => setMode(choice)}
                  />
                  {layouts[choice]}
                </label>
              ))}
            </fieldset>
            {board.zones.length > 0 && (
              <fieldset className="board-layout-locks" disabled={busy}>
                <legend>锁定本次整理的分区</legend>
                <div>
                  {lockOptions.map(({ id, title, zoneIds }) => {
                    const lasting = zoneIds.some((zoneId) => persistent.has(zoneId));
                    return (
                      <label key={id}>
                        <input
                          type="checkbox"
                          disabled={lasting}
                          checked={lasting || zoneIds.some((zoneId) => locked.has(zoneId))}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setLocked((previous) => {
                              const next = new Set(previous);
                              for (const zoneId of zoneIds) {
                                if (checked) next.add(zoneId);
                                else next.delete(zoneId);
                              }
                              return next;
                            });
                          }}
                        />
                        <span>
                          {title}
                          {lasting && ' · 持久锁定'}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}
            {message && <p role="status">{message}</p>}
            <div className="local-reflow-actions">
              <button type="button" disabled={busy} onClick={close}>
                取消
              </button>
              <button type="submit" className="note-primary" disabled={busy}>
                预览整板布局
              </button>
            </div>
          </form>
        )}
      </section>
    </>
  );
}
