import { useEffect, useMemo, useRef, useState } from 'react';
import type { BoardState, MaterialHealth, LinkCheck } from '@atlasdesk/shared';
import type { BoardActions } from '../api/use-board.js';
import type { LinkTimes } from './bookmarks.js';
import { categories, findings, unusedDays, type HealthTarget } from './material-health.js';
import './material-health.css';

const inboxStatus = {
  ready: '',
  missing: 'Inbox 目录不存在',
  disabled: '未配置磁盘 Inbox',
  partial: 'Inbox 扫描不完整，部分目录无法读取或已达到扫描上限',
};
const pageSize = 40;
function loadIgnored(key: string) {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (Array.isArray(values) && values.every((v) => typeof v === 'string'))
      return new Set<string>(values);
  } catch {
    /* Local storage is optional. */
  }
  return new Set<string>();
}
export default function MaterialHealthDialog({
  board,
  times,
  reveal,
  inspect,
  check,
  locate,
  close,
}: {
  board: BoardState;
  times: ReadonlyMap<string, LinkTimes>;
  reveal: BoardActions['revealInbox'];
  inspect: BoardActions['inspectMaterials'];
  check: BoardActions['checkLink'];
  locate: (target: HealthTarget) => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const network = useRef<AbortController | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [scan, setScan] = useState<{ report: MaterialHealth; time: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [checks, setChecks] = useState(new Map<string, LinkCheck>());
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState('');
  const [consent, setConsent] = useState(false);
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(pageSize);
  const key = 'atlasdesk.health.ignored.' + board.boardId;
  const [ignored, setIgnored] = useState(() => loadIgnored(key));
  const [showIgnored, setShowIgnored] = useState(false);
  const [temporary, setTemporary] = useState(false);
  const links = useMemo(() => board.nodes.filter((n) => n.kind === 'link'), [board.nodes]);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      network.current?.abort();
      element.close();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void inspect(controller.signal).then(
      (report) => {
        if (!controller.signal.aborted) setScan({ report, time: Date.now() });
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [inspect, attempt]);
  const stale =
    !!scan && (scan.report.boardId !== board.boardId || scan.report.revision !== board.revision);
  useEffect(() => {
    if (stale) network.current?.abort();
  }, [stale]);
  const rows = useMemo(
    () => (scan && !stale ? findings(board, scan.report, times, checks, scan.time) : []),
    [board, scan, stale, times, checks],
  );
  const visible = rows.filter((row) => ignored.has(row.key) === showIgnored);
  const counts = new Map<string, number>();
  for (const row of visible) counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
  const term = query.trim().toLowerCase();
  const filtered = visible.filter(
    (row) =>
      (!filter || row.category === filter) &&
      (row.title + ' ' + row.detail).toLowerCase().includes(term),
  );
  function toggle(id: string) {
    const next = new Set(ignored);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setIgnored(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }
  function rescan() {
    setFailed(false);
    setScan(null);
    setChecks(new Map());
    setStatus('');
    setConsent(false);
    setAttempt((n) => n + 1);
  }
  async function run(ids: string[]) {
    if (!consent || network.current || !scan || stale) return;
    const controller = new AbortController();
    network.current = controller;
    setRunning(true);
    let done = 0;
    try {
      for (const id of ids) {
        controller.signal.throwIfAborted();
        setStatus(`正在检查 ${done + 1} / ${ids.length}`);
        const result = await check(id, scan.report.revision, controller.signal);
        controller.signal.throwIfAborted();
        setChecks((previous) => new Map(previous).set(id, result));
        done++;
        if (result.outcome === 'busy') {
          setStatus('另一个检查正在运行，请稍后重试。');
          return;
        }
      }
      setStatus(`本次已检查 ${done} 条网址`);
    } catch {
      setStatus(
        controller.signal.aborted ? `已取消，完成 ${done} 条` : '检查中断，请复查画布后重试。',
      );
    } finally {
      network.current = null;
      setRunning(false);
    }
  }
  return (
    <dialog
      className="link-title-dialog material-report"
      ref={dialog}
      aria-label="收件箱与资料健康"
      onCancel={close}
    >
      <header className="link-title-heading">
        <h2>收件箱与资料健康</h2>
        <button type="button" onClick={close}>
          关闭
        </button>
      </header>
      <div className="report-controls">
        <button type="button" disabled={running || (!scan && !failed)} onClick={rescan}>
          离线复查
        </button>
        <small>
          仅检查，不移动或清理资料。长期未用依据本浏览器至少 {unusedDays}{' '}
          天前的打开记录，未知时间不计。
        </small>
      </div>
      {failed ? (
        <p role="alert">无法完成离线扫描，请重试。</p>
      ) : stale ? (
        <p role="alert">画布已更新，请离线复查。</p>
      ) : !scan ? (
        <p role="status">正在离线扫描…</p>
      ) : (
        <>
          {inboxStatus[scan.report.inbox.state] && (
            <p role="status">{inboxStatus[scan.report.inbox.state]}</p>
          )}
          <div className="report-network">
            <label>
              <input
                type="checkbox"
                checked={consent}
                disabled={running}
                onChange={(e) => setConsent(e.target.checked)}
              />
              允许联网检查
            </label>
            <small>会向当前画布的目标网站发送请求，每秒最多一次。不会刷新卡片或保存网页。</small>
            <div className="report-controls">
              {running ? (
                <button type="button" onClick={() => network.current?.abort()}>
                  取消检查
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!consent || !links.length}
                  onClick={() => void run(links.map((n) => n.id))}
                >
                  检查全部网址（{links.length}）
                </button>
              )}
              <span role="status">{status}</span>
            </div>
          </div>
          <div className="report-controls">
            <select
              aria-label="报告分类"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setLimit(pageSize);
              }}
            >
              <option value="">全部（{visible.length}）</option>
              {Object.entries(categories).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}（{counts.get(id) ?? 0}）
                </option>
              ))}
            </select>
            <input
              type="search"
              aria-label="筛选报告"
              value={query}
              placeholder="标题、网址或文件路径"
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(pageSize);
              }}
            />
            <button
              type="button"
              aria-pressed={showIgnored}
              onClick={() => {
                setShowIgnored(!showIgnored);
                setLimit(pageSize);
              }}
            >
              {showIgnored ? '返回待处理' : '已忽略'}（
              {showIgnored ? visible.length : rows.length - visible.length}）
            </button>
          </div>
          {temporary && <small>浏览器存储不可用，忽略设置仅在本次面板有效。</small>}
          <ul aria-label="资料检查结果">
            {filtered.slice(0, limit).map((row) => (
              <li key={row.key}>
                <div>
                  <small>{categories[row.category]}</small>
                  <strong>{row.title}</strong>
                  <span>{row.detail}</span>
                </div>
                <div className="report-controls">
                  {row.category === 'inbox' && scan.report.canReveal && (
                    <button
                      type="button"
                      onClick={() =>
                        void reveal(row.title).catch(() => setStatus('无法定位原件，请离线复查。'))
                      }
                    >
                      在文件夹中定位
                    </button>
                  )}
                  {row.online && row.target && (
                    <button
                      type="button"
                      disabled={!consent || running}
                      onClick={() => void run([row.target!.id])}
                    >
                      重试
                    </button>
                  )}
                  {row.target && (
                    <button type="button" onClick={() => locate(row.target!)}>
                      定位
                    </button>
                  )}
                  {row.other && (
                    <button type="button" onClick={() => locate(row.other!)}>
                      定位另一项
                    </button>
                  )}
                  <button type="button" onClick={() => toggle(row.key)}>
                    {showIgnored ? '恢复显示' : '忽略'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {!filtered.length && <p>没有符合条件的记录。</p>}
          {filtered.length > limit && (
            <button type="button" onClick={() => setLimit(limit + pageSize)}>
              加载更多（剩余 {filtered.length - limit} 项）
            </button>
          )}
        </>
      )}
    </dialog>
  );
}
