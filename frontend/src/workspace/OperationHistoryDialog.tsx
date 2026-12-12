import type { HistoryAction, OperationHistoryItem } from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';

const labels = {
  layout: '画布布局',
  tags: '标签与筛选',
  'link-title': '网页标题与个人描述',
  markdown: '编辑便签',
  'file-name': '文件改名',
  'create-markdown': '创建便签',
  'copy-cards': '批量复制',
  'delete-cards': '批量删除',
} satisfies Record<OperationHistoryItem['kind'], string>;

export function OperationHistoryDialog({
  revision,
  load,
  apply,
  close,
  openTransfers,
}: {
  revision: number;
  load: BoardActions['loadHistory'];
  apply: BoardActions['applyHistory'];
  close: () => void;
  openTransfers?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<OperationHistoryItem[]>([]);
  const [loadedRevision, setLoadedRevision] = useState<number>();
  const [minimumRevision, setMinimumRevision] = useState(0);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [problem, setProblem] = useState('');

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal)
      .then((current) => {
        if (controller.signal.aborted) return;
        setItems(current.items);
        setLoadedRevision(current.revision);
      })
      .catch(() => {
        if (!controller.signal.aborted) setProblem('暂时无法读取操作历史。');
      });
    return () => controller.abort();
  }, [load, revision]);

  async function reverse(action: HistoryAction, id: string) {
    setPending(true);
    setProblem('');
    setMessage('');
    try {
      const result = await apply({ action, expectedRevision: revision, id });
      if (result.kind === 'saved') {
        setMinimumRevision(result.revision);
        setMessage(action === 'undo' ? '已撤销。' : '已重做。');
      } else if (result.kind === 'conflict') {
        setProblem('画布已更新，请核对操作历史后重试。');
      } else {
        setProblem(result.message);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <dialog
      ref={dialog}
      className="link-title-dialog"
      aria-labelledby="operation-history-heading"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) close();
      }}
    >
      <div className="link-title-heading">
        <h2 id="operation-history-heading">操作历史</h2>
        <button type="button" disabled={pending} onClick={close}>
          关闭
        </button>
      </div>
      {openTransfers && (
        <button type="button" disabled={pending} onClick={openTransfers}>
          查看跨画布撤销
        </button>
      )}
      {message && <p role="status">{message}</p>}
      {problem && <p role="alert">{problem}</p>}
      {!items.length ? (
        !problem && (
          <p>{loadedRevision === undefined ? '正在读取操作历史…' : '本画布暂无操作记录。'}</p>
        )
      ) : (
        <ul className="operation-history-list">
          {items.map((item) => {
            const action = item.state === 'applied' ? 'undo' : 'redo';
            return (
              <li key={item.id}>
                <div>
                  <strong>{labels[item.kind]}</strong>
                  <p>
                    {item.source === 'agent' ? 'Agent' : '画布界面'} ·{' '}
                    <time dateTime={item.createdAt}>
                      {new Date(item.createdAt).toLocaleString('zh-CN')}
                    </time>
                  </p>
                  <p>
                    {item.nodes} 张卡片 · {item.zones} 个分区 · {item.groups} 个编组
                    {item.state === 'undone' && ' · 已撤销'}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={pending || loadedRevision !== revision || revision < minimumRevision}
                  onClick={() => void reverse(action, item.id)}
                >
                  {action === 'undo' ? '撤销' : '重做'}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </dialog>
  );
}
