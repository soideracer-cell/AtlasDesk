import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rmdir,
  unlink,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AttachmentDigest, ExternalEditSession, Id, MAX_ATTACHMENT_BYTES } from '@atlasdesk/shared';
import { type DiskOperations, writeImmutableFile } from './atomic-write.js';
import { safeFileName } from './export-file.js';
import { checkedDirectory, checkedFile, checkedFilePath, hasCode } from './paths.js';

const workFolder = 'working-copies';
const sessionFileName = 'session.json';
const sessionSchema = ExternalEditSession.omit({ path: true, applied: true }).extend({
  boardId: Id,
  baseAssetId: Id,
  baseDigest: AttachmentDigest,
});
type SessionRecord = ReturnType<typeof sessionSchema.parse> & { path: string };
type CopyMode =
  { mode: 'read' } | { mode: 'edit'; boardId: string; nodeId: string; baseAssetId: string };

export function attachmentDigest(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function writeExternalCopy(
  root: string,
  filename: string,
  bytes: Buffer,
  options: CopyMode,
  disk: DiskOperations,
) {
  const editing = options.mode === 'edit';
  const folder = editing ? workFolder : 'read-only-copies';
  await mkdir(join(root, folder), { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, 'EEXIST')) throw error;
  });
  const directory = await checkedDirectory(root, folder);
  const sessionId = editing ? randomUUID() : undefined;
  const copy = sessionId
    ? join(directory, `edit-${sessionId}`)
    : await mkdtemp(join(directory, 'copy-'));
  if (sessionId) await mkdir(copy, { mode: 0o700 });
  const path = join(copy, safeFileName(filename));
  const metadata = join(copy, sessionFileName);
  try {
    // Save operations in other applications can replace this copy without touching the asset.
    await writeImmutableFile(path, bytes, disk);
    if (options.mode === 'edit') {
      const session = sessionSchema.parse({
        id: sessionId,
        boardId: options.boardId,
        nodeId: options.nodeId,
        name: filename,
        baseAssetId: options.baseAssetId,
        baseDigest: attachmentDigest(bytes),
        createdAt: new Date().toISOString(),
      });
      await writeImmutableFile(metadata, JSON.stringify(session), disk);
    } else await chmod(path, 0o400);
    return { path, ...(sessionId && { sessionId }) };
  } catch (error) {
    if (sessionId) await unlink(metadata).catch(() => undefined);
    await unlink(path).catch(() => undefined);
    await rmdir(copy).catch(() => undefined);
    throw error;
  }
}

export async function readExternalSession(
  root: string,
  boardId: string,
  id: string,
): Promise<SessionRecord> {
  const work = await checkedDirectory(root, workFolder);
  const directory = await checkedDirectory(work, `edit-${id}`);
  const metadata = await checkedFile(directory, directory, sessionFileName);
  if ((await lstat(metadata)).size > 4096) throw new Error('Invalid edit session size');
  const session = sessionSchema.parse(JSON.parse(await readFile(metadata, 'utf8')));
  if (session.boardId !== boardId || session.id !== id) throw new Error('Mismatched edit session');
  return { ...session, path: join(directory, safeFileName(session.name)) };
}

export async function listExternalSessions(root: string, boardId: string) {
  const directory = await checkedDirectory(root, workFolder).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  const entries = directory ? await readdir(directory, { withFileTypes: true }) : [];
  const records: SessionRecord[] = [];
  for (const entry of entries) {
    const id = entry.name.startsWith('edit-') ? entry.name.slice(5) : '';
    if (!entry.isDirectory() || !Id.safeParse(id).success) continue;
    const record = await readExternalSession(root, boardId, id).catch(() => undefined);
    if (record) records.push(record);
  }
  return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

async function hasEditorLock(path: string) {
  const name = basename(path);
  // LibreOffice markers and both forms of Office owner filenames are sibling files.
  for (const lock of new Set([`.~lock.${name}#`, `~$${name}`, `~$${name.slice(2)}`])) {
    if (lock === name) continue;
    const present = await lstat(join(dirname(path), lock)).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
      return undefined;
    });
    if (present) return true;
  }
  return false;
}

export async function readStableExternalCopy(
  path: string,
): Promise<
  | { outcome: 'read'; bytes: Buffer; digest: string }
  | { outcome: 'busy' | 'unavailable' | 'too-large' }
> {
  try {
    if (await hasEditorLock(path)) return { outcome: 'busy' };
    await checkedFilePath(dirname(path), path);
    const initial = await lstat(path, { bigint: true });
    if (initial.size > MAX_ATTACHMENT_BYTES) return { outcome: 'too-large' };
    const signature = (info: typeof initial) =>
      [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
    const expected = signature(initial);
    // External editors may replace the pathname or write the file in place.
    await delay(250);
    await checkedFilePath(dirname(path), path);
    const handle = await open(path, 'r');
    try {
      if (signature(await handle.stat({ bigint: true })) !== expected) return { outcome: 'busy' };
      const bytes = Buffer.alloc(Number(initial.size));
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return { outcome: 'busy' };
        offset += bytesRead;
      }
      const final = await lstat(path, { bigint: true });
      if (
        final.isSymbolicLink() ||
        final.nlink !== 1n ||
        signature(final) !== expected ||
        signature(await handle.stat({ bigint: true })) !== expected ||
        (await hasEditorLock(path))
      )
        return { outcome: 'busy' };
      return { outcome: 'read', bytes, digest: attachmentDigest(bytes) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return {
      outcome: hasCode(error, 'EBUSY', 'EPERM', 'EACCES', 'ETXTBSY') ? 'busy' : 'unavailable',
    };
  }
}
