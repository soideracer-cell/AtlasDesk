import { randomUUID } from 'node:crypto';
import { link, mkdir, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { type DiskOperations, writeImmutableFile } from './atomic-write.js';
import { checkedDirectory, hasCode } from './paths.js';

// eslint-disable-next-line no-control-regex -- Keep export names legal on every supported filesystem.
const invalidCharacters = /[\\/:*?"<>|\u0000-\u001f]/g;
const windowsDevice = /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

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
  const ext = extname(filename);
  const sanitized = filename
    .slice(0, -ext.length)
    .replace(invalidCharacters, '_')
    .trim()
    .replace(/[. ]+$/, '');
  const safeName =
    !sanitized || windowsDevice.test(sanitized) ? `文件-${sanitized || '导出'}` : sanitized;
  const characters = Array.from(safeName);
  while (Buffer.byteLength(characters.join('')) > 235) characters.pop();
  const stem = characters.join('').replace(/[. ]+$/, '');
  const staged = join(directory, `.atlasdesk-export-${randomUUID()}.tmp`);
  try {
    await writeImmutableFile(staged, body, disk);
    for (let count = 0; count < 1000; count++) {
      const name = `${stem}${count ? ` (${count + 1})` : ''}${ext}`;
      try {
        // Linking the completed bytes publishes a new filename without replacing an existing file.
        await link(staged, join(directory, name));
        return { name };
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
      }
    }
    throw new Error('No available export filename');
  } finally {
    await unlink(staged).catch(() => undefined);
  }
}
