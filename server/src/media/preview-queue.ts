import { MAX_NODES, type LinkNode } from '@atlasdesk/shared';
import type { BoardStore } from '../storage/board-store.js';
import type { LinkPreview } from './link-preview.js';

export function schedulePreviews(store: BoardStore, preview: LinkPreview) {
  const pending = new Map<string, LinkNode>();
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let working: Promise<void> | undefined;
  store.scheduleLinkPreviews((links) => {
    for (const link of links) if (pending.size < MAX_NODES) pending.set(link.id, link);
    if (pending.size && !timer && !working)
      timer = setTimeout(() => {
        timer = undefined;
        working = drain()
          .catch(() => undefined)
          .finally(() => {
            working = undefined;
          });
      }, 300);
  });
  async function drain() {
    for (const [id, link] of pending) {
      pending.delete(id);
      if (shutdown.signal.aborted) return;
      if (
        !store
          .read()
          .nodes.some((node) => node.id === id && node.kind === 'link' && node.url === link.url)
      )
        continue;
      const result = await preview.scan(link.url, true, shutdown.signal);
      if (shutdown.signal.aborted) return;
      await store.refreshAddedLink(link, result).catch(() => undefined);
    }
  }
  return async () => {
    store.scheduleLinkPreviews(undefined);
    clearTimeout(timer);
    shutdown.abort();
    pending.clear();
    await working;
  };
}
