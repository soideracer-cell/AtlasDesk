import { BOARDS_PATH, BoardList, BoardSummary, MAX_NODES } from '@atlasdesk/shared';
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { AgentConnection } from './agent/AgentConnection.js';
import { localHeaders } from './api/local-headers.js';
import { useBoard } from './api/use-board.js';
import { Canvas } from './canvas/Canvas.js';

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

function Session({ token, onExpired, onDisconnect }: SessionProps) {
  const [library, setLibrary] = useState<ReturnType<typeof BoardList.parse> | null>(null);
  const [selectedId, setSelectedId] = useState(preferredBoard);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState('');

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

  function select(id: string) {
    setSelectedId(id);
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
      boardControls={
        <div className="board-controls">
          <label>
            画布{' '}
            <select
              value={active.id}
              disabled={creating}
              onChange={(event) => select(event.target.value)}
            >
              {library.boards.map(({ id, title }) => (
                <option key={id} value={id}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            aria-expanded={name !== null}
            onClick={() => {
              setName(name === null ? '' : null);
              setProblem('');
            }}
            disabled={creating}
          >
            新建画布
          </button>
          {name !== null && (
            <form className="board-create" onSubmit={(event) => void create(event)}>
              <label>
                画布名称{' '}
                <input
                  value={name}
                  maxLength={80}
                  onChange={(event) => setName(event.target.value)}
                  disabled={creating}
                  required
                />
              </label>
              <button type="submit" disabled={creating || !name.trim()}>
                {creating ? '正在创建…' : '创建画布'}
              </button>
              {problem && <p role="alert">{problem}</p>}
            </form>
          )}
        </div>
      }
    />
  );
}

function BoardSession({
  token,
  onExpired,
  onDisconnect,
  boardId,
  boardTitle,
  boardControls,
}: SessionProps & { boardId: string; boardTitle: string; boardControls: ReactNode }) {
  const { board, connection, actions } = useBoard(token, onExpired, boardId);
  const [showAgentConnection, setShowAgentConnection] = useState(false);
  return (
    <>
      <header className="desktop-header">
        <h1>AtlasDesk</h1>
        {boardControls}
        <div className="desktop-session">
          {board && (
            <span className="board-capacity">
              {board.nodes.length} / {MAX_NODES} 张卡片
            </span>
          )}
          <span role="status">
            {connection === 'connecting'
              ? '正在读取画布'
              : connection === 'ready'
                ? '已连接'
                : '连接中断，正在重试'}
          </span>
          <button type="button" disabled={!board} onClick={() => setShowAgentConnection(true)}>
            连接 Agent
          </button>
          <button type="button" onClick={onDisconnect}>
            断开连接
          </button>
        </div>
      </header>
      {board && <Canvas key={board.boardId} board={board} actions={actions} />}
      {showAgentConnection && (
        <AgentConnection
          token={token}
          boardId={boardId}
          boardTitle={boardTitle}
          onExpired={onExpired}
          close={() => setShowAgentConnection(false)}
        />
      )}
    </>
  );
}
