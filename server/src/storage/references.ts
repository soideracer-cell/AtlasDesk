import {
  fileDisplayName,
  MAX_REFERENCES,
  referenceTarget,
  type ReferenceIndex,
} from '@atlasdesk/shared';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { BoardStore } from './board-store.js';

interface Part {
  type: string;
  value?: string;
  url?: string;
  children?: readonly Part[];
}
function text(node: Part): string {
  return node.value ?? node.children?.map(text).join('') ?? '';
}

export async function referenceIndex(
  store: BoardStore,
  signal: AbortSignal,
): Promise<ReferenceIndex> {
  const board = store.read();
  const zones = new Map(board.zones.map((zone) => [zone.id, zone.title]));
  const result: ReferenceIndex = {
    boardId: board.boardId,
    revision: board.revision,
    partial: false,
    cards: [],
    links: [],
  };
  for (const card of board.nodes) {
    signal.throwIfAborted();
    let label =
      card.kind === 'link'
        ? card.title || card.url
        : card.kind === 'markdown'
          ? (card.name ?? 'Markdown 便签')
          : fileDisplayName(card);
    if (card.kind === 'markdown') {
      try {
        const content = await store.readMarkdown(card.id);
        if (content.contentId !== card.contentId) {
          result.partial = true;
          continue;
        }
        const root = fromMarkdown(content.markdown);
        const heading = root.children.find((n) => n.type === 'heading');
        if (heading && text(heading).trim()) label = text(heading).trim().slice(0, 180);
        const pending: Part[] = [root];
        while (pending.length) {
          const node = pending.pop()!;
          if (node.type === 'link' && node.url) {
            const target = referenceTarget(node.url);
            if (target) {
              if (result.links.length === MAX_REFERENCES) {
                result.partial = true;
                break;
              }
              result.links.push({
                source: card.id,
                ...target,
                description: text(node).trim().slice(0, 120),
              });
            }
          }
          if (node.children)
            for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
        }
      } catch {
        result.partial = true;
      }
    }
    result.cards.push({ id: card.id, label, zone: zones.get(card.zoneId ?? '') ?? '未分区' });
  }
  return result;
}
