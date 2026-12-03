import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AgentConnection } from './agent/AgentConnection.js';
import { useBoard } from './api/use-board.js';
import { Canvas } from './canvas/Canvas.js';

const uiSessionPath = '/api/v1/ui-session';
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

function Session({
  token,
  onExpired,
  onDisconnect,
}: {
  token: string;
  onExpired: () => void;
  onDisconnect: () => void;
}) {
  const { board, connection, actions } = useBoard(token, onExpired);
  const [showAgentConnection, setShowAgentConnection] = useState(false);
  return (
    <>
      <header className="desktop-header">
        <h1>AtlasDesk</h1>
        <div className="desktop-session">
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
          onExpired={onExpired}
          close={() => setShowAgentConnection(false)}
        />
      )}
    </>
  );
}
