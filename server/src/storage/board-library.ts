import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BoardCopyMapping,
  BoardCopyRequest,
  BoardMoveRequest,
  BoardSummary,
  Id,
  MAX_COPY_CARDS,
  type AgentSetup,
  type RenameBoardRequest,
} from '@atlasdesk/shared';
import { z } from 'zod';
import {
  atomicWrite,
  diskOperations,
  ReplacedFileSyncError,
  writeImmutableFile,
} from './atomic-write.js';
import { BoardError, BoardStore } from './board-store.js';
import { AgentRegistry } from '../mcp/agent-registry.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const directoryName = 'boards';
const metadataName = 'title.json';
const copyFolder = 'copy-operations';
const ReservedTransfer = z.union([BoardCopyRequest, BoardMoveRequest]);
const CopyIntent = z.strictObject({
  sourceBoardId: Id,
  request: ReservedTransfer,
  mappings: z.array(BoardCopyMapping).min(1).max(MAX_COPY_CARDS),
});

async function readCopyIntent(path: string, size: number) {
  if (size > 64 * 1024) throw new Error('Copy intent exceeds its size limit');
  const intent = CopyIntent.parse(JSON.parse(await readFile(path, 'utf8')));
  const { mappings, request } = intent;
  if (
    mappings.length !== request.nodeIds.length ||
    mappings.some(({ sourceNodeId }, index) => sourceNodeId !== request.nodeIds[index]) ||
    new Set(mappings.map(({ targetNodeId }) => targetNodeId)).size !== mappings.length
  )
    throw new Error('Invalid copy mapping');
  return intent;
}

export interface OpenBoard {
  store: BoardStore;
  agentSetup: AgentSetup;
  agentRegistry?: AgentRegistry;
  close: () => Promise<void>;
}

export class BoardLibrary {
  private readonly opened = new Map<string, Promise<OpenBoard>>();
  private titleWrites = Promise.resolve();
  private copyWrites = Promise.resolve();
  private closing = false;

  constructor(
    private readonly root: string,
    private readonly initialId: string,
    private readonly openBoard: (directory: string, id: string) => Promise<OpenBoard>,
  ) {}

  async list() {
    const directory = await this.directory();
    const entries = directory ? await readdir(directory, { withFileTypes: true }) : [];
    const added = await Promise.all(
      entries.flatMap((entry) => {
        if (!entry.isDirectory() || !Id.safeParse(entry.name).success || !directory) return [];
        return [
          checkedDirectory(directory, entry.name)
            .then((boardRoot) => this.readSummary(boardRoot, entry.name))
            .catch(() => this.fallbackSummary(entry.name)),
        ];
      }),
    );
    added.sort(
      (first, second) =>
        first.title.localeCompare(second.title) || first.id.localeCompare(second.id),
    );
    const initial = await this.readSummary(this.root, this.initialId).catch(() =>
      this.fallbackSummary(this.initialId),
    );
    return { defaultBoardId: this.initialId, boards: [initial, ...added] };
  }

  create(title: string): Promise<BoardSummary> {
    return this.serializeTitles(() => this.createBoard(title));
  }

