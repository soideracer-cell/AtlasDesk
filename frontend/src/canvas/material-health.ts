import {
  parseCardUrl,
  type BoardState,
  type MaterialHealth,
  type LinkCheck,
  type SearchHit,
} from '@atlasdesk/shared';
import { nodeLabel } from './card-browser.js';
import type { LinkTimes } from './bookmarks.js';

export const categories = {
  inbox: '磁盘 Inbox',
  loose: '入板未分类',
  duplicate: '重复链接',
  missing: '缺失文件',
  unreadable: '无法核验',
  untitled: '空标题',
  unused: '长期未用',
  empty: '空分区',
  overlap: '重叠',
  broken: '明确失效',
  login: '需要登录',
  restricted: '访问受限',
  timeout: '检查超时',
  unknown: '状态不明',
  busy: '检查繁忙',
  ok: '可访问',
};
type Category = keyof typeof categories;
export type HealthTarget = Pick<SearchHit, 'id' | 'kind'>;
export type Finding = {
  key: string;
  category: Category;
  title: string;
  detail: string;
  target?: HealthTarget;
  other?: HealthTarget;
  online?: boolean;
};
export const unusedDays = 90;

export function findings(
  board: BoardState,
  report: MaterialHealth,
  times: ReadonlyMap<string, LinkTimes>,
  checks: ReadonlyMap<string, LinkCheck>,
  now: number,
) {
  const items: Finding[] = report.inbox.paths.map((path) => ({
    key: 'inbox:' + path,
    title: path,
    category: 'inbox',
    detail: '待导入 · 磁盘相对路径',
  }));
  const objects = new Map<string, HealthTarget & { label: string }>();
  const grouped = new Set<string>();
  const tagged = new Set(board.labeling?.tags.flatMap((t) => t.nodeIds));
  const urls = new Map<string, string[]>();
  for (const zone of board.zones)
    objects.set(zone.id, { id: zone.id, kind: 'zone', label: zone.title });
  for (const node of board.nodes) {
    objects.set(node.id, { id: node.id, kind: node.kind, label: nodeLabel(node) });
    if (node.zoneId) grouped.add(node.zoneId);
    if (node.kind === 'link') {
      const key = parseCardUrl(node.url);
      if (key) {
        const group = urls.get(key) ?? [];
        group.push(node.id);
        urls.set(key, group);
      }
    }
  }
  function add(category: Category, id: string, detail: string, otherId?: string, online = false) {
    const target = objects.get(id);
    if (!target) return;
    const other = otherId ? objects.get(otherId) : undefined;
    items.push({
      category,
      key: [category, id, otherId].join(':'),
      target,
      title: target.label,
      detail,
      other,
      online,
    });
  }
  for (const node of board.nodes) {
    const { id } = node;
    if (!node.zoneId && !tagged.has(id)) add('loose', id, '无分区和标签');
    if (node.kind === 'link' && !node.title?.trim()) add('untitled', id, node.url);
    const opened = times.get(id)?.opened;
    if (opened && now - opened >= unusedDays * 86400000)
      add('unused', id, '最近打开 ' + new Date(opened).toLocaleDateString());
    const result = checks.get(id);
    if (result && node.kind === 'link')
      add(
        result.outcome,
        id,
        (result.status ? 'HTTP ' + result.status + ' · ' : '') + node.url,
        undefined,
        true,
      );
  }
  for (const [url, ids] of urls)
    if (ids.length > 1)
      for (const id of ids)
        add('duplicate', id, `${ids.length} 张 · ${url}`, id === ids[0] ? ids[1] : ids[0]);
  for (const id of report.missing) add('missing', id, '找不到原件');
  for (const id of report.unreadable) add('unreadable', id, '请复查路径或访问权限');
  for (const zone of board.zones) if (!grouped.has(zone.id)) add('empty', zone.id, '没有归属卡片');
  for (const { id, other, count } of report.overlaps)
    add('overlap', id, `与 ${objects.get(other)?.label} 等 ${count} 项重叠`, other);
  return items;
}
