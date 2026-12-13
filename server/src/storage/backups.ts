import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { Id, isManagedFile } from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, diskOperations, type DiskOperations } from './atomic-write.js';
import {
  BackupEntry,
  assertSameInventory,
  captureInventory,
  createBackupDirectory,
  localBackupPath,
  readBackupFile,
  relationship,
  safeBackupPart,
  storedInventory,
  type BackupSource,
} from './backup-files.js';
import { recoveryIndex } from './backup-index.js';
import { BackupObjects, fileEntries } from './backup-objects.js';
import { inspectStoredBoard } from './board-store.js';
import { BoardRecovery } from './board-recovery.js';
import { acquireLock } from './directory-lock.js';
import { fileStamp, managedFilePath, recoverManagedOperations } from './managed-files.js';
import { OperationHistory } from './operation-history.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const manifestName = 'manifest.json';
const maxManifestBytes = 64 * 1024 * 1024;
const maxEntries = 100_000;
const Reason = z.enum(['manual', 'upgrade', 'scheduled']);
export type BackupReason = z.infer<typeof Reason>;
const Summary = z.object({
  id: Id,
  boardId: Id,
  createdAt: z.iso.datetime(),
  reason: Reason,
  programVersion: z.string().min(1).max(64),
  bytes: z.int().nonnegative(),
  files: z.int().nonnegative(),
  mode: z.literal('incremental').optional(),
  writtenBytes: z.int().nonnegative().optional(),
  writtenFiles: z.int().nonnegative().optional(),
});
const Manifest = z.discriminatedUnion('schemaVersion', [
  Summary.omit({ mode: true, writtenBytes: true, writtenFiles: true })
    .strict()
    .extend({
      schemaVersion: z.literal(1),
      entries: z.array(BackupEntry).max(maxEntries),
    }),
  Summary.strict().extend({
    schemaVersion: z.literal(2),
    mode: z.literal('incremental'),
    writtenBytes: z.int().nonnegative(),
    writtenFiles: z.int().nonnegative(),
    entries: z.array(BackupEntry).max(maxEntries),
  }),
]);
type Manifest = z.infer<typeof Manifest>;

export const BackupSettings = z.strictObject({
  intervalHours: z.int().min(0).max(720).default(0),
  incremental: z.boolean().default(false),
  keep: z.int().min(1).max(100).default(5),
  maxBytes: z
    .int()
    .positive()
    .default(5 * 1024 ** 3),
});
export type BackupSettings = z.infer<typeof BackupSettings>;

export function assertBackupLocation(root: string, source: BackupSource) {
  if (
    relationship(root, source.board) ||
    (source.inbox && (relationship(source.inbox, root) || relationship(root, source.inbox)))
  )
    throw new Error('Backup repository overlaps the source data');
  // A repository inside Board is supported only at the reserved top-level path.
  if (relationship(source.board, root) && relative(resolve(source.board, 'backups'), root) !== '')
    throw new Error('Choose a repository outside Board or its reserved backups folder');
}

function totals(entries: readonly BackupEntry[]) {
  let bytes = 0;
  let files = 0;
  for (const entry of entries) {
    if (entry.kind !== 'file') continue;
    bytes += entry.bytes;
    files++;
  }
  return { bytes, files };
}

function storageCost(point: Manifest, hashes: ReadonlySet<string>) {
  const fresh = new Map<string, number>();
  if (point.schemaVersion === 1) return { bytes: point.bytes, fresh };
  for (const { sha256, bytes } of fileEntries(point.entries)) {
    if (!hashes.has(sha256)) fresh.set(sha256, bytes);
  }
  return { bytes: [...fresh.values()].reduce((total, bytes) => total + bytes, 0), fresh };
}

export async function boardRoots(root: string) {
  const result = [{ absolute: root, prefix: 'Board' }];
  const boards = await checkedDirectory(root, 'boards').catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
  if (!boards) return result;
  for (const id of (await readdir(boards)).filter((name) => Id.safeParse(name).success).sort()) {
    result.push({ absolute: await checkedDirectory(boards, id), prefix: `Board/boards/${id}` });
  }
  return result;
}

async function checkedBoards(data: string) {
  const root = join(data, 'Board');
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || !relationship(root, await realpath(root)))
    throw new Error('Invalid Board folder in recovery point');
  const items = [];
  for (const { absolute, prefix } of await boardRoots(root)) {
    const board = await inspectStoredBoard(absolute);
    if (prefix !== 'Board' && basename(absolute) !== board.boardId)
      throw new Error('Backup board identifier mismatch');
    items.push({ absolute, prefix, board });
  }
  return items;
}

