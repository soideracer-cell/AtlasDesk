import {
  BOARDS_PATH,
  BoardList,
  BoardSummary,
  BoardTitleConflict,
  MAX_NODES,
} from '@atlasdesk/shared';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { version as appVersion } from '../package.json';
import { AgentConnection } from './agent/AgentConnection.js';
import { localHeaders } from './api/local-headers.js';
import { beginWrite, installDesktopCloseStatus } from './desktop-close.js';
import { useBoard } from './api/use-board.js';
import { Canvas } from './canvas/Canvas.js';
import { usePopupDismissal } from './workspace/use-popup-dismissal.js';
import { OperationHistoryDialog } from './workspace/OperationHistoryDialog.js';
import { TrashDialog } from './workspace/TrashDialog.js';
import { DataHealthDialog } from './workspace/DataHealthDialog.js';

const TransferCardsDialog = lazy(() => import('./workspace/TransferCardsDialog.js'));
const TransferUndoDialog = lazy(() => import('./workspace/TransferUndoDialog.js'));

const uiSessionPath = '/api/v1/ui-session';
const lastBoardKey = 'atlasdesk.last-board';
const startup = (async () => {
  const ticket = /^#launch=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
  if (location.hash.startsWith('#launch='))
    history.replaceState(null, '', location.pathname + location.search);
  try {
    if (ticket) {
      const result = await fetch(`${uiSessionPath}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket }),
        signal: AbortSignal.timeout(5000),
      });
      if (result.ok) return true;
    }
    return (await fetch(uiSessionPath, { signal: AbortSignal.timeout(5000) })).ok;
  } catch {
    return false;
  }
})();

export function App() {
  useLayoutEffect(installDesktopCloseStatus, []);
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    let active = true;
    void startup.then((connected) => {
      if (active) setToken(connected ? '' : null);
    });
    return () => {
      active = false;
    };
  }, []);
  const onExpired = useCallback(() => {
    setExpired(true);
    setToken(null);
  }, []);

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const next = new FormData(event.currentTarget).get('token');
    if (typeof next === 'string' && next.trim()) {
      setExpired(false);
      setToken(next.trim());
    }
  }

  async function disconnect() {
    if (token === '') {
      await fetch(uiSessionPath, { method: 'DELETE', signal: AbortSignal.timeout(3000) }).catch(
        () => undefined,
      );
    }
    setToken(null);
  }

  return (
    <main className="desktop">
      {token === undefined ? (
        <div className="desktop-center" role="status">
          正在打开画布…
        </div>
      ) : token !== null ? (
        <Session token={token} onExpired={onExpired} onDisconnect={() => void disconnect()} />
      ) : (
        <>
          <header className="desktop-header">
            <h1>AtlasDesk</h1>
          </header>
          <div className="desktop-center">
            <form className="connect-panel" onSubmit={connect} autoComplete="off">
              <h2>打开本机画布</h2>
              <label htmlFor="ui-token">UI token</label>
              <input id="ui-token" name="token" type="password" required spellCheck={false} />
              <p>从启动 AtlasDesk 的终端复制 UI token。</p>
              {expired && <p role="alert">凭据无效或已失效。</p>}
              <button type="submit">连接画布</button>
            </form>
          </div>
        </>
      )}
    </main>
  );
}

interface SessionProps {
  token: string;
  onExpired: () => void;
  onDisconnect: () => void;
}

function preferredBoard() {
  try {
    return localStorage.getItem(lastBoardKey);
  } catch {
    return null;
  }
}

interface RenameDraft {
  title: string;
  expectedTitle: string;
  problem: string;
}

function Session({ token, onExpired, onDisconnect }: SessionProps) {
  const [library, setLibrary] = useState<ReturnType<typeof BoardList.parse> | null>(null);
  const [selectedId, setSelectedId] = useState(preferredBoard);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState('');
  const [boardMenu, setBoardMenu] = useState<'closed' | 'actions' | RenameDraft>('closed');
  const [renaming, setRenaming] = useState(false);
  const draft = typeof boardMenu === 'object' ? boardMenu : null;
  const controls = usePopupDismissal(
    (name !== null || boardMenu !== 'closed') && !creating && !renaming,
    () => {
      setBoardMenu('closed');
      setName(null);
    },
  );

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(BOARDS_PATH, {
          headers: localHeaders(token),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error('Could not load boards');
        const next = BoardList.parse(await response.json());
        if (!controller.signal.aborted) setLibrary(next);
      } catch {
        if (!controller.signal.aborted) setLoadFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [token, onExpired, attempt]);

  const [initialCard, targetCard] = useState<string>();
  const [initialAccess, targetAccess] = useState(false);
  function select(id: string, card?: string, manageAccess = false) {
    targetCard(card);
    targetAccess(manageAccess);
    setSelectedId(id);
    setBoardMenu('closed');
    try {
      localStorage.setItem(lastBoardKey, id);
    } catch {
      /* The current tab still works. */
    }
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    const title = name?.trim();
    if (!title || creating) return;
    setCreating(true);
    const finish = beginWrite();
    setProblem('');
    try {
      const headers = localHeaders(token);
      headers.set('Content-Type', 'application/json');
      const response = await fetch(BOARDS_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title }),
      });
      if (response.status === 401) return onExpired();
      if (!response.ok) throw new Error('Could not create board');
      const board = BoardSummary.parse(await response.json());
      setLibrary((current) => current && { ...current, boards: [...current.boards, board] });
      select(board.id);
      setName(null);
    } catch {
      setProblem('未确认新画布是否创建成功，请核对列表后再试。');
      setAttempt((value) => value + 1);
    } finally {
      setCreating(false);
      finish();
    }
  }

  function updateBoardTitle({ id, title }: BoardSummary) {
    setLibrary(
      (current) =>
        current && {
          ...current,
          boards: current.boards.map((board) => (board.id === id ? { ...board, title } : board)),
        },
    );
  }

  async function renameBoard(event: FormEvent<HTMLFormElement>, id: string) {
    event.preventDefault();
    if (!draft || renaming) return;
    const title = draft.title.trim();
    if (!title || title === draft.expectedTitle) return;
    setRenaming(true);
    const finish = beginWrite();
    setBoardMenu({ ...draft, problem: '' });
    try {
      const headers = localHeaders(token);
      headers.set('Content-Type', 'application/json');
      const response = await fetch(`${BOARDS_PATH}/${id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ title, expectedTitle: draft.expectedTitle }),
      });
      if (response.status === 401) return onExpired();
      if (response.status === 409) {
        const { currentTitle } = BoardTitleConflict.parse(await response.json()).error;
        updateBoardTitle({ id, title: currentTitle });
        setBoardMenu({
          ...draft,
          expectedTitle: currentTitle,
          problem: `当前名称已改为「${currentTitle}」。请确认后再保存。`,
        });
        return;
      }
      if (!response.ok) throw new Error('Could not rename board');
      updateBoardTitle(BoardSummary.parse(await response.json()));
      setBoardMenu('closed');
    } catch {
      setBoardMenu({ ...draft, problem: '未确认改名是否成功，请核对画布名称后重试。' });
      setAttempt((value) => value + 1);
    } finally {
      setRenaming(false);
      finish();
    }
  }

  if (!library)
    return (
      <>
        <header className="desktop-header">
          <h1>AtlasDesk</h1>
          <button type="button" onClick={onDisconnect}>
            断开连接
          </button>
        </header>
        <div className="desktop-center" role="status">
          {loadFailed ? (
            <div>
              无法读取画布列表。
              <button
                type="button"
                onClick={() => {
                  setLoadFailed(false);
                  setAttempt((value) => value + 1);
                }}
              >
                重试
              </button>
            </div>
          ) : (
            '正在读取画布…'
          )}
        </div>
      </>
    );

  const active =
    library.boards.find(({ id }) => id === selectedId) ??
    library.boards.find(({ id }) => id === library.defaultBoardId);
  if (!active)
    return (
      <div className="desktop-center" role="alert">
        默认画布无法读取。
      </div>
    );

  return (
    <BoardSession
      key={active.id}
      token={token}
      onExpired={onExpired}
      onDisconnect={onDisconnect}
      boardId={active.id}
      boardTitle={active.title}
      boards={library.boards}
      copyTargets={library.boards.filter(({ id }) => id !== active.id)}
      selectBoard={select}
      initialCard={initialCard}
      initialAccess={initialAccess}
      boardControls={(
        openAgent,
        openTransferCards,
        openTransferUndo,
        openHistory,
        openTrash,
        openHealth,
      ) => (
        <div
          className="workspace-identity"
          ref={controls}
          data-desktop-editing={name !== null || !!draft}
        >
          <h1 className="workspace-brand">
            <span className="workspace-brand-mark" aria-hidden="true" />
            AtlasDesk
          </h1>
          <label className="board-switcher">
            <span>画布</span>
            <select
              value={active.id}
              title={active.title}
              disabled={creating || renaming}
              onChange={(event) => select(event.target.value)}
            >
              {library.boards.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
            <span className="workspace-chevron" aria-hidden="true" />
          </label>
          <button
            type="button"
            className="board-menu-trigger"
            aria-label="画布菜单"
            title="画布菜单"
            aria-expanded={boardMenu !== 'closed'}
            onClick={() => {
              setBoardMenu(boardMenu === 'closed' ? 'actions' : 'closed');
              setName(null);
            }}
            disabled={creating || renaming}
          >
            ⋯
          </button>
          <button
            type="button"
            className="new-board-trigger"
            aria-label="新建画布"
            title="新建画布"
            aria-expanded={name !== null}
            onClick={() => {
              setName(name === null ? '' : null);
              setProblem('');
              setBoardMenu('closed');
            }}
            disabled={creating || renaming}
          >
            <span aria-hidden="true">＋</span>
            <span>新建画布</span>
          </button>
          {name !== null && (
            <form
              className="workspace-popup workspace-form board-popup"
              onSubmit={(event) => void create(event)}
            >
              <label>
                画布名称{' '}
                <input
                  value={name}
                  maxLength={80}
                  onChange={(event) => setName(event.target.value)}
                  disabled={creating}
                  autoFocus
                  required
                />
              </label>
              <button
                type="submit"
                className="workspace-primary"
                disabled={creating || !name.trim()}
              >
                {creating ? '正在创建…' : '创建画布'}
              </button>
              {problem && <p role="alert">{problem}</p>}
            </form>
          )}
          {boardMenu === 'actions' && (
            <div
              className="workspace-popup workspace-menu board-popup"
              role="group"
              aria-label="画布操作"
            >
              <small className="workspace-version">AtlasDesk v{appVersion}</small>
              <button
                type="button"
                onClick={() =>
                  setBoardMenu({ title: active.title, expectedTitle: active.title, problem: '' })
                }
              >
                重命名
              </button>
              <button
                type="button"
                disabled={!openAgent}
                onClick={() => {
                  setBoardMenu('closed');
                  openAgent?.();
                }}
              >
                连接 Agent
              </button>
              {(['copy', 'move'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={!openTransferCards}
                  onClick={() => {
                    setBoardMenu('closed');
                    openTransferCards?.(mode);
                  }}
                >
                  {mode === 'move' ? '移动到画布' : '复制到画布'}
                </button>
              ))}
              <button
                type="button"
                disabled={!openTransferUndo}
                onClick={() => {
                  setBoardMenu('closed');
                  openTransferUndo?.();
                }}
              >
                撤销跨画布操作
              </button>
              <button
                type="button"
                disabled={!openHistory}
                onClick={() => {
                  setBoardMenu('closed');
                  openHistory?.();
                }}
              >
                操作历史
              </button>
              <button
                type="button"
                disabled={!openTrash}
                onClick={() => {
                  setBoardMenu('closed');
                  openTrash?.();
                }}
              >
                回收站
              </button>
              <button
                type="button"
                disabled={!openHealth}
                onClick={() => {
                  setBoardMenu('closed');
                  openHealth?.();
                }}
              >
                数据健康
              </button>
            </div>
          )}
          {draft && (
            <form
              className="workspace-popup workspace-form board-popup"
              onSubmit={(event) => void renameBoard(event, active.id)}
            >
              <label>
                新名称{' '}
                <input
                  value={draft.title}
                  maxLength={80}
                  onChange={(event) => setBoardMenu({ ...draft, title: event.target.value })}
                  disabled={renaming}
                  autoFocus
                  required
                />
              </label>
              <div className="workspace-form-actions">
                <button
                  type="submit"
                  className="workspace-primary"
                  disabled={
                    renaming || !draft.title.trim() || draft.title.trim() === draft.expectedTitle
                  }
                >
                  {renaming ? '正在保存…' : '保存名称'}
                </button>
                <button type="button" onClick={() => setBoardMenu('closed')} disabled={renaming}>
                  取消
                </button>
              </div>
              {draft.problem && <p role="alert">{draft.problem}</p>}
            </form>
          )}
        </div>
      )}
    />
  );
}

