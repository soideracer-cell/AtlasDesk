import { removePageCopy } from './page-copy.js';
import { mkdir, open, readdir, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CanvasNode,
  FileName,
  HistorySource,
  Id,
  MAX_BOARD_BYTES,
  MAX_MARKDOWN_BYTES,
  MAX_NODES,
  MAX_NOTE_VERSIONS,
  NoteVersion,
  Revision,
  TRASH_PAGE_SIZE,
  effectiveLinkTitle,
  imageFileName,
  isManagedFile,
  linkTitles,
  markdownFileName,
  type BoardState,
  type NoteVersionItem,
  type TrashItem,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, type DiskOperations } from './atomic-write.js';
import { fileStamp, managedFilePath } from './managed-files.js';
import { boardManifestDigest, type OperationHistory } from './operation-history.js';
import { checkedDirectory, checkedFile, checkedFilePath, hasCode } from './paths.js';

const TrashRecord = z.strictObject({
  node: CanvasNode,
  deletionId: Id,
  deletedAt: z.iso.datetime(),
  source: HistorySource,
  zoneTitle: z.string().optional(),
  hasManagedFile: z.boolean(),
});
export type TrashRecord = z.infer<typeof TrashRecord>;
const Change = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('delete'), record: TrashRecord }),
  z.strictObject({
    kind: z.literal('restore'),
    record: TrashRecord,
    filename: FileName.optional(),
  }),
  z.strictObject({
    kind: z.literal('purge'),
    record: TrashRecord,
    assets: z.array(z.string().regex(/^[0-9a-f-]{36}\.(bin|png|jpg|webp)$/)),
  }),
  z.strictObject({ kind: z.literal('version'), id: Id, version: NoteVersion }),
  z.strictObject({
    kind: z.enum(['batch-delete', 'batch-restore']),
    records: z
      .array(TrashRecord)
      .min(1)
      .max(MAX_NODES)
      .refine((items) => new Set(items.map(({ node }) => node.id)).size === items.length),
  }),
  z.strictObject({
    kind: z.literal('batch-copy'),
    files: z
      .array(
        z.strictObject({
          id: Id,
          name: FileName,
          staged: z.string().regex(/^[a-f0-9-]{36}\.tmp$/),
          stamp: z.string().regex(/^\d+:\d+$/),
        }),
      )
      .min(1)
      .max(MAX_NODES),
  }),
]);
export type RecoveryChange = z.infer<typeof Change>;
type CardChange = Extract<RecoveryChange, { kind: 'delete' | 'restore' }>;
const Pending = z.strictObject({
  boardId: Id,
  revision: Revision,
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  previousDigest: z.string().regex(/^[0-9a-f]{64}$/),
  change: Change,
});
const VersionList = z.array(NoteVersion).max(MAX_NOTE_VERSIONS);
const maxVersionBytes = 6 * MAX_MARKDOWN_BYTES + 1024;

