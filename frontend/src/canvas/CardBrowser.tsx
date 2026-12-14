import { exportBookmarks } from './bookmarks.js';
import type { BoardSummary, CanvasNode } from '@atlasdesk/shared';
import {
  allCards,
  nodeLabel,
  nodeLabels,
  scopes,
  type BrowserState,
  type Filter,
  type Order,
} from './card-browser.js';

export interface Navigation {
  boards: readonly BoardSummary[];
  initialCard?: string;
  selectBoard: (id: string, card?: string) => void;
  openTrash: () => void;
  manageAuthorization?: (boardId: string) => void;
}
interface Controls {
  browser: BrowserState;
  change: (filter: Filter, savedId?: string) => void;
  busy: boolean;
}

export function ViewBar({ browser: b, change, busy }: Controls) {
  return (
    <fieldset className="view-bar" disabled={busy} aria-label="卡片视图">
      {(['canvas', 'list', 'grid'] as const).map((key, i) => (
        <button
          type="button"
          key={key}
          aria-pressed={b.view === key}
          onClick={() => b.setView(key)}
        >
          {['画布', '列表', '网格'][i]}
        </button>
      ))}
      <select
        aria-label="卡片排序"
        value={b.order}
        onChange={(e) => b.setOrder(e.target.value as Order)}
      >
        <option value="position">画布位置</option>
        <option value="title">标题顺序</option>
        <option value="type">类型顺序</option>
        <option value="recent">最近定位优先</option>
      </select>
      <span aria-live="polite">{b.cards.length} 项</span>
      {(b.filtered || b.savedId) && (
        <button type="button" aria-label="清除筛选" onClick={() => change(allCards)}>
          清除筛选 ·{' '}
          {[
            scopes[b.filter.scope] ?? b.zones.get(b.filter.scope) ?? '分区已移除',
            nodeLabels[b.filter.kind as CanvasNode['kind']],
            b.filter.query,
            b.filter.domain,
            b.filter.tagId && (b.tags.find((t) => t.id === b.filter.tagId)?.name ?? '标签已移除'),
          ]
            .filter(Boolean)
            .join(' · ')}{' '}
          ×
        </button>
      )}
    </fieldset>
  );
}

export function Sidebar({
  browser: b,
  change,
  busy,
  navigation,
  boardId,
  manageTags,
  relations,
  inspect,
  children,
}: Controls & {
  navigation: Navigation;
  boardId: string;
  manageTags: () => void;
  relations: () => void;
  inspect: () => void;
  children: React.ReactNode;
}) {
  const f = b.filter;
  const links = b.cards.filter((n) => n.kind === 'link');
  return (
    <aside className="card-sidebar" aria-label="画布导航">
      <fieldset disabled={busy}>
        <select
          aria-label="切换画布"
          value={boardId}
          onChange={(e) => navigation.selectBoard(e.target.value)}
        >
          {navigation.boards.map((board) => (
            <option key={board.id} value={board.id}>
              {board.title}
            </option>
          ))}
        </select>
        <button type="button" className="tags-entry" onClick={inspect}>
          收件箱与资料健康
        </button>
        <button type="button" className="tags-entry" onClick={relations}>
          卡片关系
        </button>
        <div className="card-scopes">
          {Object.entries(scopes).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={f.scope === key}
              onClick={() => change({ ...f, scope: key })}
            >
              {label}
            </button>
          ))}
          <button type="button" onClick={navigation.openTrash}>
            回收站
          </button>
        </div>
        <select
          aria-label="按分区筛选"
          value={b.zones.has(f.scope) ? f.scope : ''}
          onChange={(e) => change({ ...f, scope: e.target.value || 'all' })}
        >
          <option value="">全部分区</option>
          {Array.from(b.zones, ([id, title]) => (
            <option key={id} value={id}>
              {title}
            </option>
          ))}
        </select>
        <select
          aria-label="按类型筛选"
          value={f.kind}
          onChange={(e) =>
            change({
              ...f,
              kind: e.target.value as Filter['kind'],
              domain: e.target.value === 'link' ? f.domain : undefined,
            })
          }
        >
          <option value="">全部类型</option>
          {Object.entries(nodeLabels).map(([kind, label]) => (
            <option key={kind} value={kind}>
              {label}
            </option>
          ))}
        </select>
        {!!b.domains.length && (
          <select
            aria-label="按域名筛选"
            value={f.domain ?? ''}
            onChange={(e) =>
              change({
                ...f,
                domain: e.target.value || undefined,
                kind: e.target.value ? 'link' : f.kind,
              })
            }
          >
            <option value="">全部域名</option>
            {b.domains.map(([host, links]) => (
              <option key={host} value={host}>
                {host}（{links.length}）
              </option>
            ))}
          </select>
        )}
        <select
          aria-label="按标签筛选"
          value={f.tagId ?? ''}
          onChange={(e) => change({ ...f, tagId: e.target.value || undefined })}
        >
          <option value="">全部标签</option>
          {b.tags.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <input
          maxLength={256}
          type="search"
          aria-label="筛选卡片"
          placeholder="筛选标题或网址"
          value={f.query}
          onChange={(e) => change({ ...f, query: e.target.value })}
        />
        <button type="button" className="tags-entry" onClick={manageTags}>
          标签与保存筛选
        </button>
        {!!links.length && (
          <button type="button" onClick={() => exportBookmarks(links)}>
            导出 HTML 书签（{links.length}）
          </button>
        )}
        {b.filters.length > 0 && (
          <select
            aria-label="常用筛选"
            value={b.savedId}
            onChange={(e) => {
              const saved = b.filters.find((item) => item.id === e.target.value);
              if (saved)
                change(
                  {
                    scope: saved.scope,
                    kind: saved.kind,
                    query: saved.query,
                    tagId: saved.tagId,
                    domain: saved.domain,
                  },
                  saved.id,
                );
              else change(allCards);
            }}
          >
            <option value="">常用筛选</option>
            {b.filters.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        )}
      </fieldset>
      {children}
    </aside>
  );
}

