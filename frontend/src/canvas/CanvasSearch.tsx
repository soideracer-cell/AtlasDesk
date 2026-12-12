import {
  type BoardState,
  type SearchFilters,
  MAX_SEARCH_RESULTS,
  MAX_SEARCH_QUERY_LENGTH,
  type BoardSearchResult,
  type SearchHit,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

type SearchState = {
  query: string;
  revision: number;
  attempt: number;
  result: BoardSearchResult | null;
};

export function CanvasSearch({
  board,
  revision,
  search,
  locate,
}: {
  board: BoardState;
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
  const { boardId } = board;
  const query = value.trim();
  const [filters, setFilters] = useState<SearchFilters>({});
  const [page, setPage] = useState({ revision, offset: 0 });
  const offset = page.revision === revision ? page.offset : 0;
  function change(next: SearchFilters) {
    setFilters(Object.fromEntries(Object.entries(next).filter(([, v]) => !!v)));
    setPage({ revision, offset: 0 });
    setAttempt((a) => a + 1);
  }
  function navigate(offset: number) {
    setPage({ revision, offset });
    setAttempt((a) => a + 1);
  }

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
      void search(query, controller.signal, filters, offset).then(publish, () => publish(null));
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, revision, attempt, search, filters, offset]);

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
              onChange={(event) => {
                setValue(event.target.value);
                navigate(0);
              }}
            />
            <div className="search-conditions">
              <select
                aria-label="搜索类型"
                value={filters.kind ?? ''}
                onChange={(e) =>
                  change({ ...filters, kind: e.target.value as SearchFilters['kind'] })
                }
              >
                <option value="">所有类型</option>
                <option value="markdown">便签</option>
                <option value="link">网页</option>
                <option value="file">文件</option>
                <option value="image">图片</option>
              </select>
              <select
                aria-label="搜索分区"
                value={filters.zoneId ?? ''}
                onChange={(e) => change({ ...filters, zoneId: e.target.value })}
              >
                <option value="">所有分区</option>
                <option value="loose">未分区</option>
                {board.zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.title}
                  </option>
                ))}
              </select>
              <select
                aria-label="搜索标签"
                value={filters.tag ?? ''}
                onChange={(e) => change({ ...filters, tag: e.target.value })}
              >
                <option value="">所有标签</option>
                {board.labeling?.tags.map((t) => (
                  <option key={t.id} value={t.name}>
                    {t.name}
                  </option>
                ))}
              </select>
              <button type="button" onClick={() => change({})}>
                清除条件
              </button>
              <label>
                已保留的操作记录起始日（UTC）
                <input
                  type="date"
                  value={filters.since ?? ''}
                  onChange={(e) => change({ ...filters, since: e.target.value })}
                />
              </label>
            </div>
          </form>
          {result && (offset > 0 || result.truncated) && (
            <div className="search-conditions">
              <button
                type="button"
                disabled={!offset}
                onClick={() => navigate(Math.max(0, offset - MAX_SEARCH_RESULTS))}
              >
                上一页
              </button>
              <span>
                {offset + 1}–{offset + result.hits.length} / {result.total}
              </span>
              <button
                type="button"
                disabled={!result.truncated}
                onClick={() => navigate(offset + MAX_SEARCH_RESULTS)}
              >
                下一页
              </button>
            </div>
          )}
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
                    ? `共 ${result.total} 条结果`
                    : result.hits.length
                      ? `${result.hits.length} 条结果`
                      : '没有匹配项。'}
              </p>
            ))}
          {result?.incomplete && <p role="status">部分 Markdown 无法读取，结果可能不完整。</p>}
          {!!result?.hits.length && (
            <ul className="canvas-search-results" aria-label="搜索结果">
              {result.hits.map((hit) => (
                <li key={`${hit.kind}:${hit.id}`} data-hit-id={hit.id}>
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
