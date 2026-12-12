import {
  TagNames,
  tagKey,
  type BoardState,
  type CanvasNode,
  type TagRequest,
  type TagSuggestions,
} from '@atlasdesk/shared';
import { useEffect, useRef, useState } from 'react';
import type { BoardActions } from '../api/use-board.js';
import { nodeLabel, type Filter } from './card-browser.js';

const sections = {
  selection: '选区标签',
  manage: '颜色与合并',
  filters: '保存筛选',
  suggestions: 'Agent 推荐',
};
type Section = keyof typeof sections;
const split = (value: string) =>
  value
    .split(/[,，]/)
    .map((n) => n.trim())
    .filter(Boolean);

export function TagDialog({
  board,
  cards,
  filter,
  actions,
  close,
  merged,
}: {
  board: BoardState;
  cards: readonly CanvasNode[];
  filter: Filter;
  actions: BoardActions;
  close: () => void;
  merged: (from: string, to: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [initial] = useState(() => ({ board, cards, filter, load: actions.tagSuggestions }));
  const [section, setSection] = useState<Section>(cards.length ? 'selection' : 'filters');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [names, setNames] = useState('');
  const [color, setColor] = useState('#39b9ae');
  const [checked, setChecked] = useState<string[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [title, setTitle] = useState('');
  const [pending, setPending] = useState<TagSuggestions | null>(null);
  const [failed, setFailed] = useState(false);
  const tags = initial.board.labeling?.tags ?? [];
  const filters = initial.board.labeling?.filters ?? [];
  const expectedRevision = initial.board.revision;
  const nodeIds = initial.cards.map((c) => c.id);
  const chosen = new Set(nodeIds);
  const source = tags.find((t) => t.id === from);
  const stale = expectedRevision !== board.revision;
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    if (section !== 'suggestions') return;
    const controller = new AbortController();
    void initial.load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setPending(data);
      },
      () => {
        if (!controller.signal.aborted) setFailed(true);
      },
    );
    return () => controller.abort();
  }, [initial, section]);
  async function save(request: TagRequest) {
    if (busy || stale) return;
    setBusy(true);
    const result = await actions.updateTags(request);
    if (result.kind === 'saved') {
      if (request.action === 'merge') merged(request.from, request.to);
      close();
    } else {
      setBusy(false);
      setError(result.kind === 'failed' ? result.message : '画布已变化，请重新打开标签面板。');
    }
  }
  const parsed = TagNames.safeParse(split(names));
  const filterTag = tags.find((t) => t.id === initial.filter.tagId);
  return (
    <dialog
      ref={dialog}
      className="selection-dialog tag-dialog"
      aria-label="标签与筛选"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header>
        <h2>标签与筛选</h2>
        <button type="button" disabled={busy} onClick={close}>
          关闭
        </button>
      </header>
      <nav>
        {(Object.keys(sections) as Section[]).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={section === s}
            disabled={busy || (s === 'selection' && !nodeIds.length)}
            onClick={() => {
              setSection(s);
              setError('');
            }}
          >
            {sections[s]}
          </button>
        ))}
      </nav>
      <fieldset disabled={busy || stale}>
        {section === 'selection' && (
          <>
            <p>已选 {nodeIds.length} 张卡片 · 用逗号分隔，一次最多添加 8 个标签。</p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (parsed.success)
                  void save({
                    action: 'add',
                    expectedRevision,
                    nodeIds,
                    names: parsed.data,
                    color,
                  });
              }}
            >
              <div className="tag-row">
                <input
                  aria-label="标签名称"
                  list="known-tags"
                  placeholder="输入或选择标签"
                  value={names}
                  onChange={(e) => setNames(e.target.value)}
                />
                <input
                  type="color"
                  aria-label="新标签颜色"
                  value={color}
                  onChange={(e) => setColor(e.target.value)}
                />
                <button type="submit" className="note-primary" disabled={!parsed.success}>
                  添加标签
                </button>
              </div>
              <datalist id="known-tags">
                {tags.map((t) => (
                  <option
                    key={t.id}
                    value={
                      names.slice(
                        0,
                        Math.max(names.lastIndexOf(','), names.lastIndexOf('，')) + 1,
                      ) + t.name
                    }
                  />
                ))}
              </datalist>
              {names && !parsed.success && (
                <p role="alert">标签不可重复，每个限 48 个字符，最多 8 个。</p>
              )}
            </form>
            {tags.length > 0 && (
              <>
                <p>点标签加入输入框。勾选已有标签可从选区移除。</p>
                <div className="tag-options">
                  {tags.map((t) => {
                    const count = t.nodeIds.filter((n) => chosen.has(n)).length;
                    return (
                      <div key={t.id}>
                        {!!count && (
                          <input
                            type="checkbox"
                            aria-label={'移除 ' + t.name}
                            checked={checked.includes(t.id)}
                            onChange={(e) =>
                              setChecked(
                                e.target.checked
                                  ? [...checked, t.id]
                                  : checked.filter((id) => id !== t.id),
                              )
                            }
                          />
                        )}
                        <button
                          type="button"
                          onClick={() => setNames([...split(names), t.name].join('，'))}
                        >
                          <i style={{ backgroundColor: t.color }} />
                          {t.name} · {count}
                        </button>
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  disabled={!checked.length || checked.length > 8}
                  onClick={() =>
                    void save({ action: 'remove', expectedRevision, nodeIds, tagIds: checked })
                  }
                >
                  移除所选标签（{checked.length}/8）
                </button>
              </>
            )}
          </>
        )}
        {section === 'manage' && (
          <>
            {!tags.length && <p>先选中卡片并添加标签。</p>}
            <label>
              原标签
              <select
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setTo('');
                  setColor(tags.find((t) => t.id === e.target.value)?.color ?? color);
                }}
              >
                <option value="">选择标签</option>
                {tags.map((t) => (
                  <option value={t.id} key={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            {source && (
              <>
                <div className="tag-row">
                  <input
                    type="color"
                    aria-label="标签颜色"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                  />
                  <button
                    type="button"
                    disabled={color === source.color}
                    onClick={() =>
                      void save({ action: 'color', expectedRevision, id: from, color })
                    }
                  >
                    保存颜色
                  </button>
                </div>
                <label>
                  合并到
                  <select value={to} onChange={(e) => setTo(e.target.value)}>
                    <option value="">选择保留的标签</option>
                    {tags
                      .filter((t) => t.id !== from)
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                  </select>
                </label>
                <p>合并后保留目标标签的名称和颜色，相关常用筛选会同步更新。</p>
                <button
                  type="button"
                  disabled={!to}
                  onClick={() => void save({ action: 'merge', expectedRevision, from, to })}
                >
                  合并标签
                </button>
              </>
            )}
          </>
        )}
        {section === 'filters' && (
          <>
            <p>
              保存当前侧栏条件，包含分区或范围、类型、域名、关键词和标签
              {filterTag ? '「' + filterTag.name + '」' : ''}。最近和收藏按当前浏览器记录匹配。
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (title.trim())
                  void save({
                    action: 'save',
                    expectedRevision,
                    filter: { ...initial.filter, id: crypto.randomUUID(), name: title.trim() },
                  });
              }}
            >
              <div className="tag-row">
                <input
                  placeholder="常用筛选名称"
                  aria-label="筛选名称"
                  value={title}
                  maxLength={64}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <button
                  type="submit"
                  className="note-primary"
                  disabled={!title.trim() || filters.some((f) => tagKey(f.name) === tagKey(title))}
                >
                  保存当前筛选
                </button>
              </div>
            </form>
            {filters.map((f) => (
              <div className="tag-row" key={f.id}>
                <span>{f.name}</span>
                <button
                  type="button"
                  aria-label={'移除筛选 ' + f.name}
                  onClick={() => void save({ action: 'forget', expectedRevision, id: f.id })}
                >
                  移除
                </button>
              </div>
            ))}
          </>
        )}
        {section === 'suggestions' && (
          <>
            <p>仅接受后写入对应卡片。画布版本变化或服务重启会清空未接受的建议。</p>
            {failed ? (
              <p>无法读取推荐，请重新打开。</p>
            ) : !pending ? (
              <p>正在读取推荐…</p>
            ) : pending.revision !== expectedRevision ? (
              <p>画布已更新，请重新打开。</p>
            ) : !pending.items.length ? (
              <p>暂无推荐</p>
            ) : (
              pending.items.map((item) => {
                const node = initial.board.nodes.find((n) => n.id === item.nodeId);
                if (!node) return null;
                return (
                  <div className="tag-row" key={item.nodeId}>
                    <span>
                      {nodeLabel(node)} · {item.names.join('、')}
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void save({
                          action: 'add',
                          expectedRevision,
                          nodeIds: [item.nodeId],
                          names: item.names,
                          color,
                        })
                      }
                    >
                      接受推荐
                    </button>
                  </div>
                );
              })
            )}
          </>
        )}
      </fieldset>
      {(stale || error) && <p role="alert">{stale ? '画布已更新，请重新打开标签面板。' : error}</p>}
    </dialog>
  );
}
