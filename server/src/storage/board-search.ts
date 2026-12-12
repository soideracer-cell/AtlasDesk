import {
  MAX_NODES,
  MAX_SEARCH_RESULTS,
  fileDisplayName,
  imageFileName,
  markdownFileName,
  type BoardSearchResult,
  type BoardState,
  type CanvasNode,
  type MarkdownContent,
  type MarkdownNode,
  tagKey,
  type SearchFilters,
  type SearchHit,
  type SearchSnippet,
} from '@atlasdesk/shared';

const snippetContext = 32;
const markdownReadSlots = 4;
const maxCachedMarkdownBytes = 32 * 1024 * 1024;
type ReadMarkdown = (contentId: string) => Promise<MarkdownContent>;

function snippetFor(text: string, pattern: RegExp): SearchSnippet | undefined {
  const found = pattern.exec(text);
  if (!found) return undefined;
  const end = found.index + found[0].length;
  const start = Math.max(0, found.index - snippetContext);
  const limit = Math.min(end + snippetContext, text.length);
  const before = text.slice(start, found.index).replace(/^[\uDC00-\uDFFF]/u, '');
  const after = text.slice(end, limit).replace(/[\uD800-\uDBFF]$/u, '');
  return {
    before: start > 0 ? `…${before}` : before,
    match: found[0],
    after: limit < text.length ? `${after}…` : after,
  };
}

export function searchableNames(node: CanvasNode): [string, ...string[]] {
  switch (node.kind) {
    case 'link':
      return [
        node.title ?? new URL(node.url).hostname,
        node.url,
        node.titles?.page ?? '',
        node.titles?.original ?? '',
      ];
    case 'markdown':
      return [markdownFileName(node)];
    case 'image': {
      const exported = imageFileName(node);
      return [fileDisplayName(node), node.name ?? '', exported];
    }
    case 'file':
      return [fileDisplayName(node), node.name];
  }
}

export type SearchOptions = SearchFilters & {
  active?: ReadonlySet<string>;
  offset?: number;
  limit?: number;
};
export class BoardSearch {
  private readonly notes = new Map<string, string>();
  private cachedBytes = 0;
  private pending = Promise.resolve();

  search(
    board: BoardState,
    query: string,
    read: ReadMarkdown,
    signal: AbortSignal,
    options: SearchOptions = {},
  ) {
    const result = this.pending.then(() => this.find(board, query, read, signal, options));
    this.pending = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async find(
    board: BoardState,
    query: string,
    read: ReadMarkdown,
    signal: AbortSignal,
    { kind, zoneId, tag, active, offset = 0, limit = MAX_SEARCH_RESULTS }: SearchOptions,
  ): Promise<BoardSearchResult> {
    signal.throwIfAborted();
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
    const hits: SearchHit[] = [];
    const zones = new Map(board.zones.map(({ id, title }) => [id, title]));
    const notes: { node: MarkdownNode; key: string; cached: string | undefined }[] = [];
    let incomplete = false;

    const labels = new Map<string, string[]>();
    for (const label of board.labeling?.tags ?? []) {
      for (const id of label.nodeIds) {
        const list = labels.get(id) ?? [];
        list.push(label.name);
        labels.set(id, list);
      }
    }
    for (const { id, title, settings } of board.zones) {
      if (kind || tag || (zoneId && zoneId !== id) || (active && !active.has(id))) continue;
      const snippet =
        snippetFor(title, pattern) ?? snippetFor(settings?.description ?? '', pattern);
      if (snippet) hits.push({ id, title, kind: 'zone', zoneTitle: null, snippet });
    }

    for (const node of board.nodes) {
      if (kind && kind !== node.kind) continue;
      if (zoneId && zoneId !== (node.zoneId ?? 'loose')) continue;
      if (active && !active.has(node.id)) continue;
      const names = labels.get(node.id) ?? [];
      if (tag && !names.some((n) => tagKey(n) === tagKey(tag))) continue;
      const [title, ...alternates] = searchableNames(node);
      if (node.kind === 'link' && node.personalDescription)
        alternates.push(node.personalDescription);
      if (node.kind === 'link' && node.description) alternates.push(node.description);
      alternates.push(...names);
      let snippet = snippetFor(title, pattern);
      for (const alternate of alternates) {
        if (snippet) break;
        snippet = snippetFor(alternate, pattern);
      }
      if (snippet) {
        const zoneTitle = zones.get(node.zoneId ?? '') ?? null;
        hits.push({ id: node.id, kind: node.kind, title, zoneTitle, snippet });
      } else if (node.kind === 'markdown') {
        const key = `${board.boardId}/${node.contentId}`;
        // Keep this scan's warm entries available even if new reads evict them from the cache.
        notes.push({ node, key, cached: this.notes.get(key) });
      }
    }

    // Use the immutable content IDs from the same snapshot as the names and locations.
    for (let offset = 0; offset < notes.length; offset += markdownReadSlots) {
      signal.throwIfAborted();
      const group = await Promise.allSettled(
        notes.slice(offset, offset + markdownReadSlots).map(async ({ node, key, cached }) => {
          const markdown = cached ?? (await this.readCached(key, node.contentId, read));
          const snippet = snippetFor(markdown, pattern);
          if (!snippet) return;
          return {
            id: node.id,
            kind: node.kind,
            title: markdownFileName(node),
            zoneTitle: zones.get(node.zoneId ?? '') ?? null,
            snippet,
          };
        }),
      );
      for (const match of group) {
        if (match.status === 'rejected') incomplete = true;
        else if (match.value) hits.push(match.value);
      }
    }

    signal.throwIfAborted();
    return {
      boardId: board.boardId,
      revision: board.revision,
      hits: hits.slice(offset, offset + limit),
      total: hits.length,
      truncated: hits.length > offset + limit,
      incomplete,
    };
  }

  private async readCached(key: string, contentId: string, read: ReadMarkdown) {
    const cached = this.notes.get(key);
    if (cached !== undefined) return cached;
    const { markdown } = await read(contentId);
    if (!this.notes.has(key)) {
      this.notes.set(key, markdown);
      this.cachedBytes += markdown.length * 2;
    }
    while (this.cachedBytes > maxCachedMarkdownBytes || this.notes.size > MAX_NODES) {
      const oldest = this.notes.entries().next().value;
      if (!oldest) break;
      this.notes.delete(oldest[0]);
      this.cachedBytes -= oldest[1].length * 2;
    }
    return markdown;
  }
}
