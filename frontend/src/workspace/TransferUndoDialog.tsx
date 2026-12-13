import {
  BOARD_TRANSFER_UNDO_PATH,
  BoardTransferUndoHistory,
  BoardTransferUndoResult,
  type BoardSummary,
  type BoardTransferUndoItem,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import { localHeaders } from '../api/local-headers.js';
import { beginWrite } from '../desktop-close.js';

export default function TransferUndoDialog({
  boardId,
  boards,
  token,
  onExpired,
  close,
}: {
  boardId: string;
  boards: readonly BoardSummary[];
  token: string;
  onExpired: () => void;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [history, setHistory] = useState<BoardTransferUndoItem[] | null>(null);
  const [operationId, setOperationId] = useState('');
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const [result, setResult] = useState<BoardTransferUndoResult | null>(null);
  const operation = history?.find((entry) => entry.operationId === operationId);
  const title = (id: string) => boards.find((board) => board.id === id)?.title ?? id;

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(BOARD_TRANSFER_UNDO_PATH, {
          headers: localHeaders(token, boardId),
          signal: controller.signal,
        });
        if (response.status === 401) return onExpired();
        if (!response.ok) throw new Error('Could not load transfers');
        const entries = BoardTransferUndoHistory.parse(await response.json());
        setHistory(entries);
        setOperationId(entries[0]?.operationId ?? '');
      } catch {
        if (!controller.signal.aborted) setProblem('暂时无法读取跨画布操作记录。');
      }
    })();
    return () => controller.abort();
  }, [boardId, onExpired, token]);

  async function undo() {
    if (!operation || pending) return;
    setPending(true);
    const finish = beginWrite();
    setProblem('');
    try {
      const headers = localHeaders(token, boardId);
      headers.set('Content-Type', 'application/json');
      const response = await fetch(BOARD_TRANSFER_UNDO_PATH, {
        method: 'POST',
        headers,
        body: JSON.stringify({ operationId: operation.operationId }),
      });
      if (response.status === 401) return onExpired();
      const body = await response.json();
      if (response.ok) setResult(BoardTransferUndoResult.parse(body));
      else if (body.error?.code === 'UNDO_CONFLICT')
        setProblem('撤销冲突。目标副本或源位置已有后续变更，两边的数据均已保留。');
      else if (body.error?.code === 'UNDO_UNAVAILABLE')
        setProblem('无法核对原始操作记录，已保留现有数据。');
      else throw new Error('Could not confirm undo');
    } catch {
      setProblem('暂未确认撤销结果，可以关闭窗口重新核对，或重试同一操作。');
    } finally {
      setPending(false);
      finish();
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog copy-cards-dialog"
      aria-labelledby="transfer-undo-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) close();
      }}
    >
      <header className="link-title-heading">
        <h2 id="transfer-undo-heading">撤销跨画布操作</h2>
        <button type="button" onClick={close} disabled={pending}>
          关闭
        </button>
      </header>
      {result ? (
        <p role="status">已撤销{result.kind === 'move' ? '移动' : '复制'}。</p>
      ) : history?.length ? (
        <>
          <label className="copy-destination">
            要撤销的操作
            <select
              value={operationId}
              disabled={pending}
              onChange={(event) => {
                setOperationId(event.target.value);
                setProblem('');
              }}
            >
              {history.map(
                ({
                  operationId,
                  kind,
                  count,
                  wholeZone,
                  sourceBoardId,
                  targetBoardId,
                  createdAt,
                }) => (
                  <option key={operationId} value={operationId}>
                    {kind === 'move' ? '移动' : '复制'} {wholeZone && '分区及 '}
                    {count} 张卡片 · {title(sourceBoardId)} → {title(targetBoardId)} ·{' '}
                    {new Date(createdAt).toLocaleString()}
                  </option>
                ),
              )}
            </select>
          </label>
          <p>
            {operation?.sourceRestored
              ? '源卡片已恢复，可继续处理目标副本。'
              : operation?.kind === 'move'
                ? '恢复源卡片及原位置，然后移除目标副本。'
                : '移除这次复制生成的目标副本。'}
          </p>
          <div className="link-title-actions">
            <button
              type="button"
              className="workspace-primary"
              disabled={!operation || pending}
              onClick={() => void undo()}
            >
              {pending ? '正在撤销…' : '确认撤销'}
            </button>
          </div>
        </>
      ) : (
        !problem && (
          <p role="status">
            {history ? '本画布暂无可撤销的跨画布操作。' : '正在读取跨画布操作记录…'}
          </p>
        )
      )}
      {problem && <p role="alert">{problem}</p>}
    </dialog>
  );
}
