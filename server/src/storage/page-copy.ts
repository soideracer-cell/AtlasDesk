import { mkdir, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PageCopy, MAX_PAGE_BYTES, MAX_SCREENSHOT_BASE64, type LinkNode } from '@atlasdesk/shared';
import { checkedDirectory, checkedFile, checkedFileInfo, hasCode } from './paths.js';
import { atomicWrite, type DiskOperations } from './atomic-write.js';

const folder = 'page-copies';

// Don't parse or load the attachment to decide whether it could be lost.
// An unreadable, malformed or unsafe copy must be treated as present.
export async function hasPageCopy(root: string, id: string) {
  try {
    const directory = await checkedDirectory(root, folder);
    await checkedFile(root, directory, id + '.json');
    return true;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return false;
    throw error;
  }
}
export async function readPageCopy(root: string, node: LinkNode): Promise<PageCopy> {
  try {
    const directory = await checkedDirectory(root, folder);
    const path = await checkedFile(root, directory, node.id + '.json');
    const info = await checkedFileInfo(root, path);
    if (info.size > MAX_SCREENSHOT_BASE64 + MAX_PAGE_BYTES * 6 + 65536)
      throw new Error('Page copy exceeds size limit');
    const copy = PageCopy.parse(JSON.parse(await readFile(path, 'utf8')));
    if (copy.source !== node.url) throw new Error('Page copy source mismatch');
    return copy;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return { version: null, source: node.url };
    throw error;
  }
}

export async function removePageCopy(root: string, id: string, disk: DiskOperations) {
  try {
    const directory = await checkedDirectory(root, folder);
    await unlink(await checkedFile(root, directory, id + '.json'));
    await disk.syncDirectory(directory);
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

export async function writePageCopy(
  root: string,
  id: string,
  copy: PageCopy,
  disk: DiskOperations,
) {
  if (!copy.article && !copy.screenshot) {
    await removePageCopy(root, id, disk);
    return { ...copy, version: null };
  }
  const next = PageCopy.parse(copy);
  await mkdir(join(root, folder), { recursive: true, mode: 0o700 });
  const directory = await checkedDirectory(root, folder);
  const path = await checkedFile(root, directory, id + '.json', true);
  await atomicWrite(path, JSON.stringify(next), disk);
  return next;
}
