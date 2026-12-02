import { useCallback, useState, type FormEvent } from 'react';
import { useBoard } from './api/use-board.js';
import { Canvas } from './canvas/Canvas.js';

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);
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

  return (
    <main className="desktop">
      {token ? (
        <Session token={token} onExpired={onExpired} onDisconnect={() => setToken(null)} />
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
          <button type="button" onClick={onDisconnect}>
            断开连接
          </button>
        </div>
      </header>
      {board && <Canvas key={board.boardId} board={board} actions={actions} />}
    </>
  );
}
