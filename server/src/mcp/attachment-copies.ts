import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
  type FileHandle,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Id, MAX_ATTACHMENT_BYTES, Revision } from '@atlasdesk/shared';
import { z } from 'zod';
import { BoardError, type BoardStore } from '../storage/board-store.js';
import { safeFileName } from '../storage/export-file.js';
import {
  checkedDirectory,
  checkedFileInfo,
  hasCode,
  privateDataDirectory,
} from '../storage/paths.js';
import { agentContext, denyAgent } from './access-context.js';
import { batchSelection } from './board-reads.js';

const maxItems = 20;
const mib = 1024 * 1024;
const maxBatch = 64 * mib;
const maxConnection = 128 * mib;
const maxBoard = 256 * mib;
const ttl = 15 * 60_000;
const maxJobs = 64;

export const PrepareFilesInput = z.strictObject({
  expectedRevision: Revision,
  nodeIds: z.array(Id).min(1).max(maxItems).optional(),
  shareId: Id.optional(),
});

const Marker = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(255)
    .refine((name) => safeFileName(name) === name),
  identity: z.string().regex(/^\d+:\d+$/),
});

function identity(info: BigIntStats) {
  return info.dev + ':' + info.ino;
}

function fingerprint(info: BigIntStats) {
  return [identity(info), info.size, info.mtimeNs, info.ctimeNs].join(':');
}

