import { open, readFile, readdir, rmdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  BoardState,
  decodeMarkdown,
  isManagedFile,
  markdownFileName,
  MAX_BOARD_BYTES,
  MAX_MARKDOWN_BYTES,
  type MarkdownNode,
} from '@atlasdesk/shared';
import { atomicWrite, type DiskOperations } from './atomic-write.js';
import { safeFileName } from './export-file.js';
import { fileStamp, managedFilePath } from './managed-files.js';
import { checkedDirectory, checkedFile, hasCode } from './paths.js';

const originalFolder = 'notes';
const archiveFolder = 'legacy-notes';
const originalManifest = 'board-before-managed-notes.json';

function ifMissing(error: unknown) {
  if (!hasCode(error, 'ENOENT')) throw error;
}

export async function legacyNotePath(root: string, id: string) {
  const filename = `${id}.md`;
  const original = await checkedDirectory(root, originalFolder)
    .then((folder) => checkedFile(root, folder, filename))
    .catch(ifMissing);
  return original ?? checkedFile(root, await checkedDirectory(root, archiveFolder), filename);
}

export async function readMarkdownBytes(path: string) {
  const handle = await open(path, 'r');
  try {
    if ((await handle.stat()).size > MAX_MARKDOWN_BYTES)
      throw new Error('Markdown exceeds the file size limit');
    const bytes = await handle.readFile();
    if (bytes.length > MAX_MARKDOWN_BYTES) throw new Error('Markdown exceeds the file size limit');
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function migrateLegacyNotes(root: string, board: BoardState, disk: DiskOperations) {
  const nodes = [...board.nodes];
  let changed = false;
  for (const [index, node] of nodes.entries()) {
    if (node.kind !== 'markdown' || isManagedFile(node)) continue;
    const bytes = await readMarkdownBytes(await legacyNotePath(root, node.contentId));
    decodeMarkdown(bytes);
    const name = safeFileName(markdownFileName(node));
    const target = await managedFilePath(root, node.id, name, true);
    const existing = await readMarkdownBytes(target).catch(ifMissing);
    if (!existing) await atomicWrite(target, bytes, disk);
    else if (!existing.equals(bytes)) throw new Error('Managed Markdown migration file conflicts');
    nodes[index] = { ...node, name, managed: { stamp: (await fileStamp(target)).stamp } };
    changed = true;
  }
  if (!changed) return board;
  const backup = await checkedFile(root, root, originalManifest).catch(ifMissing);
  if (!backup) {
    await atomicWrite(join(root, originalManifest), JSON.stringify(board), disk);
  }
  return BoardState.parse({
    ...board,
    schemaVersion: board.schemaVersion < 9 ? 9 : board.schemaVersion,
    nodes,
  });
}

export async function archiveLegacyNotes(root: string, disk: DiskOperations) {
  const original = await checkedDirectory(root, originalFolder).catch(ifMissing);
  if (!original) return;
  if ((await readdir(original)).length === 0) {
    await rmdir(original);
  } else if (!(await checkedDirectory(root, archiveFolder).catch(ifMissing))) {
    await disk.rename(original, join(root, archiveFolder));
    await disk.syncDirectory(root);
  }
}

export async function originalMarkdownNodes(root: string) {
  const path = await checkedFile(root, root, originalManifest).catch(ifMissing);
  if (!path) return [];
  if ((await stat(path)).size > MAX_BOARD_BYTES) throw new Error('Migration backup is too large');
  return BoardState.parse(JSON.parse(await readFile(path, 'utf8'))).nodes.filter(
    (node): node is MarkdownNode => node.kind === 'markdown' && !isManagedFile(node),
  );
}
