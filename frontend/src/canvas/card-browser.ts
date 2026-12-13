import {
  type SavedFilter,
  type BoardTag,
  fileDisplayName,
  type CanvasNode,
  type BoardState,
  MAX_NODES,
} from '@atlasdesk/shared';
import { groupDomains, useLinkTimes } from './bookmarks.js';
import { useMemo, useState } from 'react';

export const nodeLabels = {
  markdown: 'Markdown 便签',
  image: '图片',
  link: '网站卡片',
  file: '文件附件',
};
export function nodeLabel(node: CanvasNode): string {
  if (node.kind === 'file' || node.kind === 'image') return fileDisplayName(node);
  if (node.kind === 'markdown') return node.name ?? nodeLabels.markdown;
  return node.title || nodeLabels.link;
}
export type View = 'canvas' | 'list' | 'grid';
export type Filter = Omit<SavedFilter, 'id' | 'name'>;
export const allCards: Filter = { scope: 'all', kind: '', query: '' };
export const scopes: Record<string, string> = {
  all: '全部卡片',
  recent: '最近定位',
  favorites: '收藏',
  loose: '未整理',
};
export type Order = 'position' | 'title' | 'type' | 'recent';
const collator = new Intl.Collator('zh-CN', { numeric: true });

export function browseCards(
  nodes: readonly CanvasNode[],
  filter: Filter,
  order: Order,
  favorites: ReadonlySet<string>,
  recent: readonly string[],
  tags: readonly BoardTag[] = [],
) {
  const tagged = filter.tagId ? new Set(tags.find((t) => t.id === filter.tagId)?.nodeIds) : null;
  const ranks = new Map(recent.map((id, i) => [id, i]));
  const q = filter.query.trim().toLocaleLowerCase();
  const { scope, kind } = filter;
  const cards = nodes.filter((node) => {
    if (filter.domain && (node.kind !== 'link' || new URL(node.url).hostname !== filter.domain))
      return false;
    if (tagged && !tagged.has(node.id)) return false;
    if (kind && node.kind !== kind) return false;
    if (scope === 'favorites' && !favorites.has(node.id)) return false;
    if (scope === 'recent' && !ranks.has(node.id)) return false;
    if (scope === 'loose' && node.zoneId !== null) return false;
    if (!Object.hasOwn(scopes, scope) && node.zoneId !== scope) return false;
    return (
      !q ||
      nodeLabel(node).toLocaleLowerCase().includes(q) ||
      (node.kind === 'link' && node.url.toLocaleLowerCase().includes(q))
    );
  });
  return cards.sort((a, b) => {
    if (order === 'recent')
      return (
        (ranks.get(a.id) ?? ranks.size) - (ranks.get(b.id) ?? ranks.size) || a.y - b.y || a.x - b.x
      );
    if (order === 'type' && a.kind !== b.kind)
      return collator.compare(nodeLabels[a.kind], nodeLabels[b.kind]);
    if (order === 'title' || order === 'type') return collator.compare(nodeLabel(a), nodeLabel(b));
    return a.y - b.y || a.x - b.x;
  });
}

function useLocalIds(key: string) {
  const [ids, setIds] = useState<string[]>(() => {
    try {
      const data: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(data) && data.every((id) => typeof id === 'string')) return data;
    } catch {
      /* Storage can be unavailable. */
    }
    return [];
  });
  function save(next: string[]) {
    setIds(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* Keep session state. */
    }
  }
  return [ids, save] as const;
}

export function useCardBrowser(board: BoardState) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>('canvas');
  const [{ filter, savedId }, setCriteria] = useState({ filter: allCards, savedId: '' });
  const [order, setOrder] = useState<Order>('position');
  const { times, record, opened } = useLinkTimes(board.boardId);
  const domains = useMemo(() => groupDomains(board.nodes), [board.nodes]);
  const [stars, saveStars] = useLocalIds('atlasdesk.favorites.' + board.boardId);
  const [recent, saveRecent] = useLocalIds('atlasdesk.recent.' + board.boardId);
  const favorites = useMemo(() => new Set(stars), [stars]);
  const zones = useMemo(() => new Map(board.zones.map((z) => [z.id, z.title])), [board.zones]);
  const tagsByCard = useMemo(() => {
    const index = new Map<string, BoardTag[]>();
    for (const tag of board.labeling?.tags ?? [])
      for (const id of tag.nodeIds) {
        const group = index.get(id);
        if (group) group.push(tag);
        else index.set(id, [tag]);
      }
    return index;
  }, [board.labeling]);
  const cards = useMemo(
    () => browseCards(board.nodes, filter, order, favorites, recent, board.labeling?.tags),
    [board.nodes, filter, order, favorites, recent, board.labeling],
  );
  const ids = useMemo(() => new Set(cards.map((card) => card.id)), [cards]);
  function star(id: string) {
    if (board.nodes.some((n) => n.id === id && n.kind === 'link'))
      record(id, { starred: favorites.has(id) ? undefined : Date.now() });
    saveStars(favorites.has(id) ? stars.filter((item) => item !== id) : [id, ...stars]);
  }
  function visit(id: string) {
    saveRecent([id, ...recent.filter((item) => item !== id)].slice(0, MAX_NODES));
  }
  return {
    open,
    setOpen,
    view,
    setView,
    filter,
    savedId: board.labeling?.filters.find((item) => item.id === savedId)?.id ?? '',
    setFilter(next: Filter, id = '') {
      setCriteria({ filter: next, savedId: id });
    },
    order,
    setOrder,
    domains,
    times,
    opened,
    favorites,
    star,
    visit,
    zones,
    cards,
    ids,
    tagsByCard,
    tags: board.labeling?.tags ?? [],
    filters: board.labeling?.filters ?? [],
    filtered:
      !!filter.domain ||
      filter.scope !== 'all' ||
      !!filter.kind ||
      !!filter.query ||
      !!filter.tagId,
  };
}
export type BrowserState = ReturnType<typeof useCardBrowser>;