function contains(parent: string, child: string) {
  const tail = relative(parent, child);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

const missing = (error: unknown): undefined => {
  if (!hasCode(error, 'ENOENT')) throw error;
  return undefined;
};

type Lease = {
  directory: string;
  connection: string;
  expires: number;
  bytes: number;
  active: boolean;
  valid: () => boolean;
};

class ItemFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export class AttachmentCopies {
  private readonly leases = new Set<Lease>();
  private readonly orphans = new Set<string>();
  private readonly running = new Set<Promise<unknown>>();
  private readonly timer: ReturnType<typeof setInterval>;
  private pendingSweep?: Promise<void>;
  private closed = false;

  private constructor(
    private readonly directory?: string,
    private readonly retentionMs = ttl,
  ) {
    this.timer = setInterval(() => void this.sweep(), 1000);
    this.timer.unref();
  }

  static async open(root: string, protectedRoots: string[], retentionMs = ttl) {
    let copies: AttachmentCopies | undefined;
    try {
      const temp = await realpath(tmpdir());
      const name =
        'atlasdesk-agent-' +
        createHash('sha256')
          .update(await realpath(root))
          .digest('hex')
          .slice(0, 24);
      const expected = join(temp, name);
      const path = await privateDataDirectory(expected, []);
      const excluded = await Promise.all(
        [root, ...protectedRoots].map((entry) => privateDataDirectory(entry, [])),
      );
      if (
        path !== expected ||
        excluded.some((entry) => contains(entry, path) || contains(path, entry))
      )
        return new AttachmentCopies();
      await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
        if (!hasCode(error, 'EEXIST')) throw error;
      });
      await checkedDirectory(temp, name);
      const info = await lstat(path);
      if (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))
        return new AttachmentCopies();
      copies = new AttachmentCopies(path, retentionMs);
      for (const connection of await readdir(path)) {
        if (!Id.safeParse(connection).success) continue;
        const parent = await checkedDirectory(path, connection).catch(() => undefined);
        if (!parent) continue;
        for (const request of await readdir(parent)) {
          if (Id.safeParse(request).success) copies.orphans.add(join(parent, request));
        }
        await rmdir(parent).catch(() => undefined);
      }
      await copies.sweep();
      return copies;
    } catch {
      if (copies) await copies.close();
      return new AttachmentCopies();
    }
  }

  private capacity(connection: string, lease: Lease, bytes: number) {
    let connectionBytes = 0,
      total = 0;
    for (const current of this.leases) {
      total += current.bytes;
      if (current.connection === connection) connectionBytes += current.bytes;
    }
    return (
      lease.bytes + bytes <= maxBatch &&
      connectionBytes + bytes <= maxConnection &&
      total + bytes <= maxBoard
    );
  }

  prepare(store: BoardStore, args: z.infer<typeof PrepareFilesInput>) {
    const run = this.create(store, args);
    this.running.add(run);
    void run.then(
      () => this.running.delete(run),
      () => this.running.delete(run),
    );
    return run;
  }

  private async create(store: BoardStore, args: z.infer<typeof PrepareFilesInput>) {
    const access = agentContext.getStore();
    const connection = access?.connectionId;
    if (!access?.grant?.attachments || !connection || !Id.safeParse(connection).success)
      denyAgent();
    access.assertActive();
    if (Number(!!args.shareId) + Number(!!args.nodeIds) !== 1)
      throw new BoardError('VALIDATION_ERROR', 'Choose nodeIds or shareId');
    if (!this.directory || this.closed || this.orphans.size)
      throw new BoardError(
        'STORAGE_UNAVAILABLE',
        'Local attachment workspace unavailable. Check access to the system temporary directory.',
      );
    if (this.leases.size >= maxJobs)
      throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Too many active attachment requests');
    const board = store.read();
    if (board.revision !== args.expectedRevision)
      throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', board.revision);
    const { share, ids, nodes } = batchSelection(board, args.nodeIds, args.shareId);
    // A shared selection can contain links and notes. Return their status instead of
    // reading those bodies through the independently granted attachment capability.
    if (ids.length > maxItems)
      throw new BoardError(
        'VALIDATION_ERROR',
        'Select at most 20 cards or pass explicit attachment nodeIds',
      );
    const assertCurrent = () => {
      if (this.closed) denyAgent();
      access.assertActive();
      const current = store.read();
      if (args.shareId && access.shareGeneration?.(args.shareId) !== share?.generation) denyAgent();
      if (current.revision !== board.revision)
        throw new BoardError('REVISION_CONFLICT', 'Board revision has changed', current.revision);
    };
    const valid = () => {
      try {
        access.assertActive();
        return !args.shareId || access.shareGeneration?.(args.shareId) === share?.generation;
      } catch {
        return false;
      }
    };
    const parent = join(this.directory, connection);
    const name = randomUUID();
    const directory = join(parent, name);
    const lease: Lease = {
      connection,
      directory,
      expires: Number.POSITIVE_INFINITY,
      bytes: 0,
      active: true,
      valid,
    };
    this.leases.add(lease);
    let complete = false;
    let successes = 0;
    try {
      await mkdir(parent, { mode: 0o700 }).catch((error: unknown) => {
        if (!hasCode(error, 'EEXIST')) throw error;
      });
      await checkedDirectory(this.directory, connection);
      await mkdir(directory, { mode: 0o700 });
      const items = [];
      for (const [index, nodeId] of ids.entries()) {
        assertCurrent();
        const node = nodes.get(nodeId);
        if (node?.kind !== 'file') {
          items.push({ nodeId, status: 'not_attachment' });
          continue;
        }
        try {
          const source = await store.attachmentSource(board, nodeId);
          if (!source) throw new ItemFailure('unavailable');
          const name = safeFileName(String(index + 1).padStart(2, '0') + '-' + source.name);
          const path = join(directory, name);
          const bytes = await this.copy(source, directory, name, index, lease, assertCurrent);
          items.push({ nodeId, name: source.name, path, bytes, status: 'ready' });
          successes++;
        } catch (error) {
          // Lifecycle/board conflicts invalidate the whole unpublished request.
          if (error instanceof BoardError) throw error;
          const status =
            error instanceof ItemFailure
              ? error.reason
              : hasCode(error, 'ENOSPC', 'EDQUOT')
                ? 'storage_full'
                : 'unavailable';
          items.push({ nodeId, status });
        }
      }
      assertCurrent();
      lease.expires = Date.now() + this.retentionMs;
      complete = true;
      return { revision: board.revision, expiresAt: new Date(lease.expires).toISOString(), items };
    } catch (error) {
      if (error instanceof BoardError) throw error;
      throw new BoardError('STORAGE_UNAVAILABLE', 'Could not prepare local attachment copies');
    } finally {
      lease.active = false;
      if (!complete || !successes) {
        lease.expires = 0;
        await this.sweep();
      }
    }
  }

  private async copy(
    source: NonNullable<Awaited<ReturnType<BoardStore['attachmentSource']>>>,
    directory: string,
    name: string,
    index: number,
    lease: Lease,
    assertCurrent: () => void,
  ) {
    const sourceInfo = await source.inspect();
    if (!sourceInfo.isFile() || sourceInfo.nlink !== 1n) throw new ItemFailure('unavailable');
    const bytes = Number(sourceInfo.size);
    if (bytes > MAX_ATTACHMENT_BYTES || !this.capacity(lease.connection, lease, bytes))
      throw new ItemFailure('limit');
    lease.bytes += bytes;
    const path = join(directory, name);
    const marker = join(directory, '.lease-' + index + '.json');
    const retired = join(directory, '.retired-' + index);
    let input: FileHandle | undefined, output: FileHandle | undefined;
    let owned: string | undefined,
      succeeded = false;
    try {
      input = await open(source.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const before = await input.stat({ bigint: true });
      const namedBefore = await source.inspect().catch(() => undefined);
      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        !namedBefore ||
        fingerprint(before) !== fingerprint(namedBefore) ||
        fingerprint(before) !== fingerprint(sourceInfo)
      )
        throw new ItemFailure('source_changed');
      output = await open(path, 'wx', 0o600);
      owned = identity(await output.stat({ bigint: true }));
      // Record ownership before writing any attachment bytes. After a process
      // crash only recognized files with matching identities are eligible for cleanup.
      await writeFile(marker, JSON.stringify({ name, identity: owned }), {
        flag: 'wx',
        mode: 0o600,
      });
      const buffer = Buffer.alloc(64 * 1024);
      for (let offset = 0; offset < bytes;) {
        assertCurrent();
        const { bytesRead } = await input.read(
          buffer,
          0,
          Math.min(buffer.length, bytes - offset),
          offset,
        );
        if (!bytesRead) throw new ItemFailure('source_changed');
        for (let sent = 0; sent < bytesRead;) {
          const { bytesWritten } = await output.write(
            buffer,
            sent,
            bytesRead - sent,
            offset + sent,
          );
          if (!bytesWritten) throw new ItemFailure('unavailable');
          sent += bytesWritten;
        }
        offset += bytesRead;
      }
      const originalAfter = await input.stat({ bigint: true });
      const namedAfter = await source.inspect().catch(() => undefined);
      if (
        !namedAfter ||
        originalAfter.nlink !== 1n ||
        namedAfter.nlink !== 1n ||
        fingerprint(before) !== fingerprint(originalAfter) ||
        fingerprint(before) !== fingerprint(namedAfter)
      )
        throw new ItemFailure('source_changed');
      assertCurrent();
      succeeded = true;
      return bytes;
    } finally {
      await input?.close().catch(() => undefined);
      await output?.close().catch(() => undefined);
      if (!succeeded) {
        try {
          if (owned) await this.removeCopy(path, retired, owned);
          if (owned) await unlink(marker).catch(missing);
          lease.bytes -= bytes;
        } catch {
          // Keep this entry charged and let cleanup retry once it is no longer held.
        }
      }
    }
  }

  private async removeCopy(path: string, retired: string, owned: string) {
    const ours = (file: BigIntStats | undefined) => file?.isFile() && identity(file) === owned;
    const previous = await lstat(retired, { bigint: true }).catch(missing);
    if (ours(previous)) await unlink(retired).catch(missing);
    if (!ours(await lstat(path, { bigint: true }).catch(missing))) return;
    if (previous && !ours(previous)) throw new Error('Attachment cleanup slot is occupied');
    // Move into a private name before deleting. An editor may have replaced the
    // returned name after the check; in that case leave the displaced file intact.
    await rename(path, retired).catch(missing);
    if (ours(await lstat(retired, { bigint: true }).catch(missing)))
      await unlink(retired).catch(missing);
  }

  private async clean(directory: string) {
    if (!this.directory) return true;
    // Resolve only generated request directories and never follow symlinks or
    // recursively remove other files an OS user may have put in the workspace.
    const [connection, request] = directory.slice(this.directory.length + 1).split(/[\\/]/);
    if (
      !connection ||
      !request ||
      !Id.safeParse(connection).success ||
      !Id.safeParse(request).success ||
      join(this.directory, connection, request) !== directory
    )
      return true;
    let disposable = true;
    try {
      await checkedDirectory(this.directory, connection);
      await checkedDirectory(join(this.directory, connection), request);
      for (const entry of await readdir(directory)) {
        const slot = /^\.lease-(\d{1,2})\.json$/.exec(entry)?.[1];
        if (slot === undefined) continue;
        const marker = join(directory, entry);
        const info = await checkedFileInfo(directory, marker);
        if (info.size > 1024n) continue;
        const handle = await open(marker, 'r');
        try {
          const current = await handle.stat({ bigint: true });
          if (identity(current) !== identity(info) || current.size > 1024n) continue;
          const buffer = Buffer.alloc(1024);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
          let entry: z.infer<typeof Marker>;
          try {
            const parsed = Marker.safeParse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
            if (!parsed.success) continue;
            entry = parsed.data;
          } catch {
            continue;
          }
          await this.removeCopy(
            join(directory, entry.name),
            join(directory, '.retired-' + slot),
            entry.identity,
          );
        } finally {
          await handle.close();
        }
        await unlink(marker).catch(missing);
      }
    } catch (error) {
      if (!hasCode(error, 'ENOENT')) disposable = false;
    }
    if (disposable) {
      await rmdir(directory).catch(() => undefined);
      if (
        ![...this.leases].some(
          (lease) => lease.connection === connection && lease.directory !== directory,
        )
      )
        await rmdir(join(this.directory, connection)).catch(() => undefined);
    }
    return disposable;
  }

  sweep() {
    this.pendingSweep ??= (async () => {
      for (const directory of this.orphans)
        if (await this.clean(directory)) this.orphans.delete(directory);
      for (const lease of this.leases) {
        if (lease.active || (!this.closed && lease.expires > Date.now() && lease.valid())) continue;
        if (await this.clean(lease.directory)) this.leases.delete(lease);
      }
    })().finally(() => {
      this.pendingSweep = undefined;
    });
    return this.pendingSweep;
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.running);
    await this.sweep();
    if (this.directory) await rmdir(this.directory).catch(() => undefined);
  }
}
