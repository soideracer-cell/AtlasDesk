import {
  MAX_BOX_SIZE,
  type CanvasNode,
  type CardSelection,
  type SelectionMutation,
  type Zone,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import { alignments, type Alignment } from './alignment.js';

type SelectionAction = 'copy' | 'delete' | 'join' | 'resize' | 'open' | 'export';
export type SelectionCommand =
  | Exclude<SelectionMutation, { action: 'move' }>
  | (CardSelection & ({ action: 'open' } | { action: 'export' }));

const labels = {
  copy: '复制选区',
  delete: '删除选区',
  join: '加入分区',
  resize: '调整尺寸',
  open: '批量打开',
  export: '导出选区',
} satisfies Record<SelectionAction, string>;

export function SelectionToolbar({
  openTransfer,
  share,
  cards,
  createZone,
  locked,
  zones,
  revision,
  busy,
  clear,
  execute,
  align,
  tag,
}: {
  openTransfer?: (mode: 'copy' | 'move') => void;
  share: (selection: CardSelection) => void;
  cards: readonly CanvasNode[];
  createZone: () => void;
  locked: ReadonlySet<string>;
  zones: readonly Zone[];
  revision: number;
  busy: boolean;
  clear: () => void;
  execute: (command: SelectionCommand) => void;
  align: (mode: Alignment) => void;
  tag: () => void;
}) {
  const [pending, setPending] = useState<{
    action: SelectionAction;
    selection: CardSelection;
  } | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const lockedCount = cards.filter(({ zoneId }) => zoneId !== null && locked.has(zoneId)).length;
  const active = pending !== null;
  useEffect(() => {
    if (active) dialog.current?.showModal();
  }, [active]);
  function begin(action: SelectionAction) {
    const selection = { expectedRevision: revision, nodeIds: cards.map(({ id }) => id) };
    if (action === 'copy' || action === 'export') execute({ ...selection, action });
    else setPending({ action, selection });
  }

  return (
    <>
      <div className="selection-toolbar" role="group" aria-label="选区工具栏">
        <strong>已选 {cards.length} 张卡片</strong>
        <button
          disabled={busy}
          type="button"
          onClick={() => share({ nodeIds: cards.map((c) => c.id), expectedRevision: revision })}
        >
          共享选区
        </button>
        {openTransfer && (
          <>
            <button type="button" disabled={busy} onClick={() => openTransfer('copy')}>
              复制到画布
            </button>
            <button
              type="button"
              disabled={busy || lockedCount > 0}
              onClick={() => openTransfer('move')}
            >
              移动到画布
            </button>
          </>
        )}
        {lockedCount > 0 && (
          <span>其中 {lockedCount} 张已锁定，可编辑标签，调整布局需先解锁。</span>
        )}
        <button type="button" disabled={busy || lockedCount > 0} onClick={createZone}>
          从所选卡片新建分区
        </button>
        <button type="button" disabled={busy} onClick={tag}>
          标签
        </button>
        {cards.length >= 2 && (
          <select
            aria-label="对齐与分布"
            disabled={busy || lockedCount > 0}
            value=""
            onChange={(event) => align(event.currentTarget.value as Alignment)}
          >
            <option value="" disabled>
              对齐与分布
            </option>
            {(Object.keys(alignments) as Alignment[]).map((mode) => (
              <option
                value={mode}
                key={mode}
                disabled={cards.length < 3 && (mode === 'spaceX' || mode === 'spaceY')}
              >
                {alignments[mode]}
              </option>
            ))}
          </select>
        )}
        {(Object.keys(labels) as SelectionAction[]).map((action) => (
          <button
            type="button"
            key={action}
            disabled={busy || (lockedCount > 0 && action !== 'open' && action !== 'export')}
            onClick={() => begin(action)}
          >
            {labels[action]}
          </button>
        ))}
        <button type="button" disabled={busy} onClick={clear}>
          清空选区
        </button>
      </div>
      {pending && (
        <dialog
          ref={dialog}
          className="selection-dialog"
          aria-label={labels[pending.action]}
          onClose={() => setPending(null)}
        >
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              const fields = new FormData(event.currentTarget);
              const { action, selection } = pending;
              if (action === 'resize')
                execute({
                  ...selection,
                  action,
                  width: Number(fields.get('width')),
                  height: Number(fields.get('height')),
                });
              else if (action === 'join') {
                const value = fields.get('zoneId');
                execute({
                  ...selection,
                  action,
                  zoneId: typeof value === 'string' && value !== 'unassigned' ? value : null,
                });
              } else execute({ ...selection, action });
              dialog.current?.close();
            }}
          >
            <h2>{labels[pending.action]}</h2>
            {pending.action === 'delete' && (
              <p>将 {pending.selection.nodeIds.length} 张卡片移到回收站，可从操作历史一次撤销。</p>
            )}
            {pending.action === 'open' && (
              <p>
                将尝试打开 {pending.selection.nodeIds.length}{' '}
                张卡片，可能启动多个浏览器标签页或桌面应用。
              </p>
            )}
            {pending.action === 'join' && (
              <>
                <label>
                  目标分区
                  <select name="zoneId" required defaultValue="">
                    <option value="" disabled>
                      请选择分区
                    </option>
                    <option value="unassigned">移出分区</option>
                    {zones.map(({ id, title }) => (
                      <option value={id} key={id} disabled={locked.has(id)}>
                        {title}
                        {locked.has(id) && '（已锁定）'}
                      </option>
                    ))}
                  </select>
                </label>
                <p>将选中的卡片排入目标分区的空位。若空间不足，整批保留原状。</p>
              </>
            )}
            {pending.action === 'resize' && (
              <div className="selection-size">
                <label>
                  宽度{' '}
                  <input
                    type="number"
                    name="width"
                    required
                    min={1}
                    max={MAX_BOX_SIZE}
                    defaultValue={Math.round(cards[0]!.width)}
                  />
                </label>
                <label>
                  高度{' '}
                  <input
                    type="number"
                    name="height"
                    required
                    min={1}
                    max={MAX_BOX_SIZE}
                    defaultValue={Math.round(cards[0]!.height)}
                  />
                </label>
              </div>
            )}
            <div className="selection-dialog-actions">
              <button type="button" onClick={() => dialog.current?.close()}>
                取消
              </button>
              <button
                type="submit"
                disabled={busy}
                className={pending.action === 'delete' ? 'media-delete' : 'note-primary'}
              >
                {pending.action === 'delete'
                  ? '确认删除'
                  : pending.action === 'open'
                    ? '确认打开'
                    : '应用'}
              </button>
            </div>
          </form>
        </dialog>
      )}
    </>
  );
}
