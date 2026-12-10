import { randomUUID } from 'node:crypto';
import { createWriteStream, type BigIntStats } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, rmdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  FileName,
  Id,
  isManagedFile,
  type BoardState,
  type ManagedFileNode,
} from '@atlasdesk/shared';
import { z } from 'zod';
import { atomicWrite, type DiskOperations } from './atomic-write.js';
import { safeFileName } from './export-file.js';
import {
  checkedDirectory,
  checkedFile,
  checkedFileInfo,
  checkedFilePath,
  hasCode,
} from './paths.js';

const Operation = z
  .strictObject({
    before: FileName,
    after: FileName.nullable(),
    replaceWithContentId: Id.optional(),
  })
  .refine(({ after, replaceWithContentId }) => !replaceWithContentId || after === null);
export type ManagedOperation = z.infer<typeof Operation>;
export class ManagedDestinationExistsError extends Error {}

async function subdirectory(parent: string, name: string, create: boolean) {
  if (create)
    await mkdir(join(parent, name), { mode: 0o700 }).catch((error: unknown) => {
      if (!hasCode(error, 'EEXIST')) throw error;
    });
  return checkedDirectory(parent, name);
}

export function isSafeManagedName(name: string) {
  return (
    FileName.safeParse(name).success && safeFileName(name) === name && name !== '.' && name !== '..'
  );
}

export async function managedFilePath(root: string, id: string, name: string, create = false) {
  if (!Id.safeParse(id).success || !isSafeManagedName(name))
    throw new Error('Invalid managed filename');
  const directory = await subdirectory(await subdirectory(root, 'files', create), id, create);
  const path = join(directory, name);
  return checkedFilePath(root, path, create);
}

function stamp(info: BigIntStats) {
  return { size: Number(info.size), stamp: `${info.size}:${info.mtimeNs}` };
}

export async function fileStamp(path: string) {
  return stamp(await stat(path, { bigint: true }));
}

export async function managedFileInspector(root: string) {
  const files = await checkedDirectory(root, 'files').catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
  return async (node: ManagedFileNode) => {
    if (!Id.safeParse(node.id).success || !isSafeManagedName(node.name))
      throw new Error('Invalid managed filename');
    if (!files) return;
    try {
      const directory = await checkedDirectory(files, node.id);
      return stamp(await checkedFileInfo(root, join(directory, node.name)));
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) throw error;
    }
  };
}

export async function stageManagedFile(root: string, source: Readable, disk: DiskOperations) {
  const directory = await subdirectory(root, 'incoming', true);
  const path = join(directory, `${randomUUID()}.tmp`);
  try {
    await pipeline(source, createWriteStream(path, { flags: 'wx', mode: 0o600 }));
    const handle = await open(path, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await disk.syncDirectory(directory);
    return path;
  } catch (error) {
    await unlink(path).catch(() => undefined);
    throw error;
  }
}

export async function startManagedOperation(
  root: string,
  node: ManagedFileNode,
  operation: ManagedOperation,
  disk: DiskOperations,
) {
  const directory = await subdirectory(root, 'file-operations', true);
  const journal = await checkedFile(root, directory, `${node.id}.json`, true);
  const parked = await checkedFile(root, directory, `${node.id}.tmp`, true);
  const from = await managedFilePath(root, node.id, operation.before);
  const to = operation.after ? await managedFilePath(root, node.id, operation.after, true) : parked;
  // File names can differ by case on Windows. Never overwrite another file.
  const exists = await stat(to).then(
    () => true,
    (error: unknown) => {
      if (hasCode(error, 'ENOENT')) return false;
      throw error;
    },
  );
  if (exists && (process.platform !== 'win32' || from.toLowerCase() !== to.toLowerCase()))
    throw new ManagedDestinationExistsError('Managed destination already exists');
  await atomicWrite(journal, JSON.stringify(operation), disk);
  try {
    await disk.rename(from, to);
  } catch (error) {
    await unlink(journal);
    throw error;
  }
  if (operation.replaceWithContentId) {
    try {
      await disk.syncDirectory(directory);
    } catch (error) {
      await disk.rename(to, from);
      await unlink(journal);
      throw error;
    }
  }
  return {
    async finish(committed: boolean) {
      if (!committed) await disk.rename(to, from);
      else if (!operation.after) {
        await unlink(parked);
        await rmdir(join(root, 'files', node.id)).catch(() => undefined);
      }
      await unlink(journal);
    },
  };
}

export async function recoverManagedOperations(root: string, board: BoardState) {
  const directory = await subdirectory(root, 'file-operations', false).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!directory) return;
  for (const entry of await readdir(directory)) {
    if (!entry.endsWith('.json')) continue;
    const id = Id.parse(entry.slice(0, -5));
    const journal = await checkedFile(root, directory, entry);
    const { before, after, replaceWithContentId } = Operation.parse(
      JSON.parse(await readFile(journal, 'utf8')),
    );
    const live = board.nodes.find((node) => node.id === id);
    const from = await managedFilePath(root, id, before, true);
    const to = after
      ? await managedFilePath(root, id, after, true)
      : await checkedFile(root, directory, `${id}.tmp`, true);
    const exists = await stat(to).then(
      () => true,
      (error: unknown) => {
        if (hasCode(error, 'ENOENT')) return false;
        throw error;
      },
    );
    const replaced = live?.kind === 'markdown' && live.contentId === replaceWithContentId;
    if (exists && replaced) await unlink(to);
    else if (exists && live && isManagedFile(live) && live.name === before) await rename(to, from);
    else if (exists && !live && !after) await unlink(to);
    await unlink(journal);
  }
}

export async function discardManagedFile(root: string, id: string, name: string) {
  const path = await managedFilePath(root, id, name);
  await unlink(path);
  await rmdir(join(root, 'files', id)).catch(() => undefined);
}
