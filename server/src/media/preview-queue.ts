import { MAX_NODES, type LinkNode } from '@atlasdesk/shared';
import type { BoardStore } from '../storage/board-store.js';
import type { LinkPreview } from './link-preview.js';

export function schedulePreviews(store: BoardStore, preview: LinkPreview, automatically: boolean) {
  const pending = new Map<string, LinkNode>();
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let working: Promise<void> | undefined;
  let currentId: string | undefined;
  function enqueue(links: readonly LinkNode[]) {
    let queued = 0;
    if (shutdown.signal.aborted) return queued;
    for (const link of links) {
      if (pending.size >= MAX_NODES || pending.has(link.id) || link.id === currentId) continue;
      pending.set(link.id, link);
      queued++;
    }
    if (pending.size && !timer && !working)
      timer = setTimeout(() => {
        timer = undefined;
        working = drain()
          .catch(() => undefined)
          .finally(() => {
            working = undefined;
            currentId = undefined;
          });
      }, 300);
    return queued;
  }
  if (automatically) store.scheduleLinkPreviews(enqueue);
  async function drain() {
    for (const [id, link] of pending) {
      pending.delete(id);
      if (shutdown.signal.aborted) return;
      if (
        !store
          .read()
          .nodes.some(
            (node) =>
              node.id === id && node.kind === 'link' && node.url === link.url && !node.favicon,
          )
      )
        continue;
      currentId = id;
      const result = await preview.scan(link.url, true, shutdown.signal);
      if (shutdown.signal.aborted) return;
      await store.refreshAddedLink(link, result).catch(() => undefined);
      currentId = undefined;
    }
  }
  async function close() {
    store.scheduleLinkPreviews(undefined);
    clearTimeout(timer);
    shutdown.abort();
    pending.clear();
    await working;
  }
  return { enqueue, close };
}
