import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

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
  const info = await lstat(target, { bigint: true }).catch((error: unknown) => {
    if (allowMissing && hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!info) return;
  const correctType =
    kind === 'directory' ? info.isDirectory() : info.isFile() && info.nlink === 1n;
  if (info.isSymbolicLink() || !correctType) throw new Error(`Unsafe ${kind}: ${name}`);
  const resolved = relative(root, await realpath(target));
  if (!insideRoot(resolved)) throw new Error(`Path is outside the data directory: ${name}`);
  return info;
}

function insideRoot(path: string) {
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

async function resolveDirectoryTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    const parent = dirname(path);
    if (!hasCode(error, 'ENOENT') || parent === path) throw error;
    return join(await resolveDirectoryTarget(parent), basename(path));
  }
}

export async function privateDataDirectory(directory: string, publicRoots: readonly string[]) {
  const requested = resolve(directory);
  const target = await resolveDirectoryTarget(requested);

  // Resolve the existing parents even when --init would need to create the final directory.
  for (const root of publicRoots) {
    const absoluteRoot = resolve(root);
    const physicalRoot = await realpath(absoluteRoot);
    if (
      [absoluteRoot, physicalRoot].some(
        (candidate) =>
          insideRoot(relative(candidate, requested)) || insideRoot(relative(candidate, target)),
      )
    ) {
      throw new Error('Choose a data directory outside the AtlasDesk workspace and static files.');
    }
  }
  return target;
}

export async function checkedDirectory(root: string, name: string) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid storage directory name.');
  const target = join(root, name);
  await checkedPath(root, target, 'directory');
  return target;
}

export function checkedFile(root: string, parent: string, name: string, allowMissing = false) {
  if (!/^[a-z0-9-]+(?:\.[a-z0-9]+)+$/.test(name)) throw new Error('Invalid storage filename.');
  return checkedFilePath(root, join(parent, name), allowMissing);
}

export async function checkedFilePath(root: string, path: string, allowMissing = false) {
  await checkedPath(root, path, 'file', allowMissing);
  return path;
}

export async function checkedFileInfo(root: string, path: string) {
  return (await checkedPath(root, path, 'file'))!;
}
