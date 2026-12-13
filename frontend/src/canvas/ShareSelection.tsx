import {
  AGENT_ACCESS_PATH,
  AgentAccessResponse,
  SHARE_SELECTION_PATH,
  ShareUpdate,
  type CardSelection,
} from '@atlasdesk/shared';
import { useImperativeHandle, type Ref, useEffect, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';

type Target = { id: string; label: string };

type Share = { id: string; target: Target; name: string; nodeIds: string[]; initial: number };
type Channel = { id: string; controller: AbortController };
export function ShareSelection({
  token,
  boardId,
  ref,
  locate,
}: {
  token: string;
  boardId: string;
  ref: Ref<{ open: (selection: CardSelection) => void }>;
  locate: (ids: string[]) => void;
}) {
  const selection = useRef<CardSelection | null>(null);
  const manage = useRef<HTMLDialogElement>(null);
  const [shares, setShares] = useState<Share[]>([]);
  const [name, setName] = useState('');
  const serial = useRef(1);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const channel = useRef<Channel | null>(null);
  const headers = localHeaders(token, boardId);
  const path = (s: Share) => SHARE_SELECTION_PATH + '/' + s.target.id + '/' + s.id;
  function close() {
    channel.current?.controller.abort();
    channel.current = null;
  }
  useImperativeHandle(ref, () => ({
    open: (value) => {
      selection.current = value;
      setName('共享 ' + serial.current);
      void open();
    },
  }));
  const dialog = useRef<HTMLDialogElement>(null);
  const [targets, setTargets] = useState<Target[]>([]);
  const [message, setMessage] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = () => {
      current.current?.abort();
      close();
      setShares([]);
    };
    window.addEventListener('pagehide', stop);
    return () => {
      window.removeEventListener('pagehide', stop);
      stop();
    };
  }, []);
  async function open() {
    setProblem('');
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

  async function listen(active: Channel, body: ReadableStream<Uint8Array>) {
    try {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done || channel.current !== active) break;
        const lines = (pending + decoder.decode(value, { stream: true })).split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line) continue;
          const { id, nodeIds } = ShareUpdate.parse(JSON.parse(line));
          setShares((list) =>
            nodeIds
              ? list.map((s) => (s.id === id ? { ...s, nodeIds } : s))
              : list.filter((s) => s.id !== id),
          );
        }
      }
    } catch {
      // A closed window stream also cancels its server-side shares.
    } finally {
      if (channel.current === active) {
        close();
        setShares([]);
        setProblem('共享连接已关闭，请重新共享。');
      }
    }
  }
  async function start(target: Target) {
    if (busy || !name.trim()) return;
    setBusy(true);
    const id = crypto.randomUUID();
    const active = channel.current ?? {
      id: crypto.randomUUID(),
      controller: new AbortController(),
    };
    const signal = active.controller.signal;
    try {
      if (!channel.current) {
        channel.current = active;
        const result = await fetch(SHARE_SELECTION_PATH + '/' + active.id, {
          method: 'POST',
          headers,
          signal,
        });
        if (!result.ok || !result.body) throw new Error();
        void listen(active, result.body);
      }
      const response = await fetch(SHARE_SELECTION_PATH + '/' + target.id + '/' + id, {
        method: 'POST',
        headers: jsonHeaders(),
        signal,
        body: JSON.stringify({ ...selection.current, name: name.trim(), windowId: active.id }),
      });
      if (!response.ok) throw new Error();
      const { nodeIds } = ShareUpdate.parse(await response.json());
      if (!nodeIds || signal.aborted) return;
      setShares((list) => [
        ...list,
        { id, name: name.trim(), nodeIds, initial: nodeIds.length, target },
      ]);
      serial.current++;
      dialog.current?.close();
    } catch {
      if (!shares.length) close();
      else if (!signal.aborted) {
        // A lost POST response must not leave an invisible share.
        try {
          const stopped = await fetch(SHARE_SELECTION_PATH + '/' + target.id + '/' + id, {
            method: 'DELETE',
            headers,
            signal: AbortSignal.timeout(8000),
          });
          if (!stopped.ok) throw new Error();
        } catch {
          close();
          setShares([]);
          setProblem('无法确认共享状态，已断开本窗口共享。');
        }
      }
      setMessage('共享失败，请检查卡片范围、画布版本和连接后重试。');
    } finally {
      setBusy(false);
    }
  }
  function jsonHeaders() {
    const h = localHeaders(token, boardId);
    h.set('Content-Type', 'application/json');
    return h;
  }
  async function change(s: Share, next?: string) {
    setBusy(true);
    setProblem('');
    try {
      const response = await fetch(path(s), {
        method: next ? 'PUT' : 'DELETE',
        headers: next ? jsonHeaders() : headers,
        body: next ? JSON.stringify({ name: next }) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      if (next)
        setShares((list) =>
          list.map((item) => (item.id === s.id ? { ...item, name: next } : item)),
        );
      else setShares((list) => list.filter((item) => item.id !== s.id));
    } catch {
      setProblem('操作失败，请检查连接后重试。');
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!shares.length && !busy) {
      close();
      manage.current?.close();
    }
  }, [shares.length, busy]);
  const latest = shares.at(-1);
  return (
    <>
      {latest && (
        <button className="share-manager" type="button" onClick={() => manage.current?.showModal()}>
          共享管理 · {shares.length} 份<br />
          <small>
            已共享 {latest.nodeIds.length} 张{shares.length > 1 ? '（最近）' : ''}
          </small>
        </button>
      )}
      {problem && (
        <button className="canvas-message" onClick={() => setProblem('')}>
          {problem} ×
        </button>
      )}
      <dialog
        data-desktop-busy={busy}
        className="selection-dialog share-dialog"
        ref={dialog}
        aria-label="共享选区"
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <h3>共享选区</h3>
        <label>
          共享名称 <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
        </label>
        <p>选择一个连接，仅共享它有权查看的卡片。正文与图片仍按原授权读取。</p>
        <p>清空选区后仍共享最新保存的内容。换板、关窗、断连或撤权即停止。</p>
        {message && <p role="status">{message}</p>}
        {targets.map((t) => (
          <button
            className="share-target"
            disabled={busy || !name.trim()}
            key={t.id}
            onClick={() => void start(t)}
          >
            {t.label}
          </button>
        ))}
        <button disabled={busy} onClick={() => dialog.current?.close()}>
          取消
        </button>
      </dialog>
      <dialog className="selection-dialog share-dialog" ref={manage} aria-label="共享管理">
        <h3>本窗口共享 · {shares.length} 份</h3>
        <p>仅在当前画布和连接有效。换板、关窗、断连或撤权即停止。</p>
        {shares.map((s) => (
          <form
            key={s.id}
            onSubmit={(e) => {
              e.preventDefault();
              const next = String(new FormData(e.currentTarget).get('name')).trim();
              if (next) void change(s, next);
            }}
          >
            <div>
              {s.target.label} · 编号 {s.id.slice(0, 8)}
            </div>
            <input
              aria-label="共享名称"
              name="name"
              defaultValue={s.name}
              required
              pattern=".*\S.*"
              maxLength={60}
            />
            <button disabled={busy}>保存名称</button>
            <div>
              可用 {s.nodeIds.length} 张
              {s.initial !== s.nodeIds.length && '（原 ' + s.initial + ' 张）'}
            </div>
            <button
              type="button"
              disabled={!s.nodeIds.length}
              onClick={() => {
                manage.current?.close();
                locate(s.nodeIds);
              }}
            >
              定位
            </button>
            <button type="button" disabled={busy} onClick={() => void change(s)}>
              停止共享
            </button>
          </form>
        ))}
        {problem && <p role="alert">{problem}</p>}
        <button
          disabled={busy}
          onClick={() => {
            close();
            setShares([]);
          }}
        >
          全部停止
        </button>
        <button onClick={() => manage.current?.close()}>关闭</button>
      </dialog>
    </>
  );
}