export async function offlineCapture<T>(
  source: BackupSource,
  operation: () => Promise<T>,
  defaultLocked = false,
) {
  const releases = defaultLocked ? [] : [await acquireLock(source.board)];
  try {
    for (const { absolute } of (await boardRoots(source.board)).slice(1))
      releases.push(await acquireLock(absolute));
    return await operation();
  } finally {
    await Promise.all(releases.reverse().map((release) => release()));
  }
}

export class BackupRepository {
  constructor(
    readonly root: string,
    private readonly policy: BackupSettings,
    private readonly disk: DiskOperations = diskOperations,
  ) {}

  private async locked<T>(operation: (root: string) => Promise<T>, create = false) {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    const root = await realpath(this.root);
    const release = await acquireLock(root);
    try {
      return await operation(root);
    } finally {
      await release();
    }
  }

  private async manifest(root: string, id: string) {
    const directory = await checkedDirectory(root, Id.parse(id));
    const path = await checkedFile(root, directory, manifestName);
    if ((await lstat(path)).size > maxManifestBytes)
      throw new Error('Backup manifest exceeds its limit');
    const manifest = Manifest.parse(JSON.parse(await readFile(path, 'utf8')));
    const size = totals(manifest.entries);
    if (manifest.id !== id || manifest.bytes !== size.bytes || manifest.files !== size.files)
      throw new Error('Backup manifest has invalid totals or identity');
    return { directory, manifest };
  }

  private async points(root: string) {
    const points: Manifest[] = [];
    const invalid: string[] = [];
    for (const id of (await readdir(root)).filter((name) => Id.safeParse(name).success)) {
      const result = await this.manifest(root, id).catch(() => undefined);
      if (result) points.push(result.manifest);
      else invalid.push(id);
    }
    points.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return { points, invalid };
  }