function BoardSession({
  token,
  onExpired,
  onDisconnect,
  boardId,
  boardTitle,
  boards,
  copyTargets,
  selectBoard,
  initialCard,
  initialAccess,
  boardControls,
}: SessionProps & {
  boardId: string;
  boardTitle: string;
  boards: readonly BoardSummary[];
  copyTargets: readonly BoardSummary[];
  initialCard?: string;
  initialAccess: boolean;
  selectBoard: (id: string, card?: string, manageAccess?: boolean) => void;
  boardControls: (
    openAgent: (() => void) | null,
    openTransferCards: ((mode: 'copy' | 'move') => void) | null,
    openTransferUndo: (() => void) | null,
    openHistory: (() => void) | null,
    openTrash: (() => void) | null,
    openHealth: (() => void) | null,
  ) => ReactNode;
}) {
  const { board, connection, actions } = useBoard(token, onExpired, boardId);
  const [showAgentConnection, setShowAgentConnection] = useState<'connect' | 'manage' | null>(
    initialAccess ? 'manage' : null,
  );
  const manageAuthorization = (target: string) => {
    if (target === boardId) setShowAgentConnection('manage');
    else selectBoard(target, undefined, true);
  };
  const [transfer, setTransfer] = useState<{
    mode: 'copy' | 'move';
    ids: readonly string[];
    sourceZoneId?: string;
  } | null>(null);
  function openTransfer(mode: 'copy' | 'move', ids: readonly string[], sourceZoneId?: string) {
    setTransfer({ mode, ids, ...(sourceZoneId && { sourceZoneId }) });
  }
  const [showTransferUndo, setShowTransferUndo] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showTrash, setShowTrash] = useState(false);
  const [showHealth, setShowHealth] = useState(false);
  const [historyFeedback, setHistoryFeedback] = useState('');
  const controls = (fromSelection: ((mode: 'copy' | 'move') => void) | null) =>
    boardControls(
      board ? () => setShowAgentConnection('connect') : null,
      fromSelection,
      board && copyTargets.length ? () => setShowTransferUndo(true) : null,
      board ? () => setShowHistory(true) : null,
      board ? () => setShowTrash(true) : null,
      board ? () => setShowHealth(true) : null,
    );

  useEffect(() => {
    if (!board) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.altKey ||
        !(event.ctrlKey || event.metaKey)
      )
        return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])',
        )
      )
        return;
      if (document.querySelector('dialog[open]')) return;
      const action = key === 'y' || event.shiftKey ? 'redo' : 'undo';
      event.preventDefault();
      void actions.applyHistory({ action, expectedRevision: board.revision }).then((result) => {
        if (result.kind === 'saved')
          setHistoryFeedback(action === 'undo' ? '已撤销。' : '已重做。');
        else if (result.kind === 'failed') setHistoryFeedback(result.message);
        else setHistoryFeedback('画布已更新，请重试。');
      });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [actions, board]);
  const sessionControls = (
    <div className="desktop-session">
      {board && (
        <span className="board-capacity">
          {board.nodes.length} / {MAX_NODES} 张卡片
        </span>
      )}
      <span className="workspace-connection" role="status" data-connection={connection}>
        {connection === 'connecting'
          ? '正在读取画布'
          : connection === 'ready'
            ? '已连接'
            : '连接中断，正在重试'}
      </span>
      {historyFeedback && <span role="status">{historyFeedback}</span>}
      <button type="button" onClick={onDisconnect}>
        断开连接
      </button>
    </div>
  );
  return (
    <>
      {board ? (
        <Canvas
          openTransfer={copyTargets.length ? openTransfer : undefined}
          token={token}
          board={board}
          actions={actions}
          navigation={{
            boards,
            selectBoard,
            initialCard,
            openTrash: () => setShowTrash(true),
            manageAuthorization,
          }}
          boardControls={controls}
          sessionControls={sessionControls}
        />
      ) : (
        <header className="desktop-header workspace-header">
          {controls(null)}
          {sessionControls}
        </header>
      )}
      {showAgentConnection && (
        <AgentConnection
          token={token}
          boardId={boardId}
          boardTitle={boardTitle}
          onExpired={onExpired}
          initialAccess={showAgentConnection === 'manage'}
          close={() => setShowAgentConnection(null)}
        />
      )}
      {showHistory && board && (
        <OperationHistoryDialog
          revision={board.revision}
          load={actions.loadHistory}
          apply={actions.applyHistory}
          close={() => setShowHistory(false)}
          openTransfers={
            copyTargets.length
              ? () => {
                  setShowHistory(false);
                  setShowTransferUndo(true);
                }
              : undefined
          }
        />
      )}
      {showTrash && board && (
        <TrashDialog
          revision={board.revision}
          load={actions.loadTrash}
          apply={actions.applyTrash}
          close={() => setShowTrash(false)}
        />
      )}
      {showHealth && (
        <DataHealthDialog token={token} onExpired={onExpired} close={() => setShowHealth(false)} />
      )}
      {transfer && board && (
        <Suspense fallback={null}>
          <TransferCardsDialog
            mode={transfer.mode}
            initialIds={transfer.ids}
            sourceZoneId={transfer.sourceZoneId}
            board={board}
            boards={copyTargets}
            token={token}
            onExpired={onExpired}
            close={() => setTransfer(null)}
            openBoard={selectBoard}
          />
        </Suspense>
      )}
      {showTransferUndo && (
        <Suspense fallback={null}>
          <TransferUndoDialog
            boardId={boardId}
            boards={[{ id: boardId, title: boardTitle }, ...copyTargets]}
            token={token}
            onExpired={onExpired}
            close={() => setShowTransferUndo(false)}
          />
        </Suspense>
      )}
    </>
  );
}
