import { PageCopies } from './PageCopies.js';
import type { LinkTimes } from '../canvas/bookmarks.js';
import {
  MAX_PERSONAL_DESCRIPTION,
  linkTitles,
  MAX_LINK_TITLE_LENGTH,
  type LinkNode,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

export function LinkTitleEditor({
  initial,
  times,
  latest,
  revision,
  save,
  pageCopy,
  close,
}: {
  initial: LinkNode;
  times?: LinkTimes;
  latest: LinkNode | undefined;
  revision: number;
  save: BoardActions['updateLinkTitle'];
  pageCopy: BoardActions['pageCopy'];
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [copies, showCopies] = useState(false);
  const [draft, setDraft] = useState(initial.title ?? '');
  const [description, setDescription] = useState(initial.personalDescription ?? '');
  const [openingRevision] = useState(revision);
  const [conflict, setConflict] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const node = latest ?? initial;
  const titles = linkTitles(node);
  const title = draft.trim();
  const changedDescription = description.trim() !== (initial.personalDescription ?? '');
  const changedTitle =
    !!title && title !== titles.custom && (!changedDescription || title !== initial.title);
  const canWrite = latest && !saving && (conflict === null || revision >= conflict);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function apply(value: string | null | undefined) {
    if (!canWrite) return;
    setSaving(true);
    setProblem('');
    try {
      const result = await save(node.id, {
        title: value,
        ...(changedDescription && { personalDescription: description.trim() || null }),
        expectedRevision: conflict === null ? openingRevision : revision,
      });
      if (result.kind === 'saved') {
        close();
      } else if (result.kind === 'conflict') {
        setConflict(result.revision);
        setProblem('画布已更新。请核对当前标题和个人描述后再次保存。');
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
          if (changedTitle || changedDescription) void apply(changedTitle ? title : undefined);
        }}
      >
        <label>
          卡片标题
          <input
            value={draft}
            maxLength={MAX_LINK_TITLE_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            disabled={!latest || saving}
            required={!changedDescription}
          />
        </label>
        <label>
          个人描述
          <textarea
            rows={3}
            maxLength={MAX_PERSONAL_DESCRIPTION}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            disabled={!latest || saving}
            placeholder="记录收藏理由，刷新网页预览时保留"
          />
        </label>
        <div className="link-title-actions">
          <button type="submit" disabled={!canWrite || (!changedTitle && !changedDescription)}>
            {changedDescription ? '保存更改' : '保存标题'}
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
            {conflict !== null &&
              ` 当前标题为「${node.title ?? new URL(node.url).hostname}」，个人描述为「${node.personalDescription ?? '无'}」。`}
          </p>
        )
      )}
      <dl>
        <dt>收藏时间</dt>
        <dd>{times?.starred ? new Date(times.starred).toLocaleString() : '未知'}</dd>
        <dt>最近访问</dt>
        <dd>{times?.opened ? new Date(times.opened).toLocaleString() : '未知'}</dd>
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
      {latest && (
        <details onToggle={(e) => showCopies(e.currentTarget.open)}>
          <summary>网页留存 · 正文与截图</summary>
          {copies && <PageCopies node={latest} revision={revision} request={pageCopy} />}
        </details>
      )}
    </dialog>
  );
}