  async list() {
    return this.locked(async (root) =>
      (await this.points(root)).points.map((point) => Summary.parse(point)),
    ).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return [];
      throw error;
    });
  }

  async status(boardId?: string) {
    const root = await realpath(this.root).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    if (!root) return { points: 0, bytes: 0, latest: null, invalid: [], missing: [] };
    const { points, invalid } = await this.points(root);
    const selected = points.filter((point) => !boardId || point.boardId === boardId);
    const hashes = new Set<string>();
    let bytes = 0;
    for (const point of points) {
      const cost = storageCost(point, hashes);
      bytes += cost.bytes;
      for (const hash of cost.fresh.keys()) hashes.add(hash);
    }
    const pooled = new Map<string, BackupEntry>();
    for (const point of points) {
      if (point.schemaVersion !== 2) continue;
      for (const entry of fileEntries(point.entries)) pooled.set(entry.sha256, entry);
    }
    const missing = await new BackupObjects(root, this.disk).missing([...pooled.values()]);
    return {
      points: points.length,
      bytes,
      latest: selected[0] ? Summary.parse(selected[0]) : null,
      invalid,
      missing,
    };
  }

  async create(
    source: BackupSource,
    boardId: string,
    programVersion: string,
    reason: BackupReason,
    incremental = this.policy.incremental,
  ) {
    assertBackupLocation(this.root, source);
    return this.locked(async (root) => {
      assertBackupLocation(root, source);
      await this.cleanInterruptedCopies(root);
      const objects = new BackupObjects(root, this.disk);
      // A format-1 point remains available before upgrades, including for rollback procedures.
      const useObjects = reason !== 'upgrade' && incremental;
      if (useObjects) await objects.initialize();
      await this.collectObjects(root, objects);
      const inventory = await captureInventory(source);
      if (inventory.length > maxEntries) throw new Error('Recovery point contains too many paths');
      const bytes = inventory.reduce(
        (sum, entry) => (entry.info.isFile() ? sum + Number(entry.info.size) : sum),
        0,
      );
      if (!Number.isSafeInteger(bytes) || bytes > this.policy.maxBytes)
        throw new Error('Recovery point exceeds the configured backup size limit');
      const id = randomUUID();
      const staging = await mkdtemp(join(root, '.capture-'));
      try {
        const data = join(staging, 'data');
        if (!useObjects) await mkdir(data, { mode: 0o700 });
        const entries: BackupEntry[] = [];
        let writtenBytes = 0;
        let writtenFiles = 0;
        for (const entry of inventory) {
          if (entry.info.isDirectory()) {
            if (!useObjects) await createBackupDirectory(data, entry.path);
            entries.push({ kind: 'directory', path: entry.path });
          } else if (useObjects) {
            const { fingerprint, written } = await objects.capture(entry, staging);
            entries.push({ kind: 'file', path: entry.path, ...fingerprint });
            if (written) {
              writtenBytes += fingerprint.bytes;
              writtenFiles++;
            }
          } else {
            const result = await readBackupFile(entry, localBackupPath(data, entry.path));
            entries.push({ kind: 'file', path: entry.path, ...result });
          }
        }
        assertSameInventory(inventory, await captureInventory(source));
        const manifest = Manifest.parse({
          ...(useObjects
            ? { schemaVersion: 2, mode: 'incremental', writtenBytes, writtenFiles }
            : { schemaVersion: 1 }),
          id,
          boardId,
          programVersion,
          reason,
          createdAt: new Date().toISOString(),
          ...totals(entries),
          entries,
        });
        const text = JSON.stringify(manifest);
        if (Buffer.byteLength(text) > maxManifestBytes)
          throw new Error('Backup manifest exceeds its limit');
        await atomicWrite(join(staging, manifestName), text, this.disk);
        const index = recoveryIndex(entries, useObjects);
        if (useObjects) {
          await objects.verify(entries, boardId, undefined, index.addBoard);
          await this.disk.syncDirectory(await checkedDirectory(root, 'objects'));
        } else {
          for (const { prefix, board } of await this.checkEntries(staging, manifest))
            index.addBoard(prefix, board);
          for (const entry of [...entries].reverse()) {
            if (entry.kind === 'directory')
              await this.disk.syncDirectory(localBackupPath(data, entry.path));
          }
          await this.disk.syncDirectory(data);
        }
        await atomicWrite(join(staging, 'RECOVERY.txt'), index.text(), this.disk);
        await this.disk.rename(staging, join(root, id));
        await this.disk.syncDirectory(root);
        await this.prune(root, manifest);
        await this.collectObjects(root, objects);
        return Summary.parse(manifest);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    }, true);
  }

  private async cleanInterruptedCopies(root: string) {
    for (const name of await readdir(root)) {
      if (!/^\.capture-[a-z0-9]{6}$/i.test(name) && !/^\.retired-[0-9a-f-]{36}$/.test(name))
        continue;
      const path = join(root, name);
      const info = await lstat(path);
      if (info.isDirectory() && !info.isSymbolicLink() && relationship(path, await realpath(path)))
        await rm(path, { recursive: true, force: true });
    }
  }

  private async prune(root: string, current: Manifest) {
    let kept = 1;
    const initial = storageCost(current, new Set());
    const hashes = new Set(initial.fresh.keys());
    let bytes = initial.bytes;
    for (const point of (await this.points(root)).points) {
      if (point.id === current.id) continue;
      const cost = storageCost(point, hashes);
      if (kept < this.policy.keep && bytes + cost.bytes <= this.policy.maxBytes) {
        kept++;
        bytes += cost.bytes;
        for (const hash of cost.fresh.keys()) hashes.add(hash);
        continue;
      }
      const original = await checkedDirectory(root, point.id);
      const retired = join(root, `.retired-${randomUUID()}`);
      await this.disk.rename(original, retired);
      await rm(retired, { recursive: true, force: true });
    }
    await this.disk.syncDirectory(root);
  }

  private async collectObjects(root: string, objects: BackupObjects) {
    const { points, invalid } = await this.points(root);
    if (invalid.length) return; // An unreadable point may still reference otherwise unused objects.
    const retained = new Set(
      points.flatMap((point) =>
        point.schemaVersion === 2 ? fileEntries(point.entries).map(({ sha256 }) => sha256) : [],
      ),
    );
    await objects.discardUnused(retained);
  }

  private async checkEntries(directory: string, manifest: Manifest, destination?: string) {
    const data = await checkedDirectory(directory, 'data');
    const inventory = await storedInventory(data);
    const records = new Map(manifest.entries.map((entry) => [entry.path, entry]));
    if (records.size !== inventory.length || records.size !== manifest.entries.length)
      throw new Error('Backup inventory does not match the manifest');
    for (const entry of inventory) {
      const planned = records.get(entry.path);
      if (planned?.kind === 'directory' && entry.info.isDirectory()) {
        if (destination) await createBackupDirectory(destination, entry.path);
      } else if (planned?.kind === 'file' && entry.info.isFile()) {
        const actual = await readBackupFile(
          entry,
          destination && localBackupPath(destination, entry.path),
        );
        if (actual.bytes !== planned.bytes || actual.sha256 !== planned.sha256)
          throw new Error(`Backup checksum mismatch: ${entry.path}`);
      } else throw new Error('Backup inventory does not match the manifest');
    }
    const boards = await checkedBoards(destination ?? data);
    if (boards[0]?.board.boardId !== manifest.boardId)
      throw new Error('Backup board identifier mismatch');
    return boards;
  }

  verify(id: string) {
    return this.locked(async (root) => {
      const { directory, manifest } = await this.manifest(root, id);
      if (manifest.schemaVersion === 2)
        await new BackupObjects(root, this.disk).verify(manifest.entries, manifest.boardId);
      else await this.checkEntries(directory, manifest);
      return { id, bytes: manifest.bytes, files: manifest.files };
    });
  }

  restore(id: string, destination: string, active?: BackupSource) {
    return this.locked(async (root) => {
      const parent = await realpath(dirname(resolve(destination)));
      const name = basename(resolve(destination));
      const target = join(parent, name);
      const protectedRoots = [root, active?.board, active?.inbox].filter(
        (path) => path !== undefined,
      );
      if (
        !safeBackupPart(name) ||
        protectedRoots.some((path) => relationship(path, target) || relationship(target, path))
      )
        throw new Error(
          'Choose a new restore location outside the active data and backup repository',
        );
      const present = await lstat(target).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      if (present) throw new Error('Restore destination already exists');
      const { directory, manifest } = await this.manifest(root, id);
      const staging = await mkdtemp(join(parent, '.atlasdesk-restore-'));
      try {
        if (manifest.schemaVersion === 2)
          await new BackupObjects(root, this.disk).verify(
            manifest.entries,
            manifest.boardId,
            staging,
          );
        const boards =
          manifest.schemaVersion === 2
            ? await checkedBoards(staging)
            : await this.checkEntries(directory, manifest, staging);
        await this.rebindManagedStamps(boards, manifest.entries);
        for (const entry of [...manifest.entries].reverse()) {
          if (entry.kind === 'directory')
            await this.disk.syncDirectory(localBackupPath(staging, entry.path));
        }
        await this.disk.syncDirectory(staging);
        await mkdir(target, { mode: 0o700 });
        const data = join(target, 'AtlasDesk-Data');
        try {
          await this.disk.rename(staging, data);
        } catch (error) {
          await rmdir(target).catch(() => undefined);
          throw error;
        }
        await this.disk.syncDirectory(target);
        await this.disk.syncDirectory(parent);
        return { id, data, files: manifest.files, bytes: manifest.bytes };
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    });
  }

  private async rebindManagedStamps(
    boards: Awaited<ReturnType<typeof checkedBoards>>,
    entries: BackupEntry[],
  ) {
    const files = new Map(
      entries.flatMap((entry) => (entry.kind === 'file' ? [[entry.path, entry.stamp]] : [])),
    );
    for (const { absolute, prefix, board } of boards) {
      await recoverManagedOperations(absolute, board);
      const history = await OperationHistory.open(absolute, board, this.disk);
      const recovery = new BoardRecovery(absolute, this.disk);
      await recovery.settle(board, history);
      await recovery.rebindCopiedFiles((name) => files.get(`${prefix}/recovery/${name}`));
      const nodes = await Promise.all(
        board.nodes.map(async (node) => {
          if (
            !isManagedFile(node) ||
            files.get(`${prefix}/files/${node.id}/${node.name}`) !== node.managed.stamp
          )
            return node;
          const path = await managedFilePath(absolute, node.id, node.name);
          return { ...node, managed: { stamp: (await fileStamp(path)).stamp } };
        }),
      );
      if (nodes.some((node, index) => node !== board.nodes[index])) {
        await history.stage(board);
        await atomicWrite(
          join(absolute, 'board.json'),
          JSON.stringify({ ...board, nodes }, null, 2) + '\n',
          this.disk,
        );
      }
    }
  }
}
