import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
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

export type ReadImportFile = (
  path: string,
  maxBytes: number,
) => Promise<{ name: string; bytes: Buffer }>;

export interface ImportDirectory {
  read: ReadImportFile;
  list: (request: ListImportFilesRequest) => Promise<{
    entries: { kind: 'directory' | 'file'; path: string; bytes?: number }[];
    nextAfter: string | null;
  }>;
}

function importError(error: unknown) {
  if (error instanceof BoardError) return error;
  if (hasCode(error, 'ENOENT', 'ENOTDIR'))
    return new BoardError('NOT_FOUND', 'Import path was not found');
  return new BoardError(
    'VALIDATION_ERROR',
    'Import path is unsafe, unreadable, or changed during import',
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
      throw new BoardError('VALIDATION_ERROR', 'Path is outside the allowed import scope');
    }
    return parts;
  }

  async function inspect(parts: string[], wantFile = true): Promise<{ path: string; info: Stats }> {
    let path = root;
    let info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Unsafe import directory');
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      info = await lstat(path);
      const final = wantFile && index === parts.length - 1;
      if (
        info.isSymbolicLink() ||
        (final ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())
      ) {
        throw new Error('Unsafe import path');
      }
    }
    const physical = await realpath(path);
    if (!isWithin(root, physical) || isWithin(boardDirectory, physical))
      throw new Error('Unsafe import path');
    return { path, info };
  }

  const read: ReadImportFile = async (requested, maxBytes) => {
    const parts = allowedParts(requested);

    try {
      const { path, info } = await inspect(parts);
      const flags =
        process.platform === 'win32'
          ? constants.O_RDONLY
          : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const handle = await open(path, flags);
      try {
        const opened = await handle.stat();
        const rechecked = (await inspect(parts)).info;
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          opened.dev !== info.dev ||
          opened.ino !== info.ino ||
          opened.dev !== rechecked.dev ||
          opened.ino !== rechecked.ino
        )
          throw new Error('File changed during import');
        if (opened.size > maxBytes)
          throw new BoardError('PAYLOAD_TOO_LARGE', 'File or batch exceeds the import byte limit');
        const bytes = Buffer.alloc(opened.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (bytesRead === 0) throw new Error('File changed during import');
          offset += bytesRead;
        }
        const after = await handle.stat();
        if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs)
          throw new Error('File changed during import');
        return { name: basename(path), bytes };
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw importError(error);
    }
  };

  const list: ImportDirectory['list'] = async ({ directory, after, limit = MAX_IMPORT_ITEMS }) => {
    const parts = directory === undefined ? [] : allowedParts(directory);
    try {
      const { path } = await inspect(parts, false);
      const entries: Awaited<ReturnType<ImportDirectory['list']>>['entries'] = [];
      let last: string | null = null;
      for (const name of (await readdir(path)).sort()) {
        if ((after !== undefined && name <= after) || !isSafePart(name)) continue;
        const target = join(path, name);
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
        if (entries.length === limit) return { entries, nextAfter: last };
        const relativePath = [...parts, name].join('/');
        entries.push(
          info.isDirectory()
            ? { kind: 'directory', path: relativePath }
            : { kind: 'file', path: relativePath, bytes: info.size },
        );
        last = name;
      }
      return { entries, nextAfter: null };
    } catch (error) {
      throw importError(error);
    }
  };

  return { read, list };
}
