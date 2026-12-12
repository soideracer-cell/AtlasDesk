import { useEffect, useRef, useState } from 'react';
import type { BoardState, ReferenceIndex, CanvasNode } from '@atlasdesk/shared';
import { cardCaption, useReferences, type ReferenceAccess } from '../notes/ReferencePicker.js';

type Props = {
  board: BoardState;
  access: ReferenceAccess;
  selected: ReadonlySet<string>;
  lines: boolean;
  toggle: () => void;
  close: () => void;
  locate: (board: string, id: string) => void;
};
export function RelationDialog({
  board,
  access,
  selected,
  lines,
  toggle,
  close,
  locate,
  index,
}: Props & { index: ReferenceIndex | null | undefined }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const [peer, choose] = useState(board.boardId);
  const [only, filter] = useState(selected.size > 0);
  const [limit, more] = useState(40);
  const local = peer === board.boardId;
  const [denied, deny] = useState(false);
  const [checking, check] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  async function follow(boardId: string, id: string) {
    if (boardId === board.boardId) return locate(boardId, id);
    const controller = new AbortController();
    pending.current = controller;
    check(true);
    try {
      const current = await access.load(boardId, controller.signal);
      if (controller.signal.aborted) return;
      if (current.revision !== remote?.revision || !current.cards.some((card) => card.id === id))
        deny(true);
      else locate(boardId, id);
    } catch {
      if (!controller.signal.aborted) deny(true);
    } finally {
      if (!controller.signal.aborted) check(false);
    }
  }
  const remote = useReferences(access.load, local ? '' : peer);
  const other = local ? index : denied ? undefined : remote;
  const cards = new Map(index?.cards.map((c) => [c.id, c]));
  const peers = new Map(other?.cards.map((c) => [c.id, c]));
  const outgoing =
    index?.links.filter((l) => l.boardId === peer && (!only || selected.has(l.source))) ?? [];
  const incoming =
    other?.links.filter((l) => l.boardId === board.boardId && (!only || selected.has(l.id))) ?? [];
  function endpoint(boardId: string, card?: ReferenceIndex['cards'][number]) {
    return card ? (
      <button
        type="button"
        title={card.id}
        disabled={checking}
        onClick={() => void follow(boardId, card.id)}
      >
        {cardCaption(card)}
      </button>
    ) : (
      <span>卡片不可用</span>
    );
  }
  function group(title: string, links: ReferenceIndex['links'], reverse: boolean) {
    return (
      <section aria-label={title}>
        <h3>
          {title} · {links.length}
        </h3>
        {links.slice(0, limit).map((link, i) => (
          <div className="reference-row" key={i}>
            {reverse
              ? endpoint(peer, peers.get(link.source))
              : endpoint(board.boardId, cards.get(link.source))}
            <span>{link.description || '引用'} →</span>
            {reverse
              ? endpoint(board.boardId, cards.get(link.id))
              : endpoint(peer, peers.get(link.id))}
          </div>
        ))}
      </section>
    );
  }
  return (
    <dialog className="relations" aria-label="卡片关系" ref={dialog} onCancel={close}>
      <button type="button" style={{ float: 'right' }} onClick={close}>
        关闭
      </button>
      <h2>卡片关系</h2>
      <p>在便签中输入 [[名称]] 选择卡片。保存后生效，编辑或删除链接即可修改关系。</p>
      <select
        aria-label="关联画布"
        value={peer}
        disabled={checking}
        onChange={(e) => {
          deny(false);
          choose(e.target.value);
        }}
      >
        {access.boards.map((b) => (
          <option key={b.id} value={b.id}>
            {b.id === board.boardId ? '当前画布' : b.title}
          </option>
        ))}
      </select>
      <label>
        <input
          type="checkbox"
          checked={only}
          disabled={!selected.size}
          onChange={() => filter(!only)}
        />
        仅看选区
      </label>
      <label>
        <input type="checkbox" checked={lines} onChange={toggle} />
        显示本画布连线
      </label>
      {!index || !other ? (
        <p role="status">
          {index === undefined || other === undefined
            ? '画布已变更或无法访问，请重新打开。'
            : '加载中…'}
        </p>
      ) : (
        <>
          {(index.partial || other.partial) && (
            <p role="alert">部分便签无法读取或引用过多，结果不完整。</p>
          )}
          {group('引用', outgoing, false)}
          {group('反向引用', incoming, true)}
          {Math.max(outgoing.length, incoming.length) > limit && (
            <button type="button" onClick={() => more(limit + 40)}>
              加载更多
            </button>
          )}
        </>
      )}
    </dialog>
  );
}

export function RelationLines({
  board,
  index,
  visible,
}: {
  board: BoardState;
  index: ReferenceIndex;
  visible: (node: CanvasNode) => boolean;
}) {
  const nodes = new Map(board.nodes.filter(visible).map((n) => [n.id, n]));
  return (
    <svg
      aria-hidden="true"
      className="reference-lines"
      width="1"
      height="1"
      style={{ position: 'absolute', overflow: 'visible', pointerEvents: 'none' }}
    >
      {index.links.map((link, i) => {
        const a = nodes.get(link.source),
          b = nodes.get(link.id);
        return link.boardId === board.boardId && a && b ? (
          <line
            key={i}
            x1={a.x + a.width / 2}
            y1={a.y + a.height / 2}
            x2={b.x + b.width / 2}
            y2={b.y + b.height / 2}
            stroke="#307c89"
            strokeWidth={2}
            strokeDasharray="6 4"
            vectorEffect="non-scaling-stroke"
          />
        ) : null;
      })}
    </svg>
  );
}
