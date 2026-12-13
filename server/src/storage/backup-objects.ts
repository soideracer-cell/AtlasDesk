import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Id, type BoardState } from '@atlasdesk/shared';
import { writeImmutableFile, type DiskOperations } from './atomic-write.js';
import {
  backupFileInfo,
  createBackupDirectory,
  localBackupPath,
  readBackupFile,
  type BackupEntry,
  type SourceEntry,
} from './backup-files.js';
import { readBoardManifest, nodeReferences } from './board-manifest.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const objectsFolder = 'objects';
const objectName = /^[a-f0-9]{64}\.bin$/;
const mark = 'atlasdesk-backup-objects-1\n';
type FileEntry = Extract<BackupEntry, { kind: 'file' }>;

function parentsFirst(entries: readonly BackupEntry[]) {
  const ordered = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  const names = new Set<string>();
  const directories = new Set<string>();
  for (const entry of ordered) {
    const path = entry.path.toLowerCase();
    const slash = entry.path.lastIndexOf('/');
    const kind = entry.path === 'Board' || entry.path === 'Inbox' ? 'directory' : 'file';
    if (
      names.has(path) ||
      (slash >= 0 && !directories.has(entry.path.slice(0, slash))) ||
      (slash === -1 && entry.kind !== kind)
    )
      throw new Error('Backup contains conflicting paths or missing directories');
    names.add(path);
    if (entry.kind === 'directory') directories.add(entry.path);
  }
  if (!directories.has('Board')) throw new Error('Missing Board folder in recovery point');
  return ordered;
}

export class BackupObjects {
  constructor(
    private readonly root: string,
    private readonly disk: DiskOperations,
  ) {}

  private async directory() {
    const directory = await checkedDirectory(this.root, objectsFolder);
    const marker = await checkedFile(this.root, directory, 'format.txt');
    if (
      (await lstat(marker)).size !== Buffer.byteLength(mark) ||
      (await readFile(marker, 'utf8')) !== mark
    )
      throw new Error('Unsupported backup object directory');
    return directory;
  }

  async initialize() {
    await mkdir(join(this.root, objectsFolder), { mode: 0o700 }).then(
      () => this.disk.syncDirectory(this.root),
      (error: unknown) => {
        if (!hasCode(error, 'EEXIST')) throw error;
      },
    );
    const directory = await checkedDirectory(this.root, objectsFolder);
    if (!(await readdir(directory)).length)
      await writeImmutableFile(join(directory, 'format.txt'), mark, this.disk);
    return this.directory();
  }

  async capture(source: SourceEntry, staging: string) {
    const fingerprint = await readBackupFile(source);
    const directory = await this.directory();
    const object = await checkedFile(this.root, directory, `${fingerprint.sha256}.bin`).catch(
      (error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      },
    );
    if (object) return { fingerprint, written: false };
    const temp = join(staging, `${fingerprint.sha256}.tmp`);
    const copied = await readBackupFile(source, temp);
    if (copied.sha256 !== fingerprint.sha256) throw new Error('Source changed during backup');
    await this.disk.rename(temp, join(directory, `${fingerprint.sha256}.bin`));
    return { fingerprint, written: true };
  }

  async verify(
    entries: readonly BackupEntry[],
    boardId: string,
    destination?: string,
    onBoard?: (prefix: string, board: BoardState) => void,
  ) {
    const ordered = parentsFirst(entries);
    const directory = await this.directory();
    const versions = new Map<string, { absolute: string; bytes: number }>();
    const byPath = new Map(ordered.map((entry) => [entry.path, entry]));

    for (const entry of ordered) {
      if (entry.kind === 'directory') {
        if (destination) await createBackupDirectory(destination, entry.path);
        continue;
      }
      const known = versions.get(entry.sha256);
      if (!destination && known) {
        if (known.bytes !== entry.bytes) throw new Error(`Backup checksum mismatch: ${entry.path}`);
        continue;
      }
      const object = await checkedFile(this.root, directory, `${entry.sha256}.bin`);
      const info = await backupFileInfo(object, entry.path);
      const actual = await readBackupFile(
        info,
        destination && localBackupPath(destination, entry.path),
      );
      if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256)
        throw new Error(`Backup checksum mismatch: ${entry.path}`);
      versions.set(entry.sha256, { absolute: object, bytes: actual.bytes });
    }

    const boards = ['Board'];
    for (const entry of ordered) {
      if (entry.kind !== 'directory' || !/^Board\/boards\/[^/]+$/.test(entry.path)) continue;
      Id.parse(entry.path.split('/').at(-1));
      boards.push(entry.path);
    }
    for (const prefix of boards) {
      const manifest = byPath.get(`${prefix}/board.json`);
      if (manifest?.kind !== 'file' || byPath.get(`${prefix}/assets`)?.kind !== 'directory')
        throw new Error('Backup is missing a board manifest or assets folder');
      const board = await readBoardManifest(versions.get(manifest.sha256)!.absolute);
      if (board.boardId !== (prefix === 'Board' ? boardId : prefix.split('/').at(-1)))
        throw new Error('Backup board identifier mismatch');
      onBoard?.(prefix, board);
      for (const { paths, optional } of board.nodes.flatMap(nodeReferences)) {
        if (!optional && !paths.some((path) => byPath.get(`${prefix}/${path}`)?.kind === 'file'))
          throw new Error(`Backup is missing a board reference: ${prefix}/${paths[0]}`);
      }
    }
  }

  async discardUnused(retained: Set<string>) {
    const directory = await this.directory().catch(() => undefined);
    if (!directory) return;
    for (const name of await readdir(directory)) {
      if (!objectName.test(name) || retained.has(name.slice(0, -4))) continue;
      const path = await checkedFile(this.root, directory, name).catch(() => undefined);
      if (path) await unlink(path);
    }
    await this.disk.syncDirectory(directory);
  }

  async missing(entries: readonly BackupEntry[]) {
    const expected = new Map(
      fileEntries(entries).map(({ sha256, bytes }) => [`${sha256}.bin`, bytes]),
    );
    const directory = await this.directory().catch(() => undefined);
    const problems: string[] = [];
    for (const [name, bytes] of expected) {
      const available =
        directory &&
        (await checkedFile(this.root, directory, name)
          .then(async (path) => (await lstat(path)).size === bytes)
          .catch(() => false));
      if (!available) problems.push(`${objectsFolder}/${name}`);
    }
    return problems;
  }
}

export function fileEntries(entries: readonly BackupEntry[]): FileEntry[] {
  return entries.filter((entry): entry is FileEntry => entry.kind === 'file');
}
