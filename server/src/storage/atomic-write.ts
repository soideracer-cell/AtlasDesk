import { randomUUID } from 'node:crypto';
import { link, open, rename, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hasCode } from './paths.js';

async function syncDirectory(directory: string) {
  // Node cannot open a Windows directory for fsync through its filesystem API.
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r');
  try {
    await handle.sync().catch((error: unknown) => {
      if (!hasCode(error, 'EINVAL', 'ENOTSUP', 'EOPNOTSUPP')) throw error;
    });
  } finally {
    await handle.close();
  }
}

export interface DiskOperations {
  link: (source: string, target: string) => Promise<void>;
  rename: (source: string, target: string) => Promise<void>;
  syncDirectory: (directory: string) => Promise<void>;
}

export const diskOperations: DiskOperations = { link, rename, syncDirectory };

export class ReplacedFileSyncError extends Error {}

async function replace(temp: string, target: string, move: DiskOperations['rename']) {
  const retryDelays = [30, 70];
  for (const wait of retryDelays) {
    try {
      await move(temp, target);
      return;
    } catch (error) {
      if (process.platform !== 'win32' || !hasCode(error, 'EPERM', 'EACCES', 'EBUSY')) throw error;
      await delay(wait);
    }
  }
  await move(temp, target);
}

export async function atomicWrite(
  target: string,
  data: string | Uint8Array,
  operations: DiskOperations,
) {
  const directory = dirname(target);
  const temp = join(directory, `.atlasdesk-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  try {
    await writeAndFlush(handle, data);
    await replace(temp, target, operations.rename);
    try {
      await operations.syncDirectory(directory);
    } catch (error) {
      throw new ReplacedFileSyncError('File was replaced but its directory could not be synced', {
        cause: error,
      });
    }
  } finally {
    // A failed cleanup can leave an unreferenced temporary file. The target is never removed.
    await unlink(temp).catch(() => undefined);
  }
}

export async function writeImmutableFile(
  target: string,
  data: string | Uint8Array,
  operations: DiskOperations,
) {
  // The board only publishes a reference after this exclusive file is fully flushed.
  await writeAndFlush(await open(target, 'wx', 0o600), data);
  await operations.syncDirectory(dirname(target));
}

async function writeAndFlush(handle: FileHandle, data: string | Uint8Array) {
  try {
    await handle.writeFile(data, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}
