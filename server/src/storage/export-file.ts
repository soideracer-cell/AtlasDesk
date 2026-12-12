import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { type DiskOperations, writeImmutableFile } from './atomic-write.js';
import { checkedDirectory, hasCode } from './paths.js';

// eslint-disable-next-line no-control-regex -- Keep export names legal on every supported filesystem.
const invalidCharacters = /[\\/:*?"<>|\u0000-\u001f]/g;
const windowsDevice = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function limitBytes(value: string, limit: number) {
  let bytes = 0;
  let end = 0;
  for (const character of value) {
    bytes += Buffer.byteLength(character);
    if (bytes > limit) break;
    end += character.length;
  }
  return value.slice(0, end);
}

function safeFileNameParts(filename: string) {
  const cleaned = filename
    .replace(invalidCharacters, '_')
    .trim()
    .replace(/[. ]+$/, '');
  const extension = extname(cleaned);
  const ext = limitBytes(extension, 230).replace(/[. ]+$/, '');
  const sanitized = cleaned.slice(0, cleaned.length - extension.length);
  const safeName =
    !sanitized || windowsDevice.test(sanitized.replace(/[. ]+$/, ''))
      ? `文件-${sanitized || '导出'}`
      : sanitized;
  // Leave room within the longest filename for the collision suffix " (1000)".
  const trimmed = limitBytes(safeName, 248 - Buffer.byteLength(ext));
  return { stem: ext ? trimmed : trimmed.replace(/[. ]+$/, ''), ext };
}

export function safeFileName(filename: string) {
  const { stem, ext } = safeFileNameParts(filename);
  return `${stem}${ext}`;
}

export async function exportFile(
  root: string,
  filename: string,
  body: string | Buffer,
  disk: DiskOperations,
) {
  await mkdir(join(root, 'exports'), { mode: 0o700 }).catch((error: unknown) => {
    if (!hasCode(error, 'EEXIST')) throw error;
  });
  const directory = await checkedDirectory(root, 'exports');
  const { stem, ext } = safeFileNameParts(filename);
  const staged = join(directory, `.atlasdesk-export-${randomUUID()}.tmp`);
  try {
    await writeImmutableFile(staged, body, disk);
    for (let count = 0; count < 1000; count++) {
      const name = `${stem}${count ? ` (${count + 1})` : ''}${ext}`;
      const path = join(directory, name);
      try {
        // Linking the completed bytes publishes a new filename without replacing an existing file.
        await link(staged, path);
        return { name, path };
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
    }
    throw new Error('No available export filename');
  } finally {
    await unlink(staged).catch(() => undefined);
  }
}

export type ExportSource = { name: string; body: string | Buffer | { path: string } };

export async function exportSelection(
  root: string,
  sources: AsyncIterable<ExportSource>,
  disk: DiskOperations,
) {
  await mkdir(join(root, 'exports'), { mode: 0o700, recursive: true });
  const directory = await checkedDirectory(root, 'exports');
  await mkdir(join(root, 'incoming'), { mode: 0o700, recursive: true });
  const incoming = await checkedDirectory(root, 'incoming');
  const staged = await mkdtemp(join(incoming, 'selection-'));
  const name = `选区-${randomUUID()}`;
  const names = new Set<string>();
  try {
    for await (const file of sources) {
      const { stem, ext } = safeFileNameParts(file.name);
      let label = `${stem}${ext}`;
      for (let suffix = 2; names.has(label.toLowerCase()); suffix++)
        label = `${stem} (${suffix})${ext}`;
      names.add(label.toLowerCase());
      const path = join(staged, label);
      if (typeof file.body === 'string' || Buffer.isBuffer(file.body)) {
        await writeImmutableFile(path, file.body, disk);
      } else {
        await copyFile(file.body.path, path, constants.COPYFILE_EXCL);
        const handle = await open(path, 'r+');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    }
    await disk.syncDirectory(staged);
    await disk.rename(staged, join(directory, name));
    await disk.syncDirectory(directory);
    return { directory: `exports/${name}`, count: names.size };
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}
