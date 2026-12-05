import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { externalAttachmentFormats, type ExternalAttachmentFormat } from '@atlasdesk/shared';
import { z } from 'zod';
import { checkedFile, hasCode } from '../storage/paths.js';
import { openWindowsDocument } from './desktop.js';

const settingsName = 'external-tools.json';
const maxSettingsBytes = 32 * 1024;
const commandArgument = z
  .string()
  .max(2048)
  .refine((value) => !value.includes('\0'));
const settingsSchema = z.partialRecord(
  z.enum(externalAttachmentFormats),
  z.strictObject({
    executable: commandArgument.min(1),
    args: z.array(commandArgument).max(24).default([]),
  }),
);

async function readSettings(root: string) {
  const path = await checkedFile(root, root, settingsName, true);
  const file = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (!file) return {};
  if (file.size > maxSettingsBytes) throw new Error('External tool settings file is too large');
  return settingsSchema.parse(JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')));
}

export async function openExternalCopy(
  root: string,
  format: ExternalAttachmentFormat,
  path: string,
) {
  const setting = (await readSettings(root))[format];
  if (!setting) return openWindowsDocument(path);

  const executable = await realpath(resolve(root, setting.executable));
  if (!isAbsolute(setting.executable)) {
    const fromRoot = relative(await realpath(root), executable);
    if (isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`))
      throw new Error('A relative tool path must stay within the portable data root');
  }
  if (extname(executable).toLowerCase() !== '.exe')
    throw new Error('Expected a Windows executable');

  const args = setting.args.includes('{file}')
    ? setting.args.map((argument) => (argument === '{file}' ? path : argument))
    : [...setting.args, path];
  const program = spawn(executable, args, {
    cwd: dirname(executable),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await once(program, 'spawn');
  program.unref();
}
