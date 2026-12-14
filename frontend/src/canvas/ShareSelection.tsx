import {
  AGENT_ACCESS_PATH,
  AgentAccessResponse,
  SHARE_SELECTION_PATH,
  PERSISTENT_SHARES_PATH,
  PersistentSharesResponse,
  type PersistentShare,
  ShareUpdate,
  type CardSelection,
} from '@atlasdesk/shared';
import { useImperativeHandle, type Ref, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { localHeaders } from '../api/local-headers.js';
import { beginWrite } from '../desktop-close.js';

type Target = { id: string; label: string; grant?: true };
const roles = { read: '只读', organize: '整理', edit: '编辑', manage: '完整管理' };

type Share = { id: string; target: Target; name: string; nodeIds: string[]; initial: number };
type Channel = { id: string; controller: AbortController };
export function ShareSelection({
  token,
  boardId,
  ref,
  triggerHost,
  onManageClose,
  locate,
  openAuthorization,
}: {
  token: string;
  boardId: string;
  triggerHost: HTMLDivElement | null;
  onManageClose: () => void;
  ref: Ref<{ open: (selection: CardSelection) => void }>;
  locate: (ids: string[], sourceBoard?: string) => void;
  openAuthorization: (boardId: string) => void;
}) {
  const selection = useRef<CardSelection | null>(null);
  const manage = useRef<HTMLDialogElement>(null);
  const [shares, setShares] = useState<Share[]>([]);
  const [persistent, setPersistent] = useState<PersistentSharesResponse['boards']>([]);
  const [last, setLast] = useState<{ count: number; id: string }>();
  const [listing, setListing] = useState(false);
  const [listProblem, setListProblem] = useState('');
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
  async function refreshShares() {
    setListing(true);
    setListProblem('');
    try {
      const response = await fetch(PERSISTENT_SHARES_PATH, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      if (response.status === 401) {
        setListProblem('连接已失效，请重新连接画布。');
        return;
      }
      if (!response.ok) throw new Error();
      const { boards, incomplete } = PersistentSharesResponse.parse(await response.json());
      setPersistent(boards);
      if (!incomplete)
        setLast((item) => {
          if (!item) return;
          const active = boards
            .flatMap((board) => board.shares)
            .find((share) => share.id === item.id);
          return active ? { id: active.id, count: active.available } : undefined;
        });
      if (incomplete) setListProblem('有画布暂时无法核对，列表可能不完整。');
    } catch {
      setListProblem('无法读取共享，请刷新重试。');
    } finally {
      setListing(false);
    }
  }

  async function stopBoardShares() {
    setBusy(true);
    setProblem('');
    const finish = beginWrite();
    try {
      const response = await fetch(PERSISTENT_SHARES_PATH, {
        method: 'DELETE',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      await refreshShares();
    } catch {
      setProblem('未确认本画布的共享已停止，请刷新核对。');
    } finally {
      finish();
      setBusy(false);
    }
  }

  function authorization(source: string) {
    dialog.current?.close();
    manage.current?.close();
    openAuthorization(source);
  }

  async function changePersistent(
    source: string,
    share: PersistentShare,
    action: 'PUT' | 'DELETE' | 'GET',
    next?: string,
  ) {
    if (busy) return;
    setBusy(true);
    const finish = action === 'GET' ? undefined : beginWrite();
    setProblem('');
    try {
      const requestHeaders = localHeaders(token, source);
      if (next) requestHeaders.set('Content-Type', 'application/json');
      const response = await fetch(PERSISTENT_SHARES_PATH + '/' + share.id, {
        method: action,
        headers: requestHeaders,
        body: next ? JSON.stringify({ name: next }) : undefined,
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      if (action === 'GET') {
        const { nodeIds } = ShareUpdate.parse(await response.json());
        if (!nodeIds?.length) {
          setProblem('没有可定位的卡片，请刷新共享状态。');
          return;
        }
        manage.current?.close();
        locate(nodeIds, source);
      } else {
        if (action === 'DELETE') setLast((item) => (item?.id === share.id ? undefined : item));
        await refreshShares();
      }
    } catch {
      setProblem('未确认操作成功，请刷新后核对。');
    } finally {
      finish?.();
      setBusy(false);
    }
  }

  async function open() {
    setProblem('');
    setTargets([]);
    setMessage('正在查找授权…');
    if (!dialog.current?.open) dialog.current?.showModal();
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      const response = await fetch(AGENT_ACCESS_PATH, {
        headers: localHeaders(token, boardId),
        cache: 'no-store',
        signal: controller.signal,
      });
      if (response.status === 401) {
        setMessage('无权查看授权，请重新连接画布。');
        return;
      }
      if (!response.ok) throw new Error();
      const { connections, grants } = AgentAccessResponse.parse(await response.json());
      if (controller.signal.aborted) return;
      const targets: Target[] = [
        ...grants.map((grant): Target => ({
          id: grant.id,
          grant: true,
          label: [
            grant.label,
            grant.id.slice(0, 8),
            roles[grant.role],
            grant.expiresAt ? '有效至 ' + new Date(grant.expiresAt).toLocaleString() : '长期授权',
            connections.some((entry) => entry.grantId === grant.id)
              ? '在线'
              : '离线 · 下次连接即可读取',
          ].join(' · '),
        })),
        ...connections
          .filter((entry) => entry.grantId === null)
          .map(({ id, toolSet }) => ({
            id,
            label:
              (toolSet === 'full' ? '旧版完整连接' : '旧版整理连接') +
              ' · 临时在线 · ' +
              id.slice(0, 8),
          })),
      ];
      setTargets(targets);
      setMessage(targets.length ? '' : '当前画布没有有效授权或旧版在线连接。');
    } catch {
      if (!controller.signal.aborted) setMessage('无法查询授权，请刷新重试。');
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
    if (target.grant) {
      const finish = beginWrite();
      try {
        const response = await fetch(PERSISTENT_SHARES_PATH, {
          method: 'POST',
          headers: jsonHeaders(),
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ ...selection.current, name: name.trim(), grantId: target.id }),
        });
        if (!response.ok) throw new Error();
        const { id, nodeIds } = ShareUpdate.parse(await response.json());
        if (!nodeIds) throw new Error();
        setLast({ count: nodeIds.length, id });
        serial.current++;
        dialog.current?.close();
        await refreshShares();
      } catch {
        setMessage('未确认共享成功。请检查选区及授权，或刷新共享管理核对。');
      } finally {
        finish();
        setBusy(false);
      }
      return;
    }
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
    }
  }, [shares.length, busy]);
  const latest = last?.count ?? shares.at(-1)?.nodeIds.length;
  const total = persistent.reduce((n, board) => n + board.shares.length, shares.length);
  return (
    <>
      {triggerHost &&
        createPortal(
          <button
            type="button"
            aria-haspopup="dialog"
            onClick={() => {
              setProblem('');
              manage.current?.showModal();
              void refreshShares();
            }}
          >
            共享管理{total ? ' · ' + total + ' 组' : ''}
            {latest !== undefined && (
              <small>
                已共享 {latest} 张{total > 1 ? '（最近一组）' : ''}
              </small>
            )}
          </button>,
          triggerHost,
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
        <p>选择有效授权，离线也可共享。只引用有权查看的卡片，正文、图片、附件和写入仍按原授权。</p>
        <p>
          单独授权的共享在断连、换板、关窗和重启后保留，到期、撤权或主动停止为止。旧版连接只临时共享。
        </p>
        <p>停止共享后，Agent 仍可按原授权访问卡片。要取消访问，请撤销授权。</p>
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
        <button type="button" disabled={busy} onClick={() => void open()}>
          刷新授权
        </button>
        <button type="button" disabled={busy} onClick={() => authorization(boardId)}>
          管理本板授权
        </button>
        <button disabled={busy} onClick={() => dialog.current?.close()}>
          取消
        </button>
      </dialog>
      <dialog
        className="selection-dialog share-dialog"
        ref={manage}
        onClose={onManageClose}
        aria-label="共享管理"
      >
        <h3>共享管理</h3>
        <p>停止共享后，Agent 仍可按原授权访问卡片。要取消访问，请撤销授权。</p>
        {listing && <p role="status">正在核对共享…</p>}
        {listProblem && <p role="alert">{listProblem}</p>}
        {!total && !listing && !listProblem && <p>没有有效共享。</p>}
        {persistent.map((source) => (
          <section key={source.id} aria-label={source.title}>
            <h4>{source.title}</h4>
            <button type="button" onClick={() => authorization(source.id)}>
              管理来源板授权
            </button>
            {source.shares.map((share) => (
              <form
                key={share.id + share.name}
                onSubmit={(event) => {
                  event.preventDefault();
                  const next = String(new FormData(event.currentTarget).get('name')).trim();
                  if (next) void changePersistent(source.id, share, 'PUT', next);
                }}
              >
                <div>
                  {share.label} · {share.grantId.slice(0, 8)} · {share.online ? '在线' : '离线'} ·
                  编号 {share.id}
                </div>
                <input
                  aria-label="共享名称"
                  name="name"
                  defaultValue={share.name}
                  required
                  maxLength={60}
                />
                <button disabled={busy}>保存名称</button>
                <div>
                  可用 {share.available} / 原 {share.initial} 张
                </div>
                <button
                  type="button"
                  disabled={busy || !share.available}
                  onClick={() => void changePersistent(source.id, share, 'GET')}
                >
                  定位到来源板
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void changePersistent(source.id, share, 'DELETE')}
                >
                  停止共享
                </button>
              </form>
            ))}
          </section>
        ))}
        {persistent.some((source) => source.id === boardId) && (
          <button type="button" disabled={busy} onClick={() => void stopBoardShares()}>
            全部停止本画布授权共享
          </button>
        )}
        {!!shares.length && <p>本窗口旧版临时共享。换板、关窗或断连即停止。</p>}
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
        {!!shares.length && (
          <button
            disabled={busy}
            onClick={() => {
              close();
              setShares([]);
            }}
          >
            全部停止本窗口旧版临时共享
          </button>
        )}
        <button type="button" disabled={listing || busy} onClick={() => void refreshShares()}>
          刷新共享
        </button>
        <button onClick={() => manage.current?.close()}>关闭</button>
      </dialog>
    </>
  );
}
