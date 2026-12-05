import type { LocalReflowPlan, Rect } from '@atlasdesk/shared';

function rectangleStyle({ x, y, width, height }: Rect) {
  return { left: x, top: y, width, height };
}

export function LocalReflowGhosts({ plan }: { plan: LocalReflowPlan }) {
  return (
    <div aria-hidden="true" className="local-reflow-ghosts">
      {plan.zones.map(({ before, after }) => (
        <div key={before.id}>
          <div
            className="local-reflow-before"
            style={rectangleStyle(before)}
            data-reflow-before={before.id}
          />
          <div
            className="local-reflow-after"
            style={rectangleStyle(after)}
            data-reflow-after={before.id}
          >
            <span>{after.title}</span>
          </div>
        </div>
      ))}
      <div
        className="local-reflow-destination"
        style={rectangleStyle(plan.destination)}
        data-reflow-destination
      >
        <span>新卡片</span>
      </div>
    </div>
  );
}

export function LocalReflowPreview({
  plan,
  stale,
  busy,
  apply,
  refresh,
  cancel,
}: {
  plan: LocalReflowPlan;
  stale: boolean;
  busy: boolean;
  apply: () => void;
  refresh: () => void;
  cancel: () => void;
}) {
  return (
    <section className="local-reflow-panel" aria-label="局部重排预览">
      <h2>局部重排预览</h2>
      <ul>
        {plan.zones.map(({ before, after }) => (
          <li key={before.id}>
            <span>{after.title}</span>
            <span>
              {after.id === plan.zoneId ? '长高' : '下移'}{' '}
              {Math.round(
                after.id === plan.zoneId ? after.height - before.height : after.y - before.y,
              )}
            </span>
          </li>
        ))}
      </ul>
      <p>虚线是原位置，蓝色边框是目标位置。</p>
      {stale && <p role="status">画布已更新，请重新预览后再应用。</p>}
      <div className="local-reflow-actions">
        <button type="button" onClick={cancel} disabled={busy}>
          取消预览
        </button>
        {stale ? (
          <button type="button" className="note-primary" onClick={refresh} disabled={busy}>
            重新预览
          </button>
        ) : (
          <button type="button" className="note-primary" onClick={apply} disabled={busy}>
            应用局部重排
          </button>
        )}
      </div>
    </section>
  );
}
