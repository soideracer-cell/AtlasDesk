import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState, type BoardMoveRequest } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { demoNodeId, temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { diskOperations } from '../src/storage/atomic-write.js';
import { BoardStore } from '../src/storage/board-store.js';

const stateAt = async (path: string) => BoardState.parse(JSON.parse(await readFile(path, 'utf8')));

it.each([false, true])(
  'resumes target cleanup after restoring the source (target edited during the interruption: %s)',
  async (edited) => {
    const sourceFolder = await temporaryBoard();
    const targetFolder = await temporaryBoard(false);
    const sourcePath = join(sourceFolder.root, 'board.json');
    let source: BoardStore | undefined;
    let target: BoardStore | undefined;
    let interrupted = false;
    let sourceWhenTargetFailed: BoardState | undefined;
    try {
      source = await BoardStore.open(sourceFolder.root);
      target = await BoardStore.open(targetFolder.root, {
        init: true,
        disk: {
          ...diskOperations,
          rename: async (from, to) => {
            if (interrupted && to === join(targetFolder.root, 'board.json')) {
              sourceWhenTargetFailed = await stateAt(sourcePath);
              throw Object.assign(new Error('Target write interrupted'), { code: 'EIO' });
            }
            await diskOperations.rename(from, to);
          },
        },
      });
      const original = source.read().nodes.find(({ id }) => id === demoNodeId)!;
      const originalMarkdown = await source.readMarkdown(demoNodeId);
      const request: BoardMoveRequest = {
        operationId: randomUUID(),
        targetBoardId: target.read().boardId,
        targetZoneId: null,
        sourceRevision: 0,
        targetRevision: 0,
        savedOnly: false,
        sourceLayout: 'keep',
        nodeIds: [demoNodeId],
      };
      const mappings = [{ sourceNodeId: demoNodeId, targetNodeId: randomUUID() }];
      await target.copyCards(source, request, mappings);
      await source.finishMove(target, request, mappings, 'move');
      interrupted = true;
      const targetBefore = await readFile(join(targetFolder.root, 'board.json'));
      await expect(source.undoTransfer(target, request, mappings)).rejects.toMatchObject({
        code: 'STORAGE_UNAVAILABLE',
      });
      expect(sourceWhenTargetFailed?.nodes).toContainEqual(
        expect.objectContaining({ ...original, managed: expect.anything() }),
      );
      expect(await source.readMarkdown(demoNodeId)).toEqual(originalMarkdown);
      expect(sourceWhenTargetFailed?.undoReceipts).toEqual([
        expect.objectContaining({ operationId: request.operationId, phase: 'restored' }),
      ]);
      expect(await readFile(join(targetFolder.root, 'board.json'))).toEqual(targetBefore);
      await source.close();
      await target.close();
      source = await BoardStore.open(sourceFolder.root);
      target = await BoardStore.open(targetFolder.root);
      if (edited) {
        const targetId = mappings[0]!.targetNodeId;
        await target.updateMarkdown(targetId, {
          markdown: '# 中断期间修改了目标副本',
          expectedRevision: target.read().revision,
        });
        await expect(source.undoTransfer(target, request, mappings)).rejects.toMatchObject({
          code: 'UNDO_CONFLICT',
        });
        expect(source.read()).toEqual(sourceWhenTargetFailed);
        expect((await target.readMarkdown(targetId)).markdown).toBe('# 中断期间修改了目标副本');
        return;
      }
      await expect(source.undoTransfer(target, request, mappings)).resolves.toMatchObject({
        kind: 'move',
      });
      expect(source.read()).toEqual(sourceWhenTargetFailed);
      expect(target.read().nodes).toHaveLength(0);
      expect(target.read().undoReceipts).toEqual([
        expect.objectContaining({ operationId: request.operationId, phase: 'done' }),
      ]);
      const finished = target.read();
      await source.undoTransfer(target, request, mappings);
      expect(target.read()).toEqual(finished);
    } finally {
      await source?.close();
      await target?.close();
      await sourceFolder.dispose();
      await targetFolder.dispose();
    }
  },
);

it.each([true, false])(
  'checks older moves against the available board backups (matching source backup: %s)',
  async (matches) => {
    const sourceFolder = await temporaryBoard();
    const targetFolder = await temporaryBoard(false);
    const sourcePath = join(sourceFolder.root, 'board.json');
    const targetPath = join(targetFolder.root, 'board.json');
    let source: BoardStore | undefined;
    let target: BoardStore | undefined;
    try {
      source = await BoardStore.open(sourceFolder.root);
      target = await BoardStore.open(targetFolder.root, { init: true });
      const original = source.read().nodes.find(({ id }) => id === demoNodeId)!;
      const request: BoardMoveRequest = {
        operationId: randomUUID(),
        targetBoardId: target.read().boardId,
        targetZoneId: null,
        sourceRevision: 0,
        targetRevision: 0,
        savedOnly: false,
        sourceLayout: 'keep',
        nodeIds: [demoNodeId],
      };
      const mappings = [{ sourceNodeId: demoNodeId, targetNodeId: randomUUID() }];
      const { revision } = await target.copyCards(source, request, mappings);
      const sourceMoved = await source.finishMove(target, request, mappings, 'move');
      const copied = target.read().nodes[0];
      if (copied?.kind !== 'markdown') throw new Error('Missing copied Markdown');
      const bytes = await readFile(await target.managedPath(copied.id));
      const legacyCopy = { ...copied };
      delete legacyCopy.managed;
      await mkdir(join(targetFolder.root, 'notes'));
      await writeFile(join(targetFolder.root, 'notes', `${copied.contentId}.md`), bytes);
      await source.close();
      await target.close();
      const load = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as BoardState;
      const legacySource = await load(join(sourceFolder.root, 'board-before-managed-notes.json'));
      await writeFile(join(sourceFolder.root, 'board.json.bak'), JSON.stringify(legacySource));
      const beforeSource = JSON.stringify({
        ...(await load(sourcePath)),
        schemaVersion: 7,
        nodes: legacySource.nodes.filter(({ id }) => id !== demoNodeId),
        moveReceipts: [
          { operationId: request.operationId, revision: sourceMoved.revision, outcome: 'moved' },
        ],
      });
      const beforeTarget = JSON.stringify({
        ...(await load(targetPath)),
        schemaVersion: 6,
        nodes: [legacyCopy],
        copyReceipts: [{ operationId: request.operationId, revision }],
      });
      await writeFile(sourcePath, beforeSource);
      await writeFile(targetPath, beforeTarget);
      if (!matches) await writeFile(join(sourceFolder.root, 'board.json.bak'), beforeSource);
      source = await BoardStore.open(sourceFolder.root);
      target = await BoardStore.open(targetFolder.root);
      const reopened = await readFile(sourcePath, 'utf8');
      const reopenedTarget = await readFile(targetPath, 'utf8');
      if (matches) {
        await expect(source.undoTransfer(target, request, mappings)).resolves.toMatchObject({
          kind: 'move',
        });
        expect(source.read().nodes).toContainEqual(
          expect.objectContaining({ ...original, managed: expect.anything() }),
        );
        expect(await readFile(await source.managedPath(demoNodeId))).toEqual(bytes);
        expect(target.read().nodes).toHaveLength(0);
      } else {
        await expect(source.undoTransfer(target, request, mappings)).rejects.toMatchObject({
          code: 'UNDO_UNAVAILABLE',
        });
        expect(await readFile(sourcePath, 'utf8')).toBe(reopened);
        expect(await readFile(targetPath, 'utf8')).toBe(reopenedTarget);
      }
    } finally {
      await source?.close();
      await target?.close();
      await sourceFolder.dispose();
      await targetFolder.dispose();
    }
  },
);
