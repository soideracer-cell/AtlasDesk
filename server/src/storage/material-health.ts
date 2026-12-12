import { MAX_NODES, type MaterialHealth } from '@atlasdesk/shared';
import { visitOverlaps } from './overlaps.js';
import type { BoardStore } from './board-store.js';
import type { ImportDirectory } from './import-directory.js';

async function inspectInbox(
  inbox: ImportDirectory | undefined,
  signal: AbortSignal,
): Promise<MaterialHealth['inbox']> {
  const paths: string[] = [];
  if (!inbox) return { state: 'disabled', paths };
  const directories: (string | undefined)[] = [undefined];
  let partial = false;
  // Bound the breadth and number of directory reads, including trees of empty folders.
  let pages = 0;
  for (const directory of directories) {
    let after: string | undefined;
    do {
      signal.throwIfAborted();
      if (++pages > 256) return { state: 'partial', paths };
      const page = await inbox.list({ directory, after }).catch(() => null);
      if (!page || !page.exists) {
        if (page && !directory) return { state: 'missing', paths };
        partial = true;
        break;
      }
      for (const entry of page.entries) {
        if (entry.kind === 'directory') {
          if (directories.length < 256) directories.push(entry.path);
          else partial = true;
        } else if (paths.length < MAX_NODES) paths.push(entry.path);
        else return { state: 'partial', paths };
      }
      after = page.nextAfter ?? undefined;
    } while (after);
  }
  return { state: partial ? 'partial' : 'ready', paths };
}
export async function inspectMaterials(
  store: BoardStore,
  inbox: ImportDirectory | undefined,
  signal: AbortSignal,
  canReveal = false,
): Promise<MaterialHealth> {
  const board = store.read();
  const [files, listing] = await Promise.all([
    store.inspectOriginals(board, signal),
    inspectInbox(inbox, signal),
  ]);
  signal.throwIfAborted();
  const hits = new Map<string, MaterialHealth['overlaps'][number]>();
  function add(id: string, other: string) {
    const entry = hits.get(id);
    if (entry) entry.count++;
    else hits.set(id, { id, other, count: 1 });
  }
  visitOverlaps(board, undefined, (a, b) => {
    add(a.id, b.id);
    add(b.id, a.id);
  });
  return {
    canReveal,
    boardId: board.boardId,
    revision: board.revision,
    inbox: listing,
    ...files,
    overlaps: Array.from(hits.values()),
  };
}
