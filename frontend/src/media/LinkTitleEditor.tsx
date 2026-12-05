import { linkTitles, MAX_LINK_TITLE_LENGTH, type LinkNode } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

export function LinkTitleEditor({
  initial,
  latest,
  revision,
  save,
  close,
}: {
  initial: LinkNode;
  latest: LinkNode | undefined;
  revision: number;
  save: BoardActions['updateLinkTitle'];
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(initial.title ?? '');
  const [openingRevision] = useState(revision);
  const [conflict, setConflict] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const node = latest ?? initial;
  const titles = linkTitles(node);
  const title = draft.trim();
  const canWrite = latest && !saving && (conflict === null || revision >= conflict);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function apply(value: string | null) {
    if (!canWrite) return;
    setSaving(true);
    setProblem('');
    try {
      const result = await save(node.id, {
        title: value,
        expectedRevision: conflict === null ? openingRevision : revision,
      });
      if (result.kind === 'saved') {
        close();
      } else if (result.kind === 'conflict') {
        setConflict(result.revision);
        setProblem('画布已更新。请核对当前标题后再次保存。');
      } else {
        setProblem(result.message);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog"
      aria-labelledby="link-title-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <header className="link-title-heading">
        <h2 id="link-title-heading">网址标题与摘要</h2>
        <button type="button" disabled={saving} onClick={close}>
          关闭
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (title && title !== titles.custom) void apply(title);
        }}
      >
        <label>
          卡片标题
          <input
            value={draft}
            maxLength={MAX_LINK_TITLE_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            disabled={!latest || saving}
            required
          />
        </label>
        <div className="link-title-actions">
          <button type="submit" disabled={!canWrite || !title || title === titles.custom}>
            保存标题
          </button>
          {(titles.custom || titles.legacy) && (
            <button type="button" disabled={!canWrite} onClick={() => void apply(null)}>
              使用网页标题
            </button>
          )}
        </div>
      </form>
      {!latest ? (
        <p role="alert">这张网址卡片已被移除。</p>
      ) : (
        problem && (
          <p role="alert">
            {problem}
            {conflict !== null && ` 当前标题为「${node.title ?? new URL(node.url).hostname}」。`}
          </p>
        )
      )}
      <dl>
        <dt>网页原标题</dt>
        <dd>{titles.original ?? titles.page ?? '尚未获取，使用网页标题时将显示域名。'}</dd>
        {titles.original && (
          <>
            <dt>网页预览标题</dt>
            <dd>{titles.page}</dd>
          </>
        )}
        <dt>网页摘要</dt>
        <dd>{node.description ?? '暂无摘要。'}</dd>
      </dl>
    </dialog>
  );
}
