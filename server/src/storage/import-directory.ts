import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { MAX_IMPORT_ITEMS, type ListImportFilesRequest } from '../mcp/import-request.js';
import { BoardError } from './board-store.js';
import { LOCK_NAME } from './directory-lock.js';
import { hasCode } from './paths.js';

// eslint-disable-next-line no-control-regex -- Reject control characters in names supplied over MCP.
const invalidPathPart = /[\\/:*?"<>|\u0000-\u001f]|[. ]$/;

function isWithin(root: string, target: string) {
  const tail = relative(root, target);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}

function isSafePart(part: string) {
  return (
    part.length > 0 &&
    part.length <= 255 &&
    part.toLowerCase() !== LOCK_NAME &&
    !invalidPathPart.test(part) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
  );
}

type SourceMoveOutcome = 'moved' | 'source-missing' | 'source-changed' | 'source-unavailable';

export type ReadImportFile = (
  path: string,
  maxBytes: number,
) => Promise<{
  name: string;
  bytes: Buffer;
  identity: string;
  removeOriginal: () => Promise<SourceMoveOutcome>;
}>;

export interface ImportDirectory {
  read: ReadImportFile;
  checkedPath: (requested: string) => Promise<string>;
  runImport: <T>(operation: () => Promise<T>) => Promise<T>;
  list: (request: ListImportFilesRequest) => Promise<{
    importDirectory: string;
    exists: boolean;
    entries: { kind: 'directory' | 'file'; path: string; bytes?: number }[];
    nextAfter: string | null;
  }>;
}

function sameFileVersion(first: BigIntStats, second: BigIntStats) {
  return (
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.mtimeNs === second.mtimeNs &&
    first.ctimeNs === second.ctimeNs
  );
}

function importError(error: unknown, root: string) {
  if (error instanceof BoardError) return error;
  if (hasCode(error, 'ENOENT', 'ENOTDIR'))
    return new BoardError(
      'NOT_FOUND',
      `Import path was not found in the authorized directory: ${root}`,
    );
  return new BoardError(
    'VALIDATION_ERROR',
    `Import path is outside the authorized directory, unsafe, unreadable, or changed during import. Authorized directory: ${root}`,
  );
}

export async function allowFileImports(
  directory: string,
  boardDirectory: string,
): Promise<ImportDirectory> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory() || isWithin(boardDirectory, root)) {
    throw new Error(
      '--import-root must be an existing directory outside the AtlasDesk data directory.',
    );
  }

  function allowedParts(requested: string) {
    const parts = requested.split('/');
    if (!parts.every(isSafePart) || isWithin(boardDirectory, join(root, ...parts))) {
      throw new BoardError(
        'VALIDATION_ERROR',
        `Path is outside the authorized import directory: ${root}`,
      );
    }
    return parts;
  }

  async function inspect(parts: string[], wantFile = true) {
    let path = root;
    let info = await lstat(root, { bigint: true });
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe import directory');
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      info = await lstat(path, { bigint: true });
      const final = wantFile && index === parts.length - 1;
      if (
        info.isSymbolicLink() ||
        (final ? !info.isFile() || info.nlink !== 1n : !info.isDirectory())
      ) {
        throw new Error('Unsafe import path');
      }
    }
    const physical = await realpath(path);
    if (!isWithin(root, physical) || isWithin(boardDirectory, physical))
      throw new Error('Unsafe import path');
    return { path, info, physical };
  }

  const read: ReadImportFile = async (requested, maxBytes) => {
    const parts = allowedParts(requested);

    try {
      const { path, info, physical } = await inspect(parts);
      const flags =
        process.platform === 'win32'
          ? constants.O_RDONLY
          : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const handle = await open(path, flags);
      try {
        const opened = await handle.stat({ bigint: true });
        const rechecked = await inspect(parts);
        if (
          !opened.isFile() ||
          opened.nlink !== 1n ||
          !sameFileVersion(opened, info) ||
          !sameFileVersion(opened, rechecked.info) ||
          rechecked.physical !== physical
        )
          throw new Error('File changed during import');
        if (opened.size > maxBytes)
          throw new BoardError('PAYLOAD_TOO_LARGE', 'File or batch exceeds the import byte limit');
        const bytes = Buffer.alloc(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw new Error('File changed during import');
          offset += bytesRead;
        }
        const after = await handle.stat({ bigint: true });
        if (!sameFileVersion(after, opened)) throw new Error('File changed during import');
        return {
          name: basename(path),
          bytes,
          identity: opened.ino === 0n ? physical : `${opened.dev}:${opened.ino}`,
          async removeOriginal() {
            try {
              const current = await inspect(parts);
              if (current.physical !== physical || !sameFileVersion(opened, current.info))
                return 'source-changed';
              const final = await lstat(physical, { bigint: true });
              if (!final.isFile() || final.nlink !== 1n || !sameFileVersion(opened, final))
                return 'source-changed';
              await unlink(physical);
              return 'moved';
            } catch (error) {
              return hasCode(error, 'ENOENT', 'ENOTDIR') ? 'source-missing' : 'source-unavailable';
            }
          },
        };
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw importError(error, root);
    }
  };

  const list: ImportDirectory['list'] = async ({ directory, after, limit = MAX_IMPORT_ITEMS }) => {
    const parts = directory === undefined ? [] : allowedParts(directory);
    const location = await inspect(parts, false)
      .then(({ path }) => readdir(path))
      .catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT', 'ENOTDIR')) throw importError(error, root);
      });
    if (!location) return { importDirectory: root, exists: false, entries: [], nextAfter: null };
    try {
      const entries: Awaited<ReturnType<ImportDirectory['list']>>['entries'] = [];
      let last: string | null = null;
      for (const name of location.sort()) {
        if ((after !== undefined && name <= after) || !isSafePart(name)) continue;
        const target = join(root, ...parts, name);
        if (isWithin(boardDirectory, target)) continue;
        const info = await lstat(target).catch((error: unknown) => {
          if (!hasCode(error, 'ENOENT')) throw error;
        });
        if (
          !info ||
          info.isSymbolicLink() ||
          !(info.isDirectory() || (info.isFile() && info.nlink === 1))
        )
          continue;
        const physical = await realpath(target);
        if (!isWithin(root, physical) || isWithin(boardDirectory, physical)) continue;
        if (entries.length === limit)
          return { importDirectory: root, exists: true, entries, nextAfter: last };
        const relativePath = [...parts, name].join('/');
        entries.push(
          info.isDirectory()
            ? { kind: 'directory', path: relativePath }
            : { kind: 'file', path: relativePath, bytes: info.size },
        );
        last = name;
      }
      return { importDirectory: root, exists: true, entries, nextAfter: null };
    } catch (error) {
      throw importError(error, root);
    }
  };

  let imports = Promise.resolve();
  return {
    read,
    async checkedPath(requested) {
      try {
        return (await inspect(allowedParts(requested))).physical;
      } catch (error) {
        throw importError(error, root);
      }
    },
    list,
    runImport(operation) {
      const result = imports.then(operation);
      imports = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}
