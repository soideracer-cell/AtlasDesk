import { lstat, mkdir, readFile } from 'node:fs/promises';
import { Id } from '@atlasdesk/shared';
import { z } from 'zod';
import { BACKUP_SETTINGS, type BackupSource } from './storage/backup-files.js';
import { BackupRepository, BackupSettings, offlineCapture } from './storage/backups.js';
import { inspectStoredBoard } from './storage/board-store.js';
import { scanDataHealth } from './storage/data-health.js';
import { atomicWrite, diskOperations } from './storage/atomic-write.js';
import { checkedFile, hasCode } from './storage/paths.js';

export const backupOptions = {
  'backup-root': { type: 'string' },
  'backup-now': { type: 'boolean' },
  'backup-incremental': { type: 'boolean' },
  'data-health': { type: 'boolean' },
  'backup-before-upgrade': { type: 'boolean' },
  'list-backups': { type: 'boolean' },
  'verify-backup': { type: 'string' },
  'restore-backup': { type: 'string' },
  'restore-to': { type: 'string' },
} as const;
type BackupOptions = {
  [K in keyof typeof backupOptions]?: (typeof backupOptions)[K]['type'] extends 'string'
    ? string
    : boolean;
};

export async function readBackupSettings(root?: string) {
  if (root) {
    const path = await checkedFile(root, root, BACKUP_SETTINGS).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
    if (path) {
      if ((await lstat(path)).size > 4096)
        throw new Error('Backup settings exceed their size limit');
      return BackupSettings.parse(
        JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')),
      );
    }
  }
  return BackupSettings.parse({});
}

export async function runBackupCommand(
  values: BackupOptions,
  repo: BackupRepository,
  programVersion: string,
  source?: BackupSource,
  destination?: string,
) {
  const commands = [
    values['backup-now'],
    values['backup-incremental'],
    values['data-health'],
    values['backup-before-upgrade'],
    values['list-backups'],
    values['verify-backup'],
    values['restore-backup'],
  ].filter(Boolean).length;
  if (commands > 1 || Boolean(values['restore-backup']) !== Boolean(destination))
    throw new Error(
      'Choose one backup command. Restore requires --restore-backup and --restore-to.',
    );
  if (!commands) return false;
  if (values['data-health']) {
    if (!source) throw new Error('Inspecting data health requires --data-dir.');
    console.log(JSON.stringify(await scanDataHealth(source, repo), null, 2));
  } else if (values['list-backups']) console.log(JSON.stringify(await repo.list(), null, 2));
  else if (values['verify-backup'])
    console.log(JSON.stringify(await repo.verify(Id.parse(values['verify-backup']))));
  else if (values['restore-backup'] && destination)
    console.log(
      JSON.stringify(await repo.restore(Id.parse(values['restore-backup']), destination, source)),
    );
  else {
    if (!source) throw new Error('Creating a recovery point requires --data-dir.');
    const result = await offlineCapture(source, async () => {
      const board = await inspectStoredBoard(source.board);
      return repo.create(
        source,
        board.boardId,
        programVersion,
        values['backup-before-upgrade'] ? 'upgrade' : 'manual',
        values['backup-incremental'] ? true : undefined,
      );
    });
    console.log(JSON.stringify(result));
  }
  return true;
}

const versionSchema = z.strictObject({ version: z.string().min(1).max(64) });

export async function prepareUpgrade(
  source: BackupSource,
  repo: BackupRepository,
  version: string,
  boardId: string,
) {
  const filename = `version-${boardId}.json`;
  const previous = await checkedFile(repo.root, repo.root, filename)
    .then(async (path) => {
      if ((await lstat(path)).size > 1024) throw new Error('Invalid backup version marker');
      return versionSchema.parse(JSON.parse(await readFile(path, 'utf8'))).version;
    })
    .catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) throw error;
    });
  if (previous === version) return;
  await offlineCapture(source, () => repo.create(source, boardId, version, 'upgrade'), true);
}

export async function markVersion(repo: BackupRepository, id: string, version: string) {
  await mkdir(repo.root, { recursive: true, mode: 0o700 });
  const path = await checkedFile(repo.root, repo.root, `version-${Id.parse(id)}.json`, true);
  await atomicWrite(path, JSON.stringify({ version }), diskOperations);
}

export function scheduleBackups(
  repo: BackupRepository,
  boardId: string,
  intervalHours: number,
  create: () => Promise<unknown>,
  onError: (error: unknown) => void,
) {
  let active: Promise<unknown> | undefined;
  const interval = intervalHours * 60 * 60 * 1000;
  function tick() {
    if (active) return;
    active = (async () => {
      const newest = (await repo.list()).find((point) => point.boardId === boardId);
      if (!newest || Date.now() - Date.parse(newest.createdAt) >= interval) await create();
    })()
      .catch(onError)
      .finally(() => {
        active = undefined;
      });
  }
  const timer = setInterval(tick, Math.min(interval, 60 * 60 * 1000));
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    await active;
  };
}

export const serverVersion = z
  .object({ version: versionSchema.shape.version })
  .parse(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))).version;
