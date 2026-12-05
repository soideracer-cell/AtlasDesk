import type { BoardState } from '@atlasdesk/shared';
import { useState } from 'react';

export default function ZoneGroupForm({
  board,
  selectedZoneId,
  busy,
  create,
  close,
}: {
  board: BoardState;
  selectedZoneId: string | null;
  busy: boolean;
  create: (title: string, zoneIds: string[]) => void;
  close: () => void;
}) {
  const [title, setTitle] = useState('');
  const [checked, setChecked] = useState(() => new Set(selectedZoneId ? [selectedZoneId] : []));
  const grouped = new Set(board.zoneGroups?.flatMap(({ zoneIds }) => zoneIds));
  const available = board.zones.filter(({ id }) => !grouped.has(id));
  const selected = available.filter(({ id }) => checked.has(id)).map(({ id }) => id);

  return (
    <form
      className="local-reflow-panel board-arrangement-panel zone-group-form"
      aria-label="分区编组"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && title.trim() && selected.length >= 2) create(title.trim(), selected);
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !busy) close();
      }}
    >
      <h2>分区编组</h2>
      <label className="zone-group-name">
        组名
        <input
          value={title}
          onChange={(event) => setTitle(event.currentTarget.value)}
          autoFocus
          maxLength={80}
        />
      </label>
      <fieldset className="board-layout-locks" disabled={busy}>
        <legend>选择至少两个未编组的分区</legend>
        <div>
          {available.map(({ id, title }) => (
            <label key={id}>
              <input
                type="checkbox"
                checked={checked.has(id)}
                onChange={(event) => {
                  const next = new Set(checked);
                  if (event.currentTarget.checked) next.add(id);
                  else next.delete(id);
                  setChecked(next);
                }}
              />
              <span>{title}</span>
            </label>
          ))}
        </div>
        {available.length < 2 && <p>可编组的分区不足两个。</p>}
      </fieldset>
      <div className="local-reflow-actions">
        <button type="button" onClick={close} disabled={busy}>
          取消
        </button>
        <button
          type="submit"
          className="note-primary"
          disabled={busy || !title.trim() || selected.length < 2}
        >
          创建编组
        </button>
      </div>
    </form>
  );
}