async function exists(path: () => Promise<string>) {
  try {
    return await path();
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

async function readJson<T>(path: string, schema: z.ZodType<T>, limit: number) {
  const handle = await open(path, 'r');
  try {
    if ((await handle.stat()).size > limit) throw new Error('Recovery metadata exceeds its limit');
    return schema.parse(JSON.parse(await handle.readFile('utf8')));
  } finally {
    await handle.close();
  }
}

function cardName(id: string, extension: 'json' | 'bin') {
  return `card-${Id.parse(id)}.${extension}`;
}

function noteName(id: string) {
  return `note-${Id.parse(id)}.json`;
}

function summarize(record: TrashRecord): TrashItem {
  const { node, deletionId, deletedAt, source, zoneTitle, hasManagedFile } = record;
  const filename =
    node.kind === 'markdown'
      ? markdownFileName(node)
      : node.kind === 'image'
        ? (node.name ?? imageFileName(node))
        : node.kind === 'file'
          ? node.name
          : undefined;
  const title =
    node.kind === 'link'
      ? (effectiveLinkTitle(linkTitles(node)) ?? node.url)
      : ('displayName' in node && node.displayName) || filename!;
  return {
    id: node.id,
    deletionId,
    kind: node.kind,
    title,
    ...(isManagedFile(node) && { filename: node.name }),
    zoneTitle,
    deletedAt,
    source,
    missingFile: isManagedFile(node) && !hasManagedFile,
  };
}

export class BoardRecovery {
  private summaries?: TrashItem[];

  constructor(
    private readonly root: string,
    private readonly disk: DiskOperations,
  ) {}

  private async directory(create: boolean) {
    const name = 'recovery';
    if (create) {
      await mkdir(join(this.root, name), { mode: 0o700 }).then(
        () => this.disk.syncDirectory(this.root),
        (error: unknown) => {
          if (!hasCode(error, 'EEXIST')) throw error;
        },
      );
    }
    return checkedDirectory(this.root, name);
  }

  private async recordPath(id: string) {
    return checkedFile(this.root, await this.directory(false), cardName(id, 'json'));
  }

  async reserved(id: string) {
    return !!(await exists(() => this.recordPath(id)));
  }

  async getTrash(id: string) {
    const path = await exists(() => this.recordPath(id));
    if (!path) return;
    const record = await readJson(path, TrashRecord, MAX_BOARD_BYTES);
    if (record.node.id !== id || (record.hasManagedFile && !isManagedFile(record.node)))
      throw new Error('Invalid trashed card');
    return record;
  }

  async checkTrashFile(record: TrashRecord) {
    if (!record.hasManagedFile || !isManagedFile(record.node)) return true;
    const directory = await this.directory(false);
    const path = await exists(() =>
      checkedFile(this.root, directory, cardName(record.node.id, 'bin')),
    );
    return !!path && (await fileStamp(path)).stamp === record.node.managed.stamp;
  }

  async records() {
    const directory = await exists(() => this.directory(false));
    if (!directory) return [];
    const ids = (await readdir(directory))
      .filter((name) => name.startsWith('card-') && name.endsWith('.json'))
      .map((name) => Id.parse(name.slice(5, -5)));
    const records: TrashRecord[] = [];
    for (let index = 0; index < ids.length; index += 24) {
      const batch = await Promise.all(ids.slice(index, index + 24).map((id) => this.getTrash(id)));
      records.push(...batch.filter((record) => record !== undefined));
    }
    return records;
  }

  async listTrash(offset: number) {
    this.summaries ??= (await this.records())
      .map(summarize)
      .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt) || a.id.localeCompare(b.id));
    return {
      total: this.summaries.length,
      items: this.summaries.slice(offset, offset + TRASH_PAGE_SIZE),
    };
  }

  async rebindCopiedFiles(sourceStamp: (name: string) => string | undefined) {
    for (const record of await this.records()) {
      const { node } = record;
      const name = cardName(node.id, 'bin');
      if (
        !record.hasManagedFile ||
        !isManagedFile(node) ||
        sourceStamp(name) !== node.managed.stamp
      )
        continue;
      const directory = await this.directory(false);
      const path = await checkedFile(this.root, directory, name);
      const { stamp } = await fileStamp(path);
      await atomicWrite(
        await this.recordPath(node.id),
        JSON.stringify({ ...record, node: { ...node, managed: { stamp } } }),
        this.disk,
      );
    }
  }

  async readVersions(id: string) {
    const path = await exists(async () =>
      checkedFile(this.root, await this.directory(false), noteName(id)),
    );
    return path ? readJson(path, VersionList, MAX_NOTE_VERSIONS * maxVersionBytes) : [];
  }

  async listVersions(id: string): Promise<NoteVersionItem[]> {
    return (await this.readVersions(id)).map(({ id, savedAt, appearance, bytes }) => ({
      id,
      savedAt,
      appearance,
      bytes,
    }));
  }

  async stage(previous: BoardState, board: BoardState, change: RecoveryChange) {
    const directory = await this.directory(true);
    const journal = await checkedFile(this.root, directory, 'pending.json', true);
    if (await exists(() => checkedFilePath(this.root, journal)))
      throw new Error('Recovery is pending');
    const pending = Pending.parse({
      boardId: board.boardId,
      revision: board.revision,
      digest: boardManifestDigest(board),
      previousDigest: boardManifestDigest(previous),
      change,
    });
    await atomicWrite(journal, JSON.stringify(pending), this.disk);
    await this.placeFiles(directory, change, true, false);
  }

  async settle(board: BoardState, history: OperationHistory) {
    const directory = await exists(() => this.directory(false));
    if (!directory) return;
    const journal = await exists(() => checkedFile(this.root, directory, 'pending.json'));
    if (!journal) return;
    const { boardId, revision, digest, previousDigest, change } = await readJson(
      journal,
      Pending,
      2 * MAX_BOARD_BYTES,
    );
    const actual = boardManifestDigest(board);
    const committed = board.revision === revision && actual === digest;
    const rolledBack = board.revision === revision - 1 && actual === previousDigest;
    if (boardId !== board.boardId || (!committed && !rolledBack))
      throw new Error('Recovery operation does not match the board manifest');
    await this.placeFiles(directory, change, committed, true);
    if (committed) {
      if (change.kind === 'purge') await history.forgetCard(board, change.record.node.id);
      await this.publish(directory, change);
    }
    await this.disk.syncDirectory(directory);
    await unlink(journal);
    await this.disk.syncDirectory(directory);
  }

  private async placeFiles(
    directory: string,
    change: RecoveryChange,
    forward: boolean,
    retry: boolean,
  ) {
    if (change.kind === 'batch-copy') {
      const incoming = await exists(() => checkedDirectory(this.root, 'incoming'));
      for (const { id, name, staged, stamp } of change.files) {
        const path = incoming && (await checkedFile(this.root, incoming, staged, true));
        const live = await managedFilePath(this.root, id, name, true);
        const ready = path && (await exists(() => checkedFilePath(this.root, path)));
        const hasLive = !!(await exists(() => checkedFilePath(this.root, live)));
        if (forward) {
          if (ready && !hasLive) await this.disk.rename(ready, live);
          else if (!retry || ready || !hasLive)
            throw new Error('Cannot safely publish the copied file');
        } else if (ready) {
          await unlink(ready);
        } else if (hasLive && (await fileStamp(live)).stamp === stamp) {
          await unlink(live);
        }
        await this.disk.syncDirectory(dirname(live));
        if (!forward) {
          await rmdir(dirname(live)).catch((error: unknown) => {
            if (!hasCode(error, 'ENOTEMPTY') && !hasCode(error, 'ENOENT')) throw error;
          });
          await this.disk.syncDirectory(dirname(dirname(live)));
        }
        if (incoming) await this.disk.syncDirectory(incoming);
      }
      return;
    }
    if ('records' in change) {
      const kind = change.kind === 'batch-delete' ? 'delete' : 'restore';
      for (const record of change.records)
        await this.placeFile(directory, { kind, record }, forward, retry);
    } else if (change.kind === 'delete' || change.kind === 'restore') {
      await this.placeFile(directory, change, forward, retry);
    }
  }

  private async placeFile(directory: string, change: CardChange, forward: boolean, retry: boolean) {
    const { node, hasManagedFile } = change.record;
    if (!hasManagedFile || !isManagedFile(node)) return;
    const filename = change.kind === 'restore' ? (change.filename ?? node.name) : node.name;
    const live = await managedFilePath(this.root, node.id, filename, true);
    const parked = await checkedFile(this.root, directory, cardName(node.id, 'bin'), true);
    const to = (change.kind === 'delete') === forward ? parked : live;
    const from = to === parked ? live : parked;
    const targetExists = await exists(() => checkedFilePath(this.root, to));
    const sourceExists = await exists(() => checkedFilePath(this.root, from));
    if (!(retry && targetExists && !sourceExists)) {
      if (!sourceExists || targetExists) throw new Error('Cannot safely move the recovery file');
      await this.disk.rename(from, to);
    }
    await this.disk.syncDirectory(dirname(to));
    await this.disk.syncDirectory(dirname(from));
  }

  private async remove(directory: string, name: string) {
    const path = await exists(() => checkedFile(this.root, directory, name));
    if (path) await unlink(path);
  }

  private async publish(directory: string, change: RecoveryChange) {
    if (change.kind === 'batch-copy') return;
    if ('records' in change) {
      const kind = change.kind === 'batch-delete' ? 'delete' : 'restore';
      for (const record of change.records) await this.publish(directory, { kind, record });
      return;
    }
    if (change.kind === 'version') {
      const path = await checkedFile(this.root, directory, noteName(change.id), true);
      const current = await this.readVersions(change.id);
      if (current[0]?.id === change.version.id) return;
      const next = [change.version, ...current].slice(0, MAX_NOTE_VERSIONS);
      await atomicWrite(path, JSON.stringify(next), this.disk);
      return;
    }
    const { node } = change.record;
    this.summaries = undefined;
    if (change.kind === 'delete') {
      const path = await checkedFile(this.root, directory, cardName(node.id, 'json'), true);
      await atomicWrite(path, JSON.stringify(change.record), this.disk);
      return;
    }
    if (change.kind === 'purge') {
      await this.remove(directory, cardName(node.id, 'bin'));
      if (node.kind === 'markdown') await this.remove(directory, noteName(node.id));
      if (node.kind === 'link') await removePageCopy(this.root, node.id, this.disk);
      if (change.assets.length) {
        const assets = await checkedDirectory(this.root, 'assets');
        for (const name of change.assets) await this.remove(assets, name);
        await this.disk.syncDirectory(assets);
      }
    }
    await this.remove(directory, cardName(node.id, 'json'));
  }
}
