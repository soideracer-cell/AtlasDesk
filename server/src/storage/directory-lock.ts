import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { hasCode } from './paths.js';

export const LOCK_NAME = '.atlasdesk.lock';
export const MCP_CONNECTION_FILE = 'mcp.json';
export const DESKTOP_CONNECTION_FILE = 'desktop.txt';
const ownerFile = 'owner.json';
const recoveredPrefix = '.atlasdesk-recovered-';
const lockId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function processIsGone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return hasCode(error, 'ESRCH');
  }
}

async function removeDescriptors(directory: string) {
  for (const file of [MCP_CONNECTION_FILE, DESKTOP_CONNECTION_FILE]) {
    await unlink(join(directory, file)).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  }
}

async function recoverLock(root: string, directory: string, allowLegacy: boolean) {
  const marker = join(directory, ownerFile);
  try {
    const info = await lstat(marker);
    if (!(await lstat(directory)).isDirectory() || !info.isFile() || info.size > 1_024)
      return false;
    const raw = await readFile(marker, 'utf8');
    const owner = JSON.parse(raw) as { id?: unknown; pid?: unknown; host?: unknown } | null;
    if (
      !owner ||
      typeof owner.id !== 'string' ||
      !lockId.test(owner.id) ||
      typeof owner.pid !== 'number' ||
      !Number.isSafeInteger(owner.pid) ||
      owner.pid <= 0 ||
      owner.pid > 0x7fffffff ||
      (owner.host !== hostname() && !(allowLegacy && owner.host === undefined)) ||
      !processIsGone(owner.pid) ||
      (await readFile(marker, 'utf8')) !== raw
    )
      return false;

    // The nonempty destination stays in place. A concurrent recovery of this same
    // owner cannot rename a newly acquired lock over it, even if its check ran first.
    const recovered = join(root, `${recoveredPrefix}${owner.id}`);
    await rename(directory, recovered);
    await removeDescriptors(recovered);
    return true;
  } catch {
    return false;
  }
}

export async function acquireLock(root: string, allowLegacy = false) {
  const directory = join(root, LOCK_NAME);
  const marker = join(directory, ownerFile);
  const id = randomUUID();
  const owner = JSON.stringify({
    id,
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
  });
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(directory, { mode: 0o700 });
      break;
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
      if (attempt === 0 && (await recoverLock(root, directory, allowLegacy))) continue;
      throw new Error('Data directory is locked. See the README for lock recovery.', {
        cause: error,
      });
    }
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
    await removeDescriptors(released);
    await unlink(join(released, ownerFile));
    await rmdir(released);
  };
}
