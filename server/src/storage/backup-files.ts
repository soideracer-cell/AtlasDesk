import { createHash } from 'node:crypto';
import { constants, createWriteStream, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Id } from '@atlasdesk/shared';
import { z } from 'zod';
import { hasCode } from './paths.js';

export interface BackupSource {
  board: string;
  inbox?: string;
  settings: string;
}

const boardFiles = new Set([
  'board.json',
  'board.json.bak',
  'board-before-managed-notes.json',
  'title.json',
  'operation-history.json',
  'agent-legacy.json',
]);
const boardFolders = new Set([
  'page-copies',
  'assets',
  'files',
  'notes',
  'legacy-notes',
  'recovery',
  'boards',
  'copy-operations',
  'transfer-undo',
  'file-operations',
  'exports',
  'read-only-copies',
  'working-copies',
]);
export const BACKUP_SETTINGS = 'backup-settings.json';
const settingsFiles = ['external-tools.json', BACKUP_SETTINGS];
const runtimeFile =
  /^(?:\.atlasdesk(?:\.lock|-(?:recovered|unlock)-[a-f0-9-]+)|\.atlasdesk-[a-f0-9-]{36}\.tmp)$/;
const unsafeName =
  // eslint-disable-next-line no-control-regex -- Backups use portable, literal names.
  /[\\/:*?"<>|\u0000-\u001f]|[ .]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function safeBackupPart(part: string) {
  return part.length > 0 && part.length <= 255 && !unsafeName.test(part);
}

export const BackupPath = z
  .string()
  .max(32_768)
  .refine((path) => {
    const parts = path.split('/');
    return (
      parts.every(safeBackupPart) &&
      (parts[0] === 'Board' ||
        parts[0] === 'Inbox' ||
        (parts.length === 1 && settingsFiles.includes(path)))
    );
  }, 'Unsafe backup path');

const Bytes = z.int().nonnegative();
export const BackupEntry = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('directory'), path: BackupPath }),
  z.strictObject({
    kind: z.literal('file'),
    path: BackupPath,
    bytes: Bytes,
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    stamp: z.string().regex(/^\d+:-?\d+$/),
  }),
]);
export type BackupEntry = z.infer<typeof BackupEntry>;

export type SourceEntry = { path: string; absolute: string; info: BigIntStats };
type ScanProblem = (path: string) => void;

function signature(info: BigIntStats) {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
}

function physicalMatch(absolute: string, physical: string) {
  return relative(absolute, physical) === '';
}

async function inspect(path: string) {
  const info = await lstat(path, { bigint: true });
  if (
    info.isSymbolicLink() ||
    !(info.isDirectory() || (info.isFile() && info.nlink === 1n)) ||
    !physicalMatch(path, await realpath(path))
  )
    throw new Error('Unsafe file or directory in backup data');
  return info;
}

export async function backupFileInfo(absolute: string, path: string): Promise<SourceEntry> {
  const info = await inspect(absolute);
  if (!info.isFile()) throw new Error('Backup object must be a regular file');
  return { absolute, path, info };
}

async function inventory(
  paths: { absolute: string; path: string }[],
  boardOnly: boolean,
  problem?: ScanProblem,
) {
  const entries: SourceEntry[] = [];
  const folded = new Set<string>();
  async function visit(absolute: string, path: string) {
    const info = await inspect(absolute);
    BackupPath.parse(path);
    const key = path.toLowerCase();
    if (folded.has(key)) throw new Error('Case-conflicting paths in backup data');
    folded.add(key);
    entries.push({ path, absolute, info });
    if (!info.isDirectory()) return;
    const board = boardOnly && /^Board(?:\/boards\/[a-z0-9-]+)?$/.test(path);
    for (const name of (await readdir(absolute)).sort()) {
      if (boardOnly && runtimeFile.test(name)) continue;
      if (board && !boardFiles.has(name) && !boardFolders.has(name)) continue;
      if (boardOnly && path === 'Board/boards' && !Id.safeParse(name).success) continue;
      await visitSafely(join(absolute, name), `${path}/${name}`);
    }
  }
  for (const { absolute, path } of paths) await visitSafely(absolute, path);
  return entries;

  async function visitSafely(absolute: string, path: string) {
    try {
      await visit(absolute, path);
    } catch (error) {
      if (!problem) throw error;
      problem(path);
    }
  }
}

export async function captureInventory(source: BackupSource, problem?: ScanProblem) {
  const paths = [{ absolute: source.board, path: 'Board' }];
  if (source.inbox) paths.push({ absolute: source.inbox, path: 'Inbox' });
  for (const path of settingsFiles) {
    const absolute = join(source.settings, path);
    if (
      await lstat(absolute).catch((error: unknown) => {
        if (hasCode(error, 'ENOENT')) return;
        if (!problem) throw error;
        problem(path);
      })
    )
      paths.push({ absolute, path });
  }
  return inventory(paths, true, problem);
}

export async function storedInventory(root: string) {
  return inventory(
    (await readdir(root)).sort().map((path) => ({ absolute: join(root, path), path })),
    false,
  );
}

export function assertSameInventory(first: SourceEntry[], second: SourceEntry[]) {
  if (
    first.length !== second.length ||
    first.some(({ path, info }, i) => {
      const next = second[i];
      // File identities capture external writes; directories can contain excluded runtime files.
      return next?.path !== path || (info.isFile() && signature(next.info) !== signature(info));
    })
  )
    throw new Error('Source changed during backup; retry when editing or importing has finished');
}

export function localBackupPath(root: string, path: string) {
  return join(root, ...BackupPath.parse(path).split('/'));
}

export async function readBackupFile(entry: SourceEntry, destination?: string) {
  const flags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW;
  const handle = await open(entry.absolute, flags);
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    const identity = signature(entry.info);
    if (
      signature(await handle.stat({ bigint: true })) !== identity ||
      signature(await inspect(entry.absolute)) !== identity
    )
      throw new Error('File changed before copying');
    const stream = handle.createReadStream({ autoClose: false });
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      hash.update(chunk);
    };
    if (destination) {
      await pipeline(
        stream,
        new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            collect(chunk);
            callback(null, chunk);
          },
        }),
        createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
      );
      const target = await open(destination, 'r+');
      try {
        await target.sync();
      } finally {
        await target.close();
      }
    } else {
      for await (const chunk of stream as AsyncIterable<Buffer>) collect(chunk);
    }
    if (bytes !== Number(entry.info.size) || signature(await inspect(entry.absolute)) !== identity)
      throw new Error('File changed while copying');
    return { bytes, sha256: hash.digest('hex'), stamp: `${entry.info.size}:${entry.info.mtimeNs}` };
  } finally {
    await handle.close();
  }
}

export async function createBackupDirectory(root: string, path: string) {
  const destination = localBackupPath(root, path);
  await mkdir(destination, { mode: 0o700 });
  if (!physicalMatch(destination, await realpath(destination)))
    throw new Error('Unsafe backup destination');
  return destination;
}

export function relationship(parent: string, child: string) {
  const tail = relative(parent, child);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}
