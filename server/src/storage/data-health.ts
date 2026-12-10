import { readFile } from 'node:fs/promises';
import {
  CanvasNode,
  Id,
  MAX_BOARD_BYTES,
  MAX_HEALTH_ISSUES,
  MAX_NODES,
  isManagedFile,
  type DataHealthReport,
} from '@atlasdesk/shared';
import { z } from 'zod';
import {
  backupFileInfo,
  captureInventory,
  type BackupSource,
  type SourceEntry,
} from './backup-files.js';
import type { BackupRepository } from './backups.js';
import { nodeReferences, readBoardManifest } from './board-manifest.js';
import { BoardRecovery } from './board-recovery.js';
import { diskOperations } from './atomic-write.js';

const TransferArchive = z.object({ nodes: z.array(CanvasNode).max(MAX_NODES) });
type Issue = DataHealthReport['issues'][number];

export async function scanDataHealth(
  source: BackupSource,
  repo: BackupRepository,
): Promise<DataHealthReport> {
  const issues: Issue[] = [];
  const reported = new Set<string>();
  const areas = {
    board: { area: 'board' as const, bytes: 0, files: 0 },
    inbox: { area: 'inbox' as const, bytes: 0, files: 0 },
    settings: { area: 'settings' as const, bytes: 0, files: 0 },
  };
  const issue = (kind: Issue['kind'], path: string, nodeId?: string) => {
    const label = `${kind}\0${path}`;
    if (reported.has(label)) return;
    reported.add(label);
    if (issues.length < MAX_HEALTH_ISSUES) issues.push({ kind, path, ...(nodeId && { nodeId }) });
  };
  const inventory = await captureInventory(source, (path) => issue('unsafe-path', path));
  const files = new Map<string, SourceEntry>();
  const filesPerBoard = new Map<string, SourceEntry[]>();
  const directories = new Set<string>();
  const boards = new Map([['Board', source.board]]);
  for (const entry of inventory) {
    if (entry.info.isDirectory()) directories.add(entry.path);
    if (entry.info.isFile()) {
      files.set(entry.path, entry);
      const area = entry.path.startsWith('Board/')
        ? areas.board
        : entry.path.startsWith('Inbox/')
          ? areas.inbox
          : areas.settings;
      area.bytes += Number(entry.info.size);
      area.files++;
      if (area === areas.board) {
        const prefix = entry.path.startsWith('Board/boards/')
          ? entry.path.split('/', 3).join('/')
          : 'Board';
        const entries = filesPerBoard.get(prefix) ?? [];
        entries.push(entry);
        filesPerBoard.set(prefix, entries);
      }
    }
    if (!/^Board\/boards\/[^/]+$/.test(entry.path)) continue;
    if (entry.info.isDirectory()) boards.set(entry.path, entry.absolute);
    else issue('corrupt-manifest', entry.path);
  }

  async function readManifest(path: string, required: boolean) {
    const entry = files.get(path);
    if (!entry) {
      if (required) issue('missing-reference', path);
      return;
    }
    try {
      await backupFileInfo(entry.absolute, entry.path);
      return await readBoardManifest(entry.absolute);
    } catch {
      issue('corrupt-manifest', path);
    }
  }

  let defaultId: string | undefined;
  for (const [prefix, root] of boards) {
    const manifest = `${prefix}/board.json`;
    const board = await readManifest(manifest, true);
    if (!board) continue;
    if (prefix === 'Board') defaultId = board.boardId;
    else if (prefix.split('/').at(-1) !== board.boardId) {
      issue('corrupt-manifest', manifest);
      continue;
    }
    const references = new Set<string>();
    const boardFiles = filesPerBoard.get(prefix) ?? [];
    const pending = boardFiles
      .map(({ path }) => path)
      .filter(
        (path) =>
          path === `${prefix}/recovery/pending.json` ||
          (path.startsWith(`${prefix}/file-operations/`) && path.endsWith('.json')),
      );
    for (const path of pending) issue('pending-operation', path);
    let complete = pending.length === 0;
    const reference = (node: CanvasNode, inspect: boolean) => {
      for (const { paths } of nodeReferences(node)) {
        const candidates = paths.map((path) => `${prefix}/${path}`);
        for (const path of candidates) references.add(path);
        if (inspect && !candidates.some((path) => files.has(path)))
          issue('missing-reference', candidates[0]!, node.id);
      }
    };
    if (!directories.has(`${prefix}/assets`)) issue('missing-reference', `${prefix}/assets`);
    for (const node of board.nodes) reference(node, complete);
    for (const name of ['board.json.bak', 'board-before-managed-notes.json']) {
      const path = `${prefix}/${name}`;
      if (!files.has(path)) continue;
      const history = await readManifest(path, false);
      if (!history || history.boardId !== board.boardId) {
        issue('corrupt-manifest', path);
        complete = false;
      } else for (const node of history.nodes) reference(node, false);
    }
    try {
      for (const { node, hasManagedFile } of await new BoardRecovery(
        root,
        diskOperations,
      ).records()) {
        if (!isManagedFile(node)) reference(node, pending.length === 0);
        if (hasManagedFile && pending.length === 0) {
          const path = `${prefix}/recovery/card-${node.id}.bin`;
          if (!files.has(path)) issue('missing-reference', path, node.id);
        }
      }
    } catch {
      issue('corrupt-manifest', `${prefix}/recovery`);
      complete = false;
    }
    for (const entry of boardFiles) {
      if (!entry.path.startsWith(`${prefix}/transfer-undo/`) || !entry.path.endsWith('.json'))
        continue;
      try {
        const name = entry.path.split('/').at(-1)!;
        Id.parse(name.slice(0, -5));
        const inspected = await backupFileInfo(entry.absolute, entry.path);
        if (inspected.info.size > MAX_BOARD_BYTES)
          throw new Error('Transfer archive exceeds its limit');
        const archive = TransferArchive.parse(JSON.parse(await readFile(entry.absolute, 'utf8')));
        for (const node of archive.nodes) reference(node, false);
      } catch {
        issue('corrupt-manifest', entry.path);
        complete = false;
      }
    }
    if (!complete) continue;
    for (const { path } of boardFiles) {
      const relative = path.slice(prefix.length + 1);
      if (
        /^(?:(?:assets|notes)\/[^/]+|files\/[^/]+\/[^/]+)$/.test(relative) &&
        !references.has(path)
      )
        issue('orphan-file', path);
    }
  }

  const status = await repo.status(defaultId).catch(() => {
    issue('unsafe-path', 'backups');
    return { points: 0, bytes: 0, latest: null, invalid: [], missing: [] };
  });
  for (const id of status.invalid) issue('corrupt-manifest', `backups/${id}/manifest.json`);
  for (const path of status.missing) issue('missing-backup-object', `backups/${path}`);
  return {
    scannedAt: new Date().toISOString(),
    areas: Object.values(areas),
    backups: {
      points: status.points,
      bytes: status.bytes,
      latest: status.latest && {
        id: status.latest.id,
        createdAt: status.latest.createdAt,
        mode: status.latest.mode ?? 'full',
      },
    },
    totalIssues: reported.size,
    issues,
  };
}
