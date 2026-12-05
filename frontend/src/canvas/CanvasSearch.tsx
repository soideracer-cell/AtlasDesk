import { MAX_SEARCH_QUERY_LENGTH, type BoardSearchResult, type SearchHit } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

type SearchState = {
  query: string;
  revision: number;
  attempt: number;
  result: BoardSearchResult | null;
};

export function CanvasSearch({
  boardId,
  revision,
  search,
  locate,
}: {
  boardId: string;
  revision: number;
  search: BoardActions['searchBoard'];
  locate: (hit: SearchHit) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<SearchState | null>(null);
  const query = value.trim();

  useEffect(() => {
    const element = dialog.current;
    if (!open || !element) return;
    element.showModal();
    input.current?.focus();
    return () => element.close();
  }, [open]);

  useEffect(() => {
    if (!open || !query) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const publish = (result: BoardSearchResult | null) => {
        if (!controller.signal.aborted) setState({ query, revision, attempt, result });
      };
      void search(query, controller.signal).then(publish, () => publish(null));
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, revision, attempt, search]);

  const current =
    state?.query === query && state.revision === revision && state.attempt === attempt
      ? state
      : null;
  const result =
    current?.result?.boardId === boardId && current.result.revision === revision
      ? current.result
      : undefined;
  const failed = current?.result === null;

  function choose(hit: SearchHit) {
    dialog.current?.close();
    setOpen(false);
    locate(hit);
  }

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        <span className="workspace-search-mark" aria-hidden="true" />
        搜索画布
      </button>
      {open && (
        <dialog
          className="canvas-search-dialog"
          ref={dialog}
          aria-labelledby="canvas-search-title"
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
        >
          <div className="canvas-search-heading">
            <h2 id="canvas-search-title">搜索当前画布</h2>
            <button type="button" onClick={() => setOpen(false)}>
              关闭
            </button>
          </div>
          <form
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              const first = result?.hits[0];
              if (first) choose(first);
            }}
          >
            <input
              ref={input}
              aria-label="搜索关键词"
              type="search"
              spellCheck={false}
              autoComplete="off"
              placeholder="分区、网址、文件名或 Markdown 正文"
              maxLength={MAX_SEARCH_QUERY_LENGTH}
              value={value}
              onChange={(event) => setValue(event.target.value)}
            />
          </form>
          {query &&
            (failed ? (
              <p role="alert">
                无法搜索当前画布。
                <button type="button" onClick={() => setAttempt((value) => value + 1)}>
                  重试
                </button>
              </p>
            ) : (
              <p role="status">
                {!result
                  ? '正在搜索…'
                  : result.truncated
                    ? `显示前 ${result.hits.length} 条，请缩小搜索范围。`
                    : result.hits.length
                      ? `${result.hits.length} 条结果`
                      : '没有匹配项。'}
              </p>
            ))}
          {result?.incomplete && <p role="status">部分 Markdown 无法读取，结果可能不完整。</p>}
          {!!result?.hits.length && (
            <ul className="canvas-search-results" aria-label="搜索结果">
              {result.hits.map((hit) => (
                <li key={`${hit.kind}:${hit.id}`}>
                  <button type="button" onClick={() => choose(hit)}>
                    <strong>{hit.title}</strong>
                    <small>{hit.kind === 'zone' ? '分区' : (hit.zoneTitle ?? '未分区')}</small>
                    <span>
                      {hit.snippet.before}
                      <mark>{hit.snippet.match}</mark>
                      {hit.snippet.after}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </dialog>
      )}
    </>
  );
}
