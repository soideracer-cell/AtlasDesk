import { notePosition } from './note-placement.js';
import {
  MAX_MARKDOWN_BYTES,
  NoteAppearance,
  type BoardState,
  type MarkdownNode,
  type Point,
  type Rect,
} from '@atlasdesk/shared';
import {
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { NoteActions, SaveResult } from '../api/use-board.js';
import {
  ReferencePicker,
  referenceQuery,
  type ReferencePrompt,
  type ReferenceAccess,
} from './ReferencePicker.js';
import { MarkdownPreview } from './MarkdownPreview.js';
import { NoteVersionsDialog } from './NoteVersionsDialog.js';
import type { RichMarkdownReader } from './RichNoteEditor.js';

const RichNoteEditor = lazy(() => import('./RichNoteEditor.js'));

export type EditorTarget =
  | {
      kind: 'create';
      id: string;
      position: Point;
      view?: Rect;
      revision: number;
      zone?: { id: string; title: string };
    }
  | { kind: 'edit'; node: MarkdownNode; revision: number };

type Operation = 'save' | 'delete';
type Feedback = { operation: Operation; result: Exclude<SaveResult, { kind: 'saved' }> };
const documentModes = { rich: '正文', source: '源码', split: '分栏', preview: '仅预览' } as const;
type DocumentMode = keyof typeof documentModes;
const readingThemes = { light: '浅色', dark: '深色', warm: '暖色' } as const;
type ReadingTheme = keyof typeof readingThemes;
const appearanceLabels = { paper: '素纸', ruled: '横线纸', grid: '方格纸' } as const;
const readingThemePreference = 'atlasdesk.markdown-theme';

function savedTheme(): ReadingTheme {
  try {
    const value = localStorage.getItem(readingThemePreference);
    if (value === 'light' || value === 'dark' || value === 'warm') return value;
  } catch {
    // Private sessions can use the editor without persisting the preference.
  }
  return 'light';
}

export function NoteEditor({
  target,
  board,
  actions,
  close,
  onCreated,
  references,
}: {
  references?: ReferenceAccess;
  target: EditorTarget;
  board: BoardState;
  actions: NoteActions;
  close: () => void;
  onCreated?: (id: string, result: Extract<SaveResult, { kind: 'saved' }>) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [prompt, ask] = useState<ReferencePrompt>();
  const writePending = useRef(false);
  const readRichDraft = useRef<RichMarkdownReader | null>(null);
  const [draft, setDraft] = useState<string | null>(target.kind === 'create' ? '' : null);
  const previewDraft = useDeferredValue(draft);
  const originalAppearance =
    (target.kind === 'edit' ? target.node.appearance : undefined) ?? 'paper';
  const [appearance, setAppearance] = useState<NoteAppearance>(originalAppearance);
  const [originalText, setOriginalText] = useState(target.kind === 'create' ? '' : null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [view, setView] = useState<DocumentMode>('rich');
  const [richBytes, setRichBytes] = useState<number | null>(null);
  const [sourceNotice, setSourceNotice] = useState('');
  const [richWarning, setRichWarning] = useState(false);
  const [theme, setTheme] = useState(savedTheme);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [versions, setVersions] = useState<{ canRestore: boolean }>();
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
        if (response.contentId === contentId) {
          setOriginalText(response.markdown);
          setDraft(response.markdown);
        } else setLoadError('便签已更新，请关闭后重新打开。');
      },
      () => {
        if (!abort.signal.aborted) setLoadError('无法读取便签，请关闭后重试。');
      },
    );
    return () => abort.abort();
  }, [target, loadMarkdown]);

  const sourceBytes = draft === null ? 0 : new TextEncoder().encode(draft).length;
  const sizeExceeded =
    (view === 'rich' ? (richBytes ?? sourceBytes) : sourceBytes) > MAX_MARKDOWN_BYTES;
  const canSave =
    draft !== null && !sizeExceeded && !saving && (view !== 'rich' || richBytes !== null);
  const latestNode =
    target.kind === 'edit' && board.nodes.find((node) => node.id === target.node.id);
  const conflict = feedback?.result.kind === 'conflict' ? feedback : null;

  async function apply(operation: Operation, revision: number) {
    if (writePending.current || (operation === 'save' && !canSave)) return;
    const rendered =
      operation === 'save' && view === 'rich' ? readRichDraft.current?.() : undefined;
    if (rendered && !rendered.safe) {
      setRichWarning(true);
      return;
    }
    const markdown = rendered?.markdown ?? draft ?? '';
    if (operation === 'save' && new TextEncoder().encode(markdown).length > MAX_MARKDOWN_BYTES)
      return;
    writePending.current = true;
    setSaving(true);
    setConfirmDelete(false);
    setComparison(null);
    try {
      let result: SaveResult;
      if (operation === 'delete' && target.kind === 'edit') {
        result = await actions.deleteNode(target.node.id, revision);
      } else if (target.kind === 'create') {
        const position =
          target.view && !target.zone && revision !== target.revision
            ? notePosition(board, target.view, target.position)
            : target.position;
        if (!position) {
          setFeedback({
            operation,
            result: { kind: 'failed', message: '原视口已无空位，请复制草稿后重新选择落点。' },
          });
          return;
        }
        result = await actions.createMarkdown({
          id: target.id,
          ...position,
          ...(target.zone && { zoneId: target.zone.id }),
          markdown,
          ...(appearance === 'paper' ? {} : { appearance }),
          expectedRevision: revision,
        });
      } else {
        result = await actions.updateMarkdown(target.node.id, {
          markdown,
          expectedRevision: revision,
          ...(appearance === originalAppearance ? {} : { appearance }),
        });
      }
      if (result.kind === 'saved') {
        if (target.kind === 'create') onCreated?.(target.id, result);
        close();
      } else setFeedback({ operation, result });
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

  function changeTheme(value: ReadingTheme) {
    setTheme(value);
    try {
      localStorage.setItem(readingThemePreference, value);
    } catch {
      // The current view still uses the selected theme.
    }
  }

  function changeView(mode: DocumentMode) {
    ask(undefined);
    if (view === mode) return;
    if (view === 'rich') {
      const rendered = readRichDraft.current?.();
      if (rendered && !rendered.safe) {
        setRichWarning(true);
        return;
      }
      if (rendered) setDraft(rendered.markdown);
    }
    if (mode === 'rich') {
      setSourceNotice('');
      setRichBytes(null);
    }
    setRichWarning(false);
    setView(mode);
  }

  function hasDraftChanges() {
    const rendered = view === 'rich' ? readRichDraft.current?.() : undefined;
    return (
      (rendered?.markdown ?? draft) !== originalText ||
      rendered?.safe === false ||
      appearance !== originalAppearance
    );
  }

  function requestClose() {
    if (saving) return;
    if (confirmDiscard) setConfirmDiscard(false);
    else if (hasDraftChanges()) setConfirmDiscard(true);
    else close();
  }

  const editor = (
    <dialog
      ref={dialog}
      aria-labelledby="note-editor-title"
      className="note-editor"
      data-desktop-editing
      data-desktop-busy={saving}
      onCancel={(event) => {
        event.preventDefault();
        requestClose();
      }}
      onKeyDownCapture={(event) => {
        // ProseMirror consumes Escape before it can dispatch the dialog's cancel event.
        if (
          event.key === 'Escape' &&
          !event.nativeEvent.isComposing &&
          event.target instanceof HTMLElement &&
          event.target.isContentEditable
        ) {
          event.preventDefault();
          requestClose();
        }
      }}
    >
      <form onSubmit={submit}>
        <header className="note-editor-heading">
          <h2 id="note-editor-title">
            {target.kind === 'create' ? '新建 Markdown 便签' : '编辑 Markdown 便签'}
          </h2>
          {target.kind === 'create' && target.zone && <p>加入分区「{target.zone.title}」</p>}
          {target.kind === 'edit' && target.node.name && <p>{target.node.name}</p>}
        </header>
        <div className="note-editor-toolbar">
          <div className="note-editor-views" role="group" aria-label="编辑器布局">
            {(Object.keys(documentModes) as DocumentMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                data-view-mode={mode}
                aria-pressed={view === mode}
                disabled={saving}
                onClick={() => changeView(mode)}
              >
                {documentModes[mode]}
              </button>
            ))}
          </div>
          <label>
            便签质感{' '}
            <select
              value={appearance}
              onChange={(event) => setAppearance(NoteAppearance.parse(event.target.value))}
            >
              {NoteAppearance.options.map((option) => (
                <option key={option} value={option}>
                  {appearanceLabels[option]}
                </option>
              ))}
            </select>
          </label>
          <label>
            阅读皮肤{' '}
            <select
              value={theme}
              onChange={(event) => changeTheme(event.target.value as ReadingTheme)}
            >
              {Object.entries(readingThemes).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {sourceNotice && (
          <p role="status" className="note-source-notice">
            {sourceNotice}
          </p>
        )}
        {richWarning && (
          <div className="note-source-notice">
            <p role="alert">
              这次编辑无法可靠转换成 Markdown。可先复制正文改动，再回到切换前的源码。
            </p>
            <button
              type="button"
              onClick={() => {
                setRichWarning(false);
                setView('source');
              }}
            >
              打开切换前的源码
            </button>
          </div>
        )}
        {prompt && references && !saving && (
          <ReferencePicker
            access={references}
            current={board.boardId}
            source={target.kind === 'edit' ? target.node.id : target.id}
            prompt={prompt}
            close={() => ask(undefined)}
          />
        )}
        {draft === null ? (
          <p role="status">{loadError ?? '正在读取原文'}</p>
        ) : view === 'rich' ? (
          <Suspense fallback={<p role="status">正在加载正文编辑器</p>}>
            <RichNoteEditor
              source={draft}
              disabled={saving}
              theme={theme}
              readDraft={readRichDraft}
              ask={ask}
              change={(markdown) => {
                setRichWarning(false);
                setRichBytes(new TextEncoder().encode(markdown).length);
              }}
              fallback={(message) => {
                setSourceNotice(message);
                setView('source');
              }}
            />
          </Suspense>
        ) : (
          <div className="note-editor-columns" data-view={view}>
            <div className="note-editor-pane note-editor-source" hidden={view === 'preview'}>
              <label htmlFor="note-source">Markdown 原文</label>
              <textarea
                id="note-source"
                value={draft}
                disabled={saving}
                onChange={(event) => {
                  const input = event.currentTarget;
                  const { value, selectionStart: end } = input;
                  setDraft(value);
                  const query = referenceQuery(value.slice(Math.max(0, end - 184), end));
                  ask(
                    query === undefined
                      ? undefined
                      : {
                          query,
                          insert(url, description) {
                            if (input.value !== value) return;
                            const label = description.replace(/[!-/:-@[-`{-~]/g, '\\$&');
                            const token = '[' + label + '](' + url + ')';
                            const start = end - query.length - 4;
                            setDraft(value.slice(0, start) + token + value.slice(end));
                            requestAnimationFrame(() => {
                              input.focus();
                              input.setSelectionRange(start + token.length, start + token.length);
                            });
                          },
                        },
                  );
                }}
                spellCheck={false}
              />
            </div>
            <section
              className="note-editor-pane note-editor-reading"
              aria-label="实时预览"
              hidden={view === 'source'}
            >
              <h3>实时预览</h3>
              <div className="note-editor-preview" data-reading={theme}>
                {sizeExceeded ? (
                  <p>便签超过 128 KiB。</p>
                ) : (
                  <MarkdownPreview text={previewDraft ?? ''} theme={theme} />
                )}
              </div>
            </section>
          </div>
        )}
        {view === 'rich' && sizeExceeded && <p role="alert">便签超过 128 KiB。</p>}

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
                      {conflict.operation === 'save' ? '保存草稿到当前版本' : '确认移入回收站'}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        )}

        <div className="note-editor-actions">
          {confirmDiscard && <p role="alert">草稿尚未保存。点击「放弃」退出，或继续编辑。</p>}
          {target.kind === 'edit' && (
            <button
              type="button"
              disabled={saving || draft === null}
              onClick={() => {
                setVersions({ canRestore: !hasDraftChanges() });
              }}
            >
              便签版本
            </button>
          )}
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
                确认移入回收站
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

  return (
    <>
      {editor}
      {versions && target.kind === 'edit' && (
        <NoteVersionsDialog
          id={target.node.id}
          revision={board.revision}
          canRestore={versions.canRestore}
          actions={actions}
          close={() => setVersions(undefined)}
          restored={close}
        />
      )}
    </>
  );
}
