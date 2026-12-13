import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import {
  FileName,
  Id,
  isManagedFile,
  MAX_MARKDOWN_BYTES,
  type MarkdownNode,
  type BoardState,
  type ManagedFileNode,
} from '@atlasdesk/shared';
import { z } from 'zod';
import {
  atomicWrite,
  diskOperations,
  ReplacedFileSyncError,
  writeImmutableFile,
  type DiskOperations,
} from './atomic-write.js';
import { safeFileName } from './export-file.js';
import {
  checkedDirectory,
  checkedFile,
  checkedFileInfo,
  checkedFilePath,
  hasCode,
} from './paths.js';

const MarkdownBytes = z.strictObject({
  stamp: z.string(),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});
const MarkdownReplacement = z.strictObject({
  original: MarkdownBytes,
  next: MarkdownBytes.extend({ identity: z.string() }),
});
type MarkdownReplacement = z.infer<typeof MarkdownReplacement>;

const Operation = z
  .strictObject({
    before: FileName,
    after: FileName.nullable(),
    replaceWithContentId: Id.optional(),
    markdown: MarkdownReplacement.optional(),
  })
  .refine(
    ({ after, replaceWithContentId, markdown }) =>
      (!replaceWithContentId || after === null) && (!markdown || !!replaceWithContentId),
  );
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

export async function readMarkdownBytes(path: string) {
  const handle = await open(path, 'r');
  try {
    if ((await handle.stat()).size > MAX_MARKDOWN_BYTES)
      throw new RangeError('Markdown exceeds the file size limit');
    const bytes = await handle.readFile();
    if (bytes.length > MAX_MARKDOWN_BYTES)
      throw new RangeError('Markdown exceeds the file size limit');
    return bytes;
  } finally {
    await handle.close();
  }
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
  operation: Pick<ManagedOperation, 'before' | 'after'>,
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

export class ManagedMarkdownConflictError extends Error {}

async function fileInfo(path: string) {
  return lstat(path, { bigint: true }).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
}

function identity(info: BigIntStats) {
  return info.dev + ':' + info.ino;
}

function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function matchesMarkdown(
  path: string,
  expected: z.infer<typeof MarkdownBytes> & { identity?: string },
) {
  const before = await fileInfo(path);
  if (
    !before?.isFile() ||
    stamp(before).stamp !== expected.stamp ||
    (expected.identity !== undefined && identity(before) !== expected.identity)
  )
    return false;
  const bytes = await readMarkdownBytes(path).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT') && !(error instanceof RangeError)) throw error;
  });
  const after = await fileInfo(path);
  return (
    !!bytes &&
    !!after &&
    identity(before) === identity(after) &&
    stamp(after).stamp === expected.stamp &&
    digest(bytes) === expected.digest
  );
}

async function unlinkIfPresent(path: string) {
  await unlink(path).catch((error: unknown) => {
    if (!hasCode(error, 'ENOENT')) throw error;
  });
}

async function linkIfAbsent(from: string, to: string, disk: DiskOperations) {
  try {
    await disk.link(from, to);
    return true;
  } catch (error) {
    if (hasCode(error, 'EEXIST')) return false;
    throw error;
  }
}

async function retainMarkdown(
  source: string,
  live: string,
  directory: string,
  id: string,
  disk: DiskOperations,
) {
  // Linking into an absent destination is atomic and cannot replace an editor's file.
  const existing = await fileInfo(source);
  if (!existing) return;
  if (!existing.isFile()) throw new Error('Unsafe Markdown transaction file');
  const installed = await linkIfAbsent(source, live, disk);
  const current = installed ? undefined : await fileInfo(live);
  if (installed || (current && identity(current) === identity(existing))) {
    await disk.syncDirectory(dirname(live));
    await unlink(source);
  } else {
    // Both bodies exist. Leave the editor's live name alone and retain the other
    // exact bytes under a unique name in the private transaction directory.
    await disk.rename(source, join(directory, id + '-' + randomUUID() + '.conflict.md'));
  }
  await disk.syncDirectory(directory);
}

async function releaseStaged(
  staged: string,
  live: string,
  directory: string,
  id: string,
  data: MarkdownReplacement,
  disk: DiskOperations,
) {
  // A process can die between link() and unlink(); drop the private alias first.
  const alias = await fileInfo(staged);
  if (alias) {
    const liveInfo = await fileInfo(live);
    if (
      (liveInfo && identity(liveInfo) === identity(alias)) ||
      (await matchesMarkdown(staged, data.next))
    )
      await unlink(staged);
    else await retainMarkdown(staged, live, directory, id, disk);
  }
}

function markdownPaths(directory: string, id: string, contentId: string, live: string) {
  return {
    directory,
    id,
    live,
    journal: join(directory, id + '.json'),
    parked: join(directory, id + '.tmp'),
    staged: join(directory, contentId + '.next.tmp'),
    capture: join(directory, contentId + '.rollback.tmp'),
    probe: join(dirname(live), '.atlasdesk-' + contentId + '.tmp'),
  };
}

