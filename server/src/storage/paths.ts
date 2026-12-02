import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    codes.some((code) => error.code === code)
  );
}

async function checkedPath(
  root: string,
  target: string,
  kind: 'directory' | 'file',
  allowMissing = false,
) {
  const name = relative(root, target);
  if (!insideRoot(name)) throw new Error('Path is outside the data directory.');
  const info = await lstat(target).catch((error: unknown) => {
    if (allowMissing && hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!info) return target;
  const correctType = kind === 'directory' ? info.isDirectory() : info.isFile() && info.nlink === 1;
  if (info.isSymbolicLink() || !correctType) throw new Error(`Unsafe ${kind}: ${name}`);
  const resolved = relative(root, await realpath(target));
  if (!insideRoot(resolved)) throw new Error(`Path is outside the data directory: ${name}`);
  return target;
}

function insideRoot(path: string) {
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

export function checkedDirectory(root: string, name: 'notes' | 'assets') {
  return checkedPath(root, join(root, name), 'directory');
}

export function checkedFile(root: string, parent: string, name: string, allowMissing = false) {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9]+)+$/.test(name)) throw new Error('Invalid storage filename.');
  return checkedPath(root, join(parent, name), 'file', allowMissing);
}
