import {
  TRASH_PAGE_SIZE,
  type TrashActionRequest,
  type TrashItem,
  type TrashResponse,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

type Choice =
  | { kind: 'purge'; item: TrashItem }
  | { kind: 'restore'; item: TrashItem; unassigned: boolean; filename?: string };

export function TrashDialog({
  revision,
  load,
  apply,
  close,
}: {
  revision: number;
  load: BoardActions['loadTrash'];
  apply: BoardActions['applyTrash'];
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState<TrashResponse>();
  const [offset, setOffset] = useState(0);
  const [loadedOffset, setLoadedOffset] = useState(-1);
  const [minimumRevision, setMinimumRevision] = useState(0);
  const [choice, setChoice] = useState<Choice>();
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(offset, controller.signal).then(
      (next) => {
        if (controller.signal.aborted) return;
        if (offset > 0 && next.total <= offset) {
          setOffset(Math.floor(Math.max(0, next.total - 1) / TRASH_PAGE_SIZE) * TRASH_PAGE_SIZE);
          return;
        }
        setPage(next);
        setLoadedOffset(offset);
      },
      () => {
        if (!controller.signal.aborted) setFeedback({ error: true, text: '暂时无法读取回收站。' });
      },
    );
    return () => controller.abort();
  }, [load, offset, revision]);

  const ready =
    !pending &&
    page?.revision === revision &&
    revision >= minimumRevision &&
    loadedOffset === offset;

  async function act(selected: Choice) {
    if (!ready) return;
    const { item, kind } = selected;
    const base = { expectedRevision: revision, deletionId: item.deletionId };
    const request: TrashActionRequest =
      kind === 'purge'
        ? { ...base, action: 'purge', confirm: true }
        : {
            ...base,
            action: 'restore',
            placement: selected.unassigned ? 'unassigned' : 'original',
            filename: selected.filename?.trim(),
          };
    setPending(true);
    setFeedback(undefined);
    try {
      const result = await apply(item.id, request);
      if (result.kind === 'saved') {
        setMinimumRevision(result.revision);
        setChoice(undefined);
        setFeedback({ error: false, text: kind === 'purge' ? '已永久清除。' : '卡片已恢复。' });
      } else if (result.kind === 'conflict') {
        setMinimumRevision(result.revision);
        setFeedback({ error: true, text: '画布已更新，请核对回收站后重试。' });
      } else {
        setFeedback({ error: true, text: result.message });
        if (selected.kind === 'restore' && result.code === 'TRASH_ZONE_MISSING')
          setChoice({ ...selected, unassigned: true });
        else if (selected.kind === 'restore' && result.code === 'TRASH_FILENAME_CONFLICT')
          setChoice({ ...selected, filename: selected.filename ?? item.filename ?? '' });
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog"
      aria-labelledby="trash-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (pending) return;
        if (choice) setChoice(undefined);
        else close();
      }}
    >
      <div className="link-title-heading">
        <h2 id="trash-heading">回收站</h2>
        <button type="button" disabled={pending} onClick={close}>
          关闭
        </button>
      </div>
      {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
      {choice && (
        <form
          className="recovery-choice"
          onSubmit={(event) => {
            event.preventDefault();
            void act(choice);
          }}
        >
          {choice.kind === 'purge' ? (
            <p>
              永久清除「{choice.item.title}」及其回收站文件和便签版本？此操作无法通过回收站恢复。
            </p>
          ) : (
            <>
              <p>
                恢复「{choice.item.title}」{choice.unassigned ? '为散卡，保留原坐标。' : '。'}
              </p>
              {choice.filename !== undefined && (
                <label>
                  恢复文件名{' '}
                  <input
                    value={choice.filename}
                    maxLength={255}
                    required
                    disabled={pending}
                    onChange={(event) => setChoice({ ...choice, filename: event.target.value })}
                  />
                </label>
              )}
            </>
          )}
          <div className="recovery-actions">
            <button type="submit" disabled={!ready}>
              {choice.kind === 'purge'
                ? '确认永久清除'
                : choice.unassigned
                  ? '按原坐标恢复'
                  : '使用新文件名恢复'}
            </button>
            <button type="button" disabled={pending} onClick={() => setChoice(undefined)}>
              取消
            </button>
          </div>
        </form>
      )}
      {!page && !feedback && <p>正在读取回收站…</p>}
      {page?.total === 0 && <p>本画布的回收站为空。</p>}
      {!!page?.items.length && (
        <ul className="operation-history-list">
          {page.items.map((item) => (
            <li key={item.deletionId}>
              <div>
                <strong>{item.title}</strong>
                <p>
                  {item.source === 'agent' ? 'Agent' : '画布界面'} ·{' '}
                  <time dateTime={item.deletedAt}>
                    {new Date(item.deletedAt).toLocaleString('zh-CN')}
                  </time>
                </p>
                {item.zoneTitle && <p>原分区「{item.zoneTitle}」</p>}
                {item.missingFile && <p>删除前原文件已缺失</p>}
              </div>
              <div className="recovery-actions">
                <button
                  type="button"
                  disabled={!ready || !!choice}
                  onClick={() => void act({ kind: 'restore', item, unassigned: false })}
                >
                  恢复
                </button>
                <button
                  type="button"
                  disabled={!ready || !!choice}
                  onClick={() => {
                    setFeedback(undefined);
                    setChoice({ kind: 'purge', item });
                  }}
                >
                  永久清除
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {page && page.total > TRASH_PAGE_SIZE && (
        <nav className="recovery-actions" aria-label="回收站分页">
          <button
            type="button"
            disabled={!ready || !!choice || offset === 0}
            onClick={() => setOffset(offset - TRASH_PAGE_SIZE)}
          >
            上一页
          </button>
          <button
            type="button"
            disabled={!ready || !!choice || offset + TRASH_PAGE_SIZE >= page.total}
            onClick={() => setOffset(offset + TRASH_PAGE_SIZE)}
          >
            下一页
          </button>
        </nav>
      )}
    </dialog>
  );
}
