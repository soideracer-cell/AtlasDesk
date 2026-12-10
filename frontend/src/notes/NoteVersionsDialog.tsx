import type { NoteVersion, NoteVersionsResponse } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { NoteActions } from '../api/use-board.js';

const appearances = { paper: '素纸', ruled: '横线纸', grid: '方格纸' };

export function NoteVersionsDialog({
  id,
  revision,
  canRestore,
  actions,
  close,
  restored,
}: {
  id: string;
  revision: number;
  canRestore: boolean;
  actions: NoteActions;
  close: () => void;
  restored: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [versions, setVersions] = useState<NoteVersionsResponse>();
  const [selected, setSelected] = useState<string>();
  const [preview, setPreview] = useState<NoteVersion>();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const { loadNoteVersions, loadNoteVersion, restoreNoteVersion } = actions;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadNoteVersions(id, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setVersions(next);
      },
      () => {
        if (!controller.signal.aborted) setProblem('暂时无法读取便签版本。');
      },
    );
    return () => controller.abort();
  }, [id, revision, loadNoteVersions]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    void loadNoteVersion(id, selected, controller.signal).then(
      (next) => {
        if (!controller.signal.aborted) setPreview(next);
      },
      () => {
        if (!controller.signal.aborted) setProblem('暂时无法读取该版本的原文。');
      },
    );
    return () => controller.abort();
  }, [id, selected, loadNoteVersion]);

  const original = preview?.id === selected ? preview : undefined;
  const ready =
    canRestore &&
    !saving &&
    original !== undefined &&
    versions?.revision === revision &&
    versions.items.some(({ id }) => id === original.id);

  async function restore() {
    if (!ready || !original) return;
    setSaving(true);
    setProblem('');
    try {
      const result = await restoreNoteVersion(id, original.id, revision);
      if (result.kind === 'saved') restored();
      else
        setProblem(result.kind === 'conflict' ? '画布已更新，请核对版本后重试。' : result.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog note-versions-dialog"
      aria-labelledby="note-versions-title"
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!saving) close();
      }}
    >
      <div className="link-title-heading">
        <h2 id="note-versions-title">便签版本</h2>
        <button type="button" disabled={saving} onClick={close}>
          关闭
        </button>
      </div>
      {!canRestore && <p>请先保存或放弃编辑器中的草稿，再恢复旧版本。</p>}
      {problem && <p role="alert">{problem}</p>}
      {!versions && !problem && <p>正在读取便签版本…</p>}
      {versions?.items.length === 0 && <p>暂无已保存的旧版本。</p>}
      {!!versions?.items.length && (
        <ul className="operation-history-list">
          {versions.items.map((version) => (
            <li key={version.id}>
              <div>
                <time dateTime={version.savedAt}>
                  {new Date(version.savedAt).toLocaleString('zh-CN')}
                </time>
                <p>
                  {appearances[version.appearance]} · {version.bytes} 字节
                </p>
              </div>
              <button
                type="button"
                disabled={saving}
                aria-pressed={selected === version.id}
                onClick={() => {
                  setProblem('');
                  setSelected(version.id);
                }}
              >
                查看原文
              </button>
            </li>
          ))}
        </ul>
      )}
      {original && (
        <section aria-label="历史版本预览">
          <pre aria-label="历史版本原文">{original.markdown}</pre>
          <button type="button" disabled={!ready} onClick={() => void restore()}>
            恢复此版本
          </button>
          {canRestore && <p>恢复前会保存当前版本。</p>}
        </section>
      )}
    </dialog>
  );
}
