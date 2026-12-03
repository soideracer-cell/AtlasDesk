import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardSummary, Id, type AgentSetup } from '@atlasdesk/shared';
import { diskOperations, writeImmutableFile } from './atomic-write.js';
import { BoardError, BoardStore } from './board-store.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const directoryName = 'boards';
const metadataName = 'title.json';

export interface OpenBoard {
  store: BoardStore;
  agentSetup: AgentSetup;
  close: () => Promise<void>;
}

export class BoardLibrary {
  private readonly opened = new Map<string, Promise<OpenBoard>>();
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
          this.readSummary(directory, entry.name).catch(() => ({
            id: entry.name,
            title: `画布 ${entry.name.slice(0, 8)}`,
          })),
        ];
      }),
    );
    added.sort(
      (first, second) =>
        first.title.localeCompare(second.title) || first.id.localeCompare(second.id),
    );
    return {
      defaultBoardId: this.initialId,
      boards: [{ id: this.initialId, title: '默认画布' }, ...added],
    };
  }

  async create(title: string): Promise<BoardSummary> {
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

  async close() {
    this.closing = true;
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

  private async readSummary(directory: string, id: string) {
    const boardRoot = await checkedDirectory(directory, id);
    const metadata = await checkedFile(boardRoot, boardRoot, metadataName);
    if ((await lstat(metadata)).size > 1024) throw new Error('Invalid board title file.');
    const summary = BoardSummary.parse(JSON.parse(await readFile(metadata, 'utf8')));
    if (summary.id !== id) throw new Error('Board title and folder IDs do not match.');
    return summary;
  }

  private async openAdditional(id: string) {
    const directory = await this.directory();
    if (!directory || !Id.safeParse(id).success || id === this.initialId)
      throw new BoardError('NOT_FOUND', 'Board not found');
    const boardRoot = await checkedDirectory(directory, id).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) throw new BoardError('NOT_FOUND', 'Board not found');
      throw error;
    });
    return this.openBoard(boardRoot, id);
  }
}
