import type { CanvasNode } from './board.js';
import { parseCardUrl } from './media.js';

export type UrlMatch =
  | { kind: 'existing'; nodeId: string }
  | { kind: 'batch'; index: number }
  | { kind: 'new' }
  | { kind: 'invalid' };

// Only index the caller's visible cards. Never strip a query, path or hash.
export function classifyUrls(nodes: readonly CanvasNode[], urls: readonly string[]): UrlMatch[] {
  const seen = new Map<string, UrlMatch>();
  for (const node of nodes) {
    if (node.kind !== 'link') continue;
    const key = parseCardUrl(node.url);
    if (key && !seen.has(key)) seen.set(key, { kind: 'existing', nodeId: node.id });
  }
  return urls.map((raw, index) => {
    const key = parseCardUrl(raw);
    if (!key) return { kind: 'invalid' };
    const match = seen.get(key);
    if (match) return match;
    seen.set(key, { kind: 'batch', index });
    return { kind: 'new' };
  });
}
