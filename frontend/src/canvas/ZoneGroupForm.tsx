import { RegionIcon } from './RegionControls.js';
import type { BoardState, ZoneGroup } from '@atlasdesk/shared';
import { useState } from 'react';

type Props = {
  board: BoardState;
  selectedZoneId: string | null;
  initialGroup?: ZoneGroup;
  locked: ReadonlySet<string>;
  busy: boolean;
  save: (title: string, zoneIds: string[], id?: string) => void;
  dissolve: (group: ZoneGroup) => void;
  locate: (id: string) => void;
  close: () => void;
};

export default function ZoneGroupForm(props: Props) {
  const { board, initialGroup, busy, locate, close } = props;
  const groups = board.zoneGroups ?? [];
  const [editing, setEditing] = useState<ZoneGroup | null | undefined>(
    initialGroup ?? (groups.length ? undefined : null),
  );
  const back = groups.length ? () => setEditing(undefined) : close;
  return (
    <section
      className="local-reflow-panel board-arrangement-panel zone-group-form"
      aria-label="管理编组"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !busy) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <header>
        <h2>{editing === undefined ? '管理编组' : editing ? '编辑编组' : '分区编组'}</h2>
        <button type="button" disabled={busy} onClick={close}>
          关闭
        </button>
      </header>
      {editing === undefined ? (
        <>
          <ul>
            {groups.map((group) => (
              <li key={group.id}>
                <div>
                  <strong>
                    <RegionIcon settings={group.settings} />
                    {group.title}
                  </strong>
                  <p>{group.zoneIds.length} 个分区</p>
                </div>
                <button type="button" disabled={busy} onClick={() => locate(group.id)}>
                  定位
                </button>
                <button type="button" disabled={busy} onClick={() => setEditing(group)}>
                  编辑
                </button>
              </li>
            ))}
          </ul>
          <button type="button" disabled={busy} onClick={() => setEditing(null)}>
            ＋ 新建编组
          </button>
        </>
      ) : (
        <GroupEditor {...props} group={editing} back={back} />
      )}
    </section>
  );
}

function GroupEditor({
  board,
  selectedZoneId,
  busy,
  save,
  dissolve,
  locked,
  group,
  back,
}: Props & { group: ZoneGroup | null; back: () => void }) {
  const protectedGroup = group?.zoneIds.some((id) => locked.has(id));
  const [title, setTitle] = useState(group?.title ?? '');
  const [checked, setChecked] = useState(
    () =>
      new Set(
        group?.zoneIds ?? (selectedZoneId && !locked.has(selectedZoneId) ? [selectedZoneId] : []),
      ),
  );
  const grouped = new Set(
    board.zoneGroups?.filter((item) => item.id !== group?.id).flatMap(({ zoneIds }) => zoneIds),
  );
  const available = board.zones.filter(({ id }) => !grouped.has(id));
  const selected = [...checked].filter((id) => !grouped.has(id));
  const tooFew = selected.length < 2;
  const confirmDissolve = () => {
    if (
      group &&
      window.confirm(
        (tooFew ? '编组至少需要两个分区。' : '') +
          '确认解散「' +
          group.title +
          '」？分区和卡片将保留在原位。',
      )
    )
      dissolve(group);
  };
  const disabled = busy || protectedGroup;
  return (
    <form
      aria-label="分区编组"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        if (tooFew) confirmDissolve();
        else if (title.trim()) save(title.trim(), selected, group?.id);
      }}
    >
      <label className="zone-group-name">
        组名
        <input
          value={title}
          onChange={(event) => setTitle(event.currentTarget.value)}
          autoFocus
          disabled={disabled}
          maxLength={80}
        />
      </label>
      <fieldset className="board-layout-locks" disabled={disabled}>
        <legend>{group ? '分区成员 · 已选 ' + selected.length : '选择至少两个未编组的分区'}</legend>
        <div>
          {available.map(({ id, title, settings }) => (
            <label key={id}>
              <input
                type="checkbox"
                disabled={locked.has(id)}
                checked={checked.has(id)}
                onChange={(event) => {
                  const next = new Set(checked);
                  if (event.currentTarget.checked) next.add(id);
                  else next.delete(id);
                  setChecked(next);
                }}
              />
              <span>
                <RegionIcon settings={settings} />
                {title}
                {locked.has(id) ? ' · 已锁定' : ''}
              </span>
            </label>
          ))}
        </div>
        {available.length < 2 && <p>可编组的分区不足两个。</p>}
      </fieldset>

      {protectedGroup ? (
        <p>请先解除编组或成员的持久锁定。</p>
      ) : (
        group && tooFew && <p>不足两个分区，继续将解散编组，保留分区和卡片。</p>
      )}
      <div className="local-reflow-actions">
        {group && !tooFew && (
          <button
            type="button"
            className="media-delete"
            disabled={disabled}
            onClick={confirmDissolve}
          >
            解散编组
          </button>
        )}
        <button type="button" disabled={busy} onClick={back}>
          {board.zoneGroups?.length ? '返回列表' : '取消'}
        </button>
        <button
          type="submit"
          className="note-primary"
          disabled={disabled || (tooFew ? !group : !title.trim())}
        >
          {group ? (tooFew ? '解散编组' : '保存修改') : '创建编组'}
        </button>
      </div>
    </form>
  );
}
