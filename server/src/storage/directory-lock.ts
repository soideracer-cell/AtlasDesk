import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasCode } from './paths.js';

export const LOCK_NAME = '.atlasdesk.lock';
export const MCP_CONNECTION_FILE = 'mcp.json';
export const DESKTOP_CONNECTION_FILE = 'desktop.txt';

export async function acquireLock(root: string) {
  const directory = join(root, LOCK_NAME);
  const marker = join(directory, 'owner.json');
  const id = randomUUID();
  const owner = JSON.stringify({
    id,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  });
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (hasCode(error, 'EEXIST')) {
      throw new Error('Data directory is locked. See the README before removing a stale lock.', {
        cause: error,
      });
    }
    throw error;
  }

  try {
    await writeFile(marker, owner, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await unlink(marker).catch(() => undefined);
    await rmdir(directory).catch(() => undefined);
    throw error;
  }

  return async () => {
    if ((await readFile(marker, 'utf8')) !== owner)
      throw new Error('Data directory lock ownership changed.');
    // Release the canonical name in one operation before removing its contents.
    const released = join(root, `.atlasdesk-unlock-${id}`);
    await rename(directory, released);
    for (const file of [MCP_CONNECTION_FILE, DESKTOP_CONNECTION_FILE]) {
      await unlink(join(released, file)).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
    }
    await unlink(join(released, 'owner.json'));
    await rmdir(released);
  };
}
