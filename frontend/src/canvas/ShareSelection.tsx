import {
  AGENT_ACCESS_PATH,
  AgentAccessResponse,
  SHARE_SELECTION_PATH,
  type CardSelection,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';

type Target = { id: string; label: string };

export function ShareSelection({
  token,
  boardId,
  selection,
  busy,
}: {
  token: string;
  boardId: string;
  selection: CardSelection;
  busy: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  const [message, setMessage] = useState('');
  const [expired, setExpired] = useState(false);
  const [active, setActive] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = () => current.current?.abort();
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, []);
  async function open() {
    setExpired(false);
    setTargets([]);
    setMessage('正在查找连接…');
    dialog.current?.showModal();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      const response = await fetch(AGENT_ACCESS_PATH, {
        headers: localHeaders(token, boardId),
        cache: 'no-store',
        signal: controller.signal,
      });
      const { connections, grants } = AgentAccessResponse.parse(await response.json());
      if (controller.signal.aborted) return;
      setTargets(
        connections.map(({ id, grantId, toolSet }) => ({
          id,
          label:
            (grants.find((g) => g.id === grantId)?.label ??
              (toolSet === 'full' ? '旧版完整连接' : '旧版整理连接')) +
            ' · ' +
            id.slice(0, 8),
        })),
      );
      setMessage(connections.length ? '' : '当前画布没有已授权的在线连接。');
    } catch {
      if (!controller.signal.aborted) setMessage('无法获取连接，请重试。');
    }
  }
  async function start(target: Target) {
    dialog.current?.close();
    const controller = new AbortController();
    current.current = controller;
    const url = SHARE_SELECTION_PATH + '/' + target.id + '/' + crypto.randomUUID();
    const headers = localHeaders(token, boardId);
    headers.set('Content-Type', 'application/json');
    setActive('正在共享…');
    controller.signal.addEventListener(
      'abort',
      () => {
        void fetch(url, { method: 'DELETE', headers, keepalive: true }).catch(() => undefined);
      },
      { once: true },
    );
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify(selection),
      });
      if (!response.ok || !response.body) throw new Error();
      setActive('已共享 ' + response.headers.get('X-Shared-Count') + ' 张给 ' + target.label);
      const reader = response.body.getReader();
      while (!(await reader.read()).done) {
        /* Keep the window-bound response alive. */
      }
    } catch {
      // Aborting the request also closes the server-side share.
    } finally {
      if (current.current === controller) {
        setActive('');
        setExpired(!controller.signal.aborted);
        current.current = null;
      }
    }
  }
  return (
    <>
      {active ? (
        <>
          <span>{active}</span>
          <button type="button" onClick={() => current.current?.abort()}>
            停止共享
          </button>
        </>
      ) : (
        <>
          <button type="button" disabled={busy} onClick={() => void open()}>
            共享选区
          </button>
          {expired && <span role="status">共享已失效，请检查连接、授权和选区后重新共享。</span>}
        </>
      )}
      <dialog ref={dialog} aria-label="共享选区">
        <h3>将选区共享给一个连接</h3>
        <p>仅共享该连接有权查看的卡片引用，正文仍按原授权读取。其他工具的权限不变。</p>
        <p>会替换该连接上次的共享。选区或画布版本变化后需重新共享。</p>
        <p>{message}</p>
        {targets.map((t) => (
          <button type="button" key={t.id} onClick={() => void start(t)}>
            {t.label}
          </button>
        ))}
        <button type="button" onClick={() => dialog.current?.close()}>
          取消
        </button>
      </dialog>
    </>
  );
}
