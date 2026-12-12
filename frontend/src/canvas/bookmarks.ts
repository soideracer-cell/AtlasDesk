import { MAX_NODES, parseCardUrl, type CanvasNode, type LinkNode } from '@atlasdesk/shared';
import { useCallback, useState } from 'react';

export type LinkTimes = { starred?: number; opened?: number };
export function useLinkTimes(boardId: string) {
  const key = 'atlasdesk.linkTimes.' + boardId;
  const [times, setTimes] = useState<Map<string, LinkTimes>>(() => {
    const result = new Map<string, LinkTimes>();
    try {
      const entries: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
      if (Array.isArray(entries))
        for (const pair of entries.slice(-MAX_NODES)) {
          if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[1]) continue;
          const { starred, opened } = pair[1];
          result.set(pair[0], {
            starred: Number.isSafeInteger(starred) ? starred : undefined,
            opened: Number.isSafeInteger(opened) ? opened : undefined,
          });
        }
    } catch {
      /* Use the current session when storage is disabled. */
    }
    return result;
  });
  const record = useCallback(
    (ids: string | string[], update: LinkTimes) => {
      const next = new Map(times);
      for (const id of typeof ids === 'string' ? [ids] : ids) {
        next.delete(id);
        next.set(id, { ...times.get(id), ...update });
        if (next.size > MAX_NODES) next.delete(next.keys().next().value!);
      }
      setTimes(next);
      try {
        localStorage.setItem(key, JSON.stringify([...next]));
      } catch {
        /* Keep the session copy. */
      }
    },
    [times, key],
  );
  const opened = useCallback(
    (id: string | string[]) => record(id, { opened: Date.now() }),
    [record],
  );
  return { times, record, opened };
}

export function groupDomains(nodes: readonly CanvasNode[]) {
  const groups = new Map<string, LinkNode[]>();
  for (const node of nodes) {
    if (node.kind !== 'link' || !parseCardUrl(node.url)) continue;
    const host = new URL(node.url).hostname;
    const group = groups.get(host) ?? [];
    group.push(node);
    groups.set(host, group);
  }
  return [...groups].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
export function bookmarkHtml(nodes: readonly CanvasNode[]) {
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>AtlasDesk</TITLE>',
    '<H1>AtlasDesk</H1>',
    '<DL><p>',
  ];
  for (const [domain, links] of groupDomains(nodes)) {
    lines.push(`<DT><H3>${escapeHtml(domain)}</H3>`, '<DL><p>');
    for (const n of links) {
      const title = escapeHtml(n.title ?? domain);
      lines.push(`<DT><A HREF="${escapeHtml(n.originalUrl ?? n.url)}">${title}</A>`);
    }
    lines.push('</DL><p>');
  }
  lines.push('</DL><p>');
  return lines.join('\n');
}
export function exportBookmarks(nodes: readonly CanvasNode[]) {
  const blob = new Blob([bookmarkHtml(nodes)], { type: 'text/html;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'AtlasDesk-bookmarks.html';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