export function CardResults({
  browser: b,
  selected,
  select,
  locate,
  busy,
}: {
  browser: BrowserState;
  selected: ReadonlySet<string>;
  select: (id: string, toggle: boolean, range: boolean) => void;
  locate: (node: CanvasNode) => void;
  busy: boolean;
}) {
  const compact = b.view === 'canvas';
  return (
    <div className="card-results" data-view={b.view} role="group" aria-label="卡片结果">
      {!b.cards.length && <p>没有匹配的卡片</p>}
      {b.cards.map((node) => {
        const label = nodeLabel(node);
        const starred = b.favorites.has(node.id);
        return (
          <div
            key={node.id}
            className="card-result"
            data-result-id={node.id}
            data-selected={selected.has(node.id)}
          >
            <button
              type="button"
              className="result-title"
              title={label}
              disabled={busy}
              aria-pressed={selected.has(node.id)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  locate(node);
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault();
                  const row = e.currentTarget.parentElement;
                  const sibling =
                    e.key === 'ArrowDown' ? row?.nextElementSibling : row?.previousElementSibling;
                  sibling?.querySelector('button')?.focus();
                }
              }}
              onClick={(e) => {
                if (compact && !e.ctrlKey && !e.metaKey && !e.shiftKey) locate(node);
                else select(node.id, e.ctrlKey || e.metaKey, e.shiftKey);
              }}
            >
              <strong>{label}</strong>
              <small>
                {nodeLabels[node.kind]} · {node.zoneId ? b.zones.get(node.zoneId) : '未整理'}
              </small>
              {b.tagsByCard.has(node.id) && (
                <small className="tag-strip">
                  {b.tagsByCard.get(node.id)?.map((tag) => (
                    <span key={tag.id}>
                      <i style={{ backgroundColor: tag.color }} />
                      {tag.name}
                    </span>
                  ))}
                </small>
              )}
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={'收藏 ' + label}
              aria-pressed={starred}
              onClick={() => b.star(node.id)}
            >
              {starred ? '★' : '☆'}
            </button>
            {!compact && (
              <button
                type="button"
                disabled={busy}
                aria-label={'定位 ' + label}
                onClick={() => locate(node)}
              >
                定位
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
