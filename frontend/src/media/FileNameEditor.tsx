import { imageFileName, markdownFileName, type FileCardNode } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

function filename(node: FileCardNode) {
  if (node.kind === 'markdown') return markdownFileName(node);
  return node.kind === 'file' ? node.name : imageFileName(node);
}

export default function FileNameEditor({
  initial,
  latest,
  revision,
  save,
  close,
}: {
  initial: FileCardNode;
  latest: FileCardNode | undefined;
  revision: number;
  save: BoardActions['renameManagedFile'];
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState(filename(initial));
  const [openingRevision] = useState(revision);
  const [conflict, setConflict] = useState<number>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const node = latest ?? initial;
  const proposed = draft.trim();
  const canWrite = latest && !saving && (conflict === undefined || revision >= conflict);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  async function apply(name: string) {
    if (!canWrite) return;
    setSaving(true);
    setProblem('');
    try {
      const result = await save(node.id, {
        name,
        expectedRevision: conflict === undefined ? openingRevision : revision,
      });
      if (result.kind === 'saved') close();
      else if (result.kind === 'conflict') {
        setConflict(result.revision);
        setProblem('画布已更新，请核对当前显示名后再次保存。');
      } else setProblem(result.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      className="link-title-dialog"
      ref={dialog}
      aria-labelledby="file-name-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <header className="link-title-heading">
        <h2 id="file-name-heading">修改文件名</h2>
        <button type="button" disabled={saving} onClick={close}>
          关闭
        </button>
      </header>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (proposed && proposed !== filename(node)) void apply(proposed);
        }}
      >
        <label>
          文件名
          <input
            value={draft}
            maxLength={255}
            required
            disabled={!latest || saving}
            onChange={(event) => setDraft(event.currentTarget.value)}
          />
        </label>
        <div className="link-title-actions">
          <button type="submit" disabled={!canWrite || !proposed || proposed === filename(node)}>
            保存名称
          </button>
        </div>
      </form>
      {!latest ? (
        <p role="alert">这张文件卡片已被移除。</p>
      ) : (
        problem && (
          <p role="alert">
            {problem}
            {conflict !== undefined && ` 当前显示名为「${filename(node)}」。`}
          </p>
        )
      )}
    </dialog>
  );
}
