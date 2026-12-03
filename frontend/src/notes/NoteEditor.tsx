import {
  MAX_MARKDOWN_BYTES,
  type BoardState,
  type MarkdownNode,
  type Point,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { NoteActions, SaveResult } from '../api/use-board.js';
import { MarkdownPreview } from './MarkdownPreview.js';

export type EditorTarget =
  | { kind: 'create'; id: string; position: Point; revision: number }
  | { kind: 'edit'; node: MarkdownNode; revision: number };

type Operation = 'save' | 'delete';
type Feedback = { operation: Operation; result: Exclude<SaveResult, { kind: 'saved' }> };

export function NoteEditor({
  target,
  board,
  actions,
  close,
}: {
  target: EditorTarget;
  board: BoardState;
  actions: NoteActions;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const writePending = useRef(false);
  const [draft, setDraft] = useState<string | null>(target.kind === 'create' ? '' : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [comparison, setComparison] = useState<{ revision: number; markdown: string } | null>(null);
  const [comparisonError, setComparisonError] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  const { loadMarkdown } = actions;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    if (target.kind !== 'edit') return;
    const { id, contentId } = target.node;
    const abort = new AbortController();
    void loadMarkdown(id, contentId, abort.signal).then(
      (response) => {
        if (abort.signal.aborted) return;
        if (response.contentId === contentId) setDraft(response.markdown);
        else setLoadError('便签已更新，请关闭后重新打开。');
      },
      () => {
        if (!abort.signal.aborted) setLoadError('无法读取便签，请关闭后重试。');
      },
    );
    return () => abort.abort();
  }, [target, loadMarkdown]);

  const sizeExceeded =
    draft !== null && new TextEncoder().encode(draft).length > MAX_MARKDOWN_BYTES;
  const canSave = draft !== null && !sizeExceeded && !saving;
  const latestNode =
    target.kind === 'edit' && board.nodes.find((node) => node.id === target.node.id);
  const conflict = feedback?.result.kind === 'conflict' ? feedback : null;

  async function apply(operation: Operation, revision: number) {
    if (writePending.current || (operation === 'save' && !canSave)) return;
    writePending.current = true;
    setSaving(true);
    setConfirmDelete(false);
    setComparison(null);
    try {
      let result: SaveResult;
      if (operation === 'delete' && target.kind === 'edit') {
        result = await actions.deleteNode(target.node.id, revision);
      } else if (target.kind === 'create') {
        result = await actions.createMarkdown({
          id: target.id,
          ...target.position,
          markdown: draft ?? '',
          expectedRevision: revision,
        });
      } else {
        result = await actions.updateMarkdown(target.node.id, draft ?? '', revision);
      }
      if (result.kind === 'saved') close();
      else setFeedback({ operation, result });
    } finally {
      writePending.current = false;
      setSaving(false);
    }
  }

  async function compareLatest() {
    if (!latestNode || latestNode.kind !== 'markdown') return;
    setComparing(true);
    setComparisonError(null);
    try {
      const latest = await loadMarkdown(latestNode.id, latestNode.contentId);
      if (latest.contentId !== latestNode.contentId) throw new Error('Markdown changed again');
      setComparison({ revision: board.revision, markdown: latest.markdown });
    } catch {
      setComparisonError('最新版本读取失败，请稍后重试。');
    } finally {
      setComparing(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!conflict) void apply('save', target.revision);
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby="note-editor-title"
      className="note-editor"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) close();
      }}
    >
      <form onSubmit={submit}>
        <h2 id="note-editor-title">
          {target.kind === 'create' ? '新建 Markdown 便签' : '编辑 Markdown 便签'}
        </h2>
        {target.kind === 'edit' && target.node.name && <p>{target.node.name}</p>}
        {draft === null ? (
          <p role="status">{loadError ?? '正在读取原文'}</p>
        ) : (
          <div className="note-editor-columns">
            <div className="note-editor-pane">
              <label htmlFor="note-source">Markdown 原文</label>
              <textarea
                id="note-source"
                value={draft}
                disabled={saving}
                onChange={(event) => setDraft(event.target.value)}
                spellCheck={false}
              />
            </div>
            <section className="note-editor-pane" aria-label="实时预览">
              <h3>实时预览</h3>
              <div className="note-editor-preview">
                {sizeExceeded ? <p>便签超过 128 KiB。</p> : <MarkdownPreview text={draft} />}
              </div>
            </section>
          </div>
        )}

        {feedback?.result.kind === 'failed' && <p role="alert">{feedback.result.message}</p>}
        {conflict && conflict.result.kind === 'conflict' && (
          <div className="note-comparison">
            <p role="alert">画布已被其他窗口更新，草稿仍保留。</p>
            {target.kind === 'create' ? (
              <button
                type="button"
                disabled={!canSave || board.revision < conflict.result.revision}
                onClick={() => {
                  void apply('save', board.revision);
                }}
              >
                按当前版本创建
              </button>
            ) : !latestNode || latestNode.kind !== 'markdown' ? (
              <p>便签已不可用，可以复制草稿后关闭。</p>
            ) : (
              <>
                <button
                  type="button"
                  disabled={saving || comparing || board.revision < conflict.result.revision}
                  onClick={() => {
                    void compareLatest();
                  }}
                >
                  查看最新原文
                </button>
                {comparisonError && <p role="status">{comparisonError}</p>}
                {comparison?.revision === board.revision && (
                  <>
                    <pre aria-label="最新原文">{comparison.markdown}</pre>
                    <button
                      type="button"
                      disabled={saving || (conflict.operation === 'save' && !canSave)}
                      onClick={() => {
                        void apply(conflict.operation, comparison.revision);
                      }}
                    >
                      {conflict.operation === 'save' ? '保存草稿到当前版本' : '确认删除当前版本'}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        )}

        <div className="note-editor-actions">
          {target.kind === 'edit' &&
            !conflict &&
            (confirmDelete ? (
              <button
                type="button"
                className="note-delete"
                onClick={() => {
                  void apply('delete', target.revision);
                }}
              >
                确认删除
              </button>
            ) : (
              <button
                type="button"
                className="note-delete"
                disabled={saving}
                onClick={() => setConfirmDelete(true)}
              >
                删除便签
              </button>
            ))}
          <div className="note-save-actions">
            <button type="button" onClick={close} disabled={saving}>
              放弃
            </button>
            <button type="submit" className="note-primary" disabled={!canSave || !!conflict}>
              保存便签
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