async function finishMarkdown(
  paths: ReturnType<typeof markdownPaths>,
  data: MarkdownReplacement,
  committed: boolean,
  disk: DiskOperations,
) {
  const { live, directory, journal, parked, staged, capture, probe, id } = paths;
  const probing = await fileInfo(probe);
  if (probing && identity(probing) === data.next.identity) {
    await unlinkIfPresent(probe);
    await disk.syncDirectory(dirname(live));
  }
  await releaseStaged(staged, live, directory, id, data, disk);
  if (!committed) {
    // Only displace a file that looks like our publication. Check the displaced
    // file again: an editor may have replaced it at the rename boundary.
    if (!(await fileInfo(capture)) && (await matchesMarkdown(live, data.next))) {
      await disk.rename(live, capture).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
      await disk.syncDirectory(directory);
      await disk.syncDirectory(dirname(live));
    }
    if (await matchesMarkdown(capture, data.next)) await unlink(capture);
    else await retainMarkdown(capture, live, directory, id, disk);
  }
  if (await fileInfo(parked)) {
    if (committed) {
      if (await matchesMarkdown(parked, data.original)) await unlink(parked);
      else {
        await disk.rename(parked, join(directory, id + '-' + randomUUID() + '.conflict.md'));
      }
    } else {
      // If the live name has been filled by an editor, keep both bodies. This
      // also covers in-place changes to either file through a still-open handle.
      await retainMarkdown(parked, live, directory, id, disk);
    }
  }
  await disk.syncDirectory(directory);
  await unlink(journal);
  await disk.syncDirectory(directory);
}

export async function prepareManagedMarkdown(
  root: string,
  node: MarkdownNode & ManagedFileNode,
  contentId: string,
  original: Uint8Array,
  markdown: string,
  disk: DiskOperations,
) {
  const directory = await subdirectory(root, 'file-operations', true);
  const paths = markdownPaths(
    directory,
    node.id,
    contentId,
    await managedFilePath(root, node.id, node.name),
  );
  const { journal, parked, staged, probe, capture, live } = paths;
  for (const path of [journal, parked, staged, probe, capture]) {
    if (await fileInfo(path))
      throw new Error('Markdown transaction must be recovered before writing');
  }
  let data: MarkdownReplacement;
  try {
    await writeImmutableFile(staged, markdown, disk);
    const info = (await fileInfo(staged))!;
    await disk.syncDirectory(root);
    data = {
      original: { stamp: node.managed.stamp, digest: digest(original) },
      next: {
        stamp: stamp(info).stamp,
        identity: identity(info),
        digest: digest(Buffer.from(markdown)),
      },
    };
    await atomicWrite(
      journal,
      JSON.stringify({
        before: node.name,
        after: null,
        replaceWithContentId: contentId,
        markdown: data,
      }),
      disk,
    );
  } catch (error) {
    if (!(error instanceof ReplacedFileSyncError)) await unlinkIfPresent(staged);
    throw error;
  }
  const conflict = () => new ManagedMarkdownConflictError('Markdown changed outside the canvas');
  return {
    async publish(checkAccess: () => void) {
      // The journal names the probe so recovery can clean it even after a crash.
      // Verify hard-link support before displacing anything at the live path.
      await disk.link(staged, probe);
      await unlink(probe);
      checkAccess();
      try {
        await disk.rename(live, parked);
      } catch (error) {
        if (hasCode(error, 'ENOENT')) throw conflict();
        throw error;
      }
      await disk.syncDirectory(directory);
      await disk.syncDirectory(dirname(live));
      // Verify the exact file removed from the live path, not an earlier stat
      // of that path. The old file remains available for lossless rollback.
      if (!(await matchesMarkdown(parked, data.original))) throw conflict();
      checkAccess();
      if (!(await linkIfAbsent(staged, live, disk))) throw conflict();
      await disk.syncDirectory(dirname(live));
      await releaseStaged(staged, live, directory, node.id, data, disk);
      return { stamp: data.next.stamp };
    },
    async assertCurrent() {
      if (
        !(await matchesMarkdown(parked, data.original)) ||
        !(await matchesMarkdown(live, data.next))
      )
        throw conflict();
    },
    finish: (committed: boolean) => finishMarkdown(paths, data, committed, disk),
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
    const { before, after, replaceWithContentId, markdown } = Operation.parse(
      JSON.parse(await readFile(journal, 'utf8')),
    );
    const live = board.nodes.find((node) => node.id === id);
    if (replaceWithContentId && !after) {
      if (!isSafeManagedName(before)) throw new Error('Invalid managed filename');
      const parent = await subdirectory(await subdirectory(root, 'files', true), id, true);
      const livePath = join(parent, before);
      const parked = join(directory, id + '.tmp');
      const committed = live?.kind === 'markdown' && live.contentId === replaceWithContentId;
      if (markdown) {
        await finishMarkdown(
          markdownPaths(directory, id, replaceWithContentId, livePath),
          markdown,
          committed,
          diskOperations,
        );
      } else {
        // Legacy replacement journals have no publication fingerprint. On rollback
        // never guess that an occupied live path belongs to AtlasDesk.
        if (committed) await unlinkIfPresent(parked);
        else await retainMarkdown(parked, livePath, directory, id, diskOperations);
        await unlink(journal);
      }
      continue;
    }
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
    if (exists && live && isManagedFile(live) && live.name === before) await rename(to, from);
    else if (exists && !live && !after) await unlink(to);
    await unlink(journal);
  }
}

export async function discardManagedFile(root: string, id: string, name: string) {
  const path = await managedFilePath(root, id, name);
  await unlink(path);
  await rmdir(join(root, 'files', id)).catch(() => undefined);
}
