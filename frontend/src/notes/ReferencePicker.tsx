import { referenceHref, type BoardSummary, type ReferenceIndex } from '@atlasdesk/shared';
import { useEffect, useMemo, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';
import './references.css';

export type ReferencePrompt = { query: string; insert: (url: string, description: string) => void };
export type ReferenceAccess = { boards: readonly BoardSummary[]; load: BoardActions['references'] };
export function referenceQuery(before: string) {
  return /\[\[([^[\]\r\n]{0,180})\]\]$/.exec(before)?.[1];
}
export function useReferences(load: ReferenceAccess['load'], id: string, revision?: number) {
  // Never reuse a previous selection's titles while authorization is being checked.
  const request = useMemo(() => ({ load, id, revision }), [load, id, revision]);
  const [state, set] = useState<{ request: typeof request; result?: ReferenceIndex }>();
  useEffect(() => {
    const { load, id, revision } = request;
    if (!id) return;
    const controller = new AbortController();
    const signal = controller.signal;
    void load(id, signal).then(
      (result) => {
        if (!signal.aborted)
          set({
            request,
            result: revision === undefined || result.revision === revision ? result : undefined,
          });
      },
      () => {
        if (!signal.aborted) set({ request });
      },
    );
    return () => controller.abort();
  }, [request]);
  if (state?.request !== request) return null;
  return state.result;
}
export function cardCaption(card: ReferenceIndex['cards'][number]) {
  return card.label + ' · ' + card.zone + ' · ' + card.id.slice(0, 8);
}

export function ReferencePicker({
  access,
  prompt,
  current,
  source,
  close,
}: {
  access: ReferenceAccess;
  prompt: ReferencePrompt;
  current: string;
  source: string;
  close: () => void;
}) {
  const [id, select] = useState(current);
  const [description, describe] = useState('');
  const [query, search] = useState(prompt.query);
  const result = useReferences(access.load, id);
  const matches = result?.cards.filter(
    (card) =>
      (id !== current || card.id !== source) &&
      (cardCaption(card) + ' ' + card.id).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <section
      className="reference-picker"
      aria-label="选择引用卡片"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && !e.nativeEvent.isComposing)
          e.preventDefault();
      }}
    >
      <select aria-label="引用画布" value={id} onChange={(e) => select(e.target.value)}>
        {access.boards.map((b) => (
          <option key={b.id} value={b.id}>
            {b.title}
          </option>
        ))}
      </select>
      <input
        aria-label="筛选引用"
        placeholder="名称、分区或 ID"
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <input
        aria-label="关系说明"
        maxLength={120}
        value={description}
        placeholder="关系说明（默认「引用」）"
        onChange={(e) => describe(e.target.value)}
      />
      <button type="button" onClick={close}>
        取消引用
      </button>
      <div>
        {!result
          ? result === null
            ? '加载中…'
            : '无法访问画布'
          : !matches?.length
            ? '没有匹配卡片'
            : matches.slice(0, 20).map((card) => (
                <button
                  key={card.id}
                  type="button"
                  title={card.id}
                  onClick={() => {
                    prompt.insert(referenceHref(id, card.id), description.trim() || '引用');
                    close();
                  }}
                >
                  {cardCaption(card)}
                </button>
              ))}
        {matches && matches.length > 20 && '只显示前 20 张，请缩小范围。'}
        {result?.partial && '部分便签无法读取或引用过多。'}
      </div>
    </section>
  );
}