  private async createBoard(title: string): Promise<BoardSummary> {
    const directory = await this.directory(true);
    if (!directory) throw new Error('Could not create boards directory.');
    const board = BoardSummary.parse({ id: randomUUID(), title });
    const staging = await mkdtemp(join(directory, '.new-'));
    try {
      const store = await BoardStore.open(staging, { init: true, boardId: board.id });
      await store.close();
      await writeImmutableFile(join(staging, metadataName), JSON.stringify(board), diskOperations);
      await rename(staging, join(directory, board.id));
      await diskOperations.syncDirectory(directory);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return board;
  }

  rename(id: string, { title, expectedTitle }: RenameBoardRequest) {
    return this.serializeTitles(async () => {
      try {
        let boardRoot = this.root;
        if (id !== this.initialId) {
          // Take the board's normal directory lock before writing its metadata.
          await this.open(id);
          boardRoot = await this.additionalRoot(id);
        }
        const current = await this.readSummary(boardRoot, id).catch((error: unknown) => {
          if (hasCode(error, 'ENOENT')) return this.fallbackSummary(id);
          throw error;
        });
        if (current.title !== expectedTitle) return { board: current, conflict: true };
        if (current.title === title) return { board: current, conflict: false };

        const board = { id, title };
        const path = await checkedFile(boardRoot, boardRoot, metadataName, true);
        await atomicWrite(path, JSON.stringify(board), diskOperations);
        return { board, conflict: false };
      } catch (error) {
        if (error instanceof BoardError) throw error;
        throw new BoardError(
          error instanceof ReplacedFileSyncError ? 'COMMIT_UNCERTAIN' : 'STORAGE_UNAVAILABLE',
          'Could not save board title',
          undefined,
          { cause: error },
        );
      }
    });
  }

  private serializeTitles<T>(operation: () => Promise<T>) {
    if (this.closing) throw new BoardError('STORAGE_UNAVAILABLE', 'AtlasDesk is closing');
    const result = this.titleWrites.then(operation);
    this.titleWrites = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  captureForBackup<T>(initial: BoardStore, capture: () => Promise<T>) {
    if (this.closing) throw new BoardError('STORAGE_UNAVAILABLE', 'AtlasDesk is closing');
    const result = Promise.all([this.titleWrites, this.copyWrites]).then(async () => {
      const { boards } = await this.list();
      const stores = await Promise.all(
        boards
          .filter(({ id }) => id !== this.initialId)
          .map(async ({ id }) => (await this.open(id)).store),
      );
      return BoardStore.withStableBoards([initial, ...stores], capture);
    });
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.titleWrites = settled;
    this.copyWrites = settled;
    return result;
  }

  open(id: string): Promise<OpenBoard> {
    if (this.closing) throw new BoardError('STORAGE_UNAVAILABLE', 'AtlasDesk is closing');
    const active = this.opened.get(id);
    if (active) return active;
    const opening = this.openAdditional(id).catch((error: unknown) => {
      this.opened.delete(id);
      throw error;
    });
    this.opened.set(id, opening);
    return opening;
  }

  // Inspect only the small, private authorization journal on cold boards.
  // Unshared boards never get a store or MCP socket just for listing shares.
  async sharedBoards(boards: readonly BoardSummary[]) {
    const opened: { summary: BoardSummary; board: OpenBoard }[] = [];
    let incomplete = false;
    for (const summary of boards) {
      if (summary.id === this.initialId) continue;
      try {
        const active = this.opened.get(summary.id);
        if (!active) {
          const root = await this.additionalRoot(summary.id);
          if (!(await AgentRegistry.open(root, summary.id)).hasPersistentShares) continue;
        }
        const board = await this.open(summary.id);
        if (board.agentRegistry?.hasPersistentShares) opened.push({ summary, board });
      } catch {
        incomplete = true;
      }
    }
    return { opened, incomplete };
  }

  async restoreSharedEndpoints() {
    const { boards } = await this.list();
    return !(await this.sharedBoards(boards)).incomplete;
  }

  async close() {
    this.closing = true;
    await this.titleWrites;
    await this.copyWrites;
    const releases = await Promise.allSettled(
      [...this.opened.values()].map(async (board) => {
        await (await board).close();
      }),
    );
    const failures = releases.filter((result) => result.status === 'rejected');
    if (failures.length)
      throw new AggregateError(
        failures.map((failure) => failure.reason),
        'Could not close a board',
      );
  }

  reserveCopy(sourceBoardId: string, input: BoardCopyRequest | BoardMoveRequest) {
    if (this.closing) throw new BoardError('STORAGE_UNAVAILABLE', 'AtlasDesk is closing');
    const request = ReservedTransfer.parse(input);
    const progress = this.copyWrites.then(async () => {
      try {
        await mkdir(join(this.root, copyFolder), { mode: 0o700 }).catch((error: unknown) => {
          if (!hasCode(error, 'EEXIST')) throw error;
        });
        const directory = await checkedDirectory(this.root, copyFolder);
        const path = await checkedFile(directory, directory, `${request.operationId}.json`, true);
        const entry = await lstat(path).catch((error: unknown) => {
          if (hasCode(error, 'ENOENT')) return undefined;
          throw error;
        });
        if (entry) {
          const intent = await readCopyIntent(path, entry.size);
          if (
            intent.sourceBoardId !== sourceBoardId ||
            JSON.stringify(intent.request) !== JSON.stringify(request)
          )
            throw new BoardError(
              'COPY_CONFLICT',
              'Copy operation ID is reserved for a different request',
            );
          return intent.mappings;
        }
        const mappings = request.nodeIds.map((sourceNodeId) => ({
          sourceNodeId,
          targetNodeId: randomUUID(),
        }));
        await atomicWrite(
          path,
          JSON.stringify({ sourceBoardId, request, mappings }),
          diskOperations,
        );
        return mappings;
      } catch (error) {
        if (error instanceof BoardError) throw error;
        throw new BoardError(
          'STORAGE_UNAVAILABLE',
          'Could not reserve the copy operation',
          undefined,
          { cause: error },
        );
      }
    });
    this.copyWrites = progress.then(
      () => undefined,
      () => undefined,
    );
    return progress;
  }

  async pendingMoves(sourceBoardId: string, settled: ReadonlySet<string>) {
    const transfers = await this.scanTransfers((id) => !settled.has(id));
    return transfers.flatMap(({ intent }) =>
      intent.sourceBoardId === sourceBoardId && 'sourceLayout' in intent.request
        ? [intent.request]
        : [],
    );
  }

  async transferHistory(boardId: string) {
    const transfers = await this.scanTransfers();
    return transfers.filter(
      ({ intent }) => intent.sourceBoardId === boardId || intent.request.targetBoardId === boardId,
    );
  }

  async transferIntent(id: string) {
    try {
      if (!Id.safeParse(id).success) throw new Error('Invalid operation ID');
      const directory = await checkedDirectory(this.root, copyFolder);
      return (await this.readTransfer(directory, id)).intent;
    } catch (error) {
      throw new BoardError('UNDO_UNAVAILABLE', 'Could not verify the transfer record', undefined, {
        cause: error,
      });
    }
  }

  private async readTransfer(directory: string, id: string) {
    const path = await checkedFile(directory, directory, `${id}.json`);
    const stats = await lstat(path);
    const intent = await readCopyIntent(path, stats.size);
    if (intent.request.operationId !== id)
      throw new Error('Invalid operation ID in transfer record');
    return { intent, modified: stats.mtimeMs };
  }

  private async scanTransfers(include?: (id: string) => boolean) {
    const directory = await checkedDirectory(this.root, copyFolder).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw error;
    });
    if (!directory) return [];
    const entries = await readdir(directory, { withFileTypes: true });
    const transfers: Awaited<ReturnType<BoardLibrary['readTransfer']>>[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -5);
      if ((include && !include(id)) || !Id.safeParse(id).success) continue;
      const record = await this.readTransfer(directory, id).catch(() => undefined);
      if (record) transfers.push(record);
    }
    return transfers.sort((a, b) => b.modified - a.modified);
  }

  private async directory(create = false) {
    if (create) {
      await mkdir(join(this.root, directoryName), { mode: 0o700 }).catch((error: unknown) => {
        if (!hasCode(error, 'EEXIST')) throw error;
      });
    }
    return checkedDirectory(this.root, directoryName).catch((error: unknown) => {
      if (!create && hasCode(error, 'ENOENT')) return undefined;
      throw error;
    });
  }

  private fallbackSummary(id: string): BoardSummary {
    return { id, title: id === this.initialId ? '默认画布' : `画布 ${id.slice(0, 8)}` };
  }

  private async readSummary(boardRoot: string, id: string) {
    const metadata = await checkedFile(boardRoot, boardRoot, metadataName);
    if ((await lstat(metadata)).size > 1024) throw new Error('Invalid board title file.');
    const summary = BoardSummary.parse(JSON.parse(await readFile(metadata, 'utf8')));
    if (summary.id !== id) throw new Error('Board title and folder IDs do not match.');
    return summary;
  }

  private async additionalRoot(id: string) {
    const directory = await this.directory();
    if (!directory || !Id.safeParse(id).success || id === this.initialId)
      throw new BoardError('NOT_FOUND', 'Board not found');
    return checkedDirectory(directory, id).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) throw new BoardError('NOT_FOUND', 'Board not found');
      throw error;
    });
  }

  private async openAdditional(id: string) {
    return this.openBoard(await this.additionalRoot(id), id);
  }
}
