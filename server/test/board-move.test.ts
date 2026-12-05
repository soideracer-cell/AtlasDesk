import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardMoveRequest } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { demoNodeId, temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { BoardLibrary } from '../src/storage/board-library.js';
import { BoardStore } from '../src/storage/board-store.js';

it('keeps both boards when either version changed after staging and permanently settles an explicit keep-as-copy', async () => {
  const folder = await temporaryBoard();
  let source: BoardStore | undefined;
  let library: BoardLibrary | undefined;
  try {
    source = await BoardStore.open(folder.root);
    const origin = source.read().boardId;
    library = new BoardLibrary(folder.root, origin, async (directory) => {
      const store = await BoardStore.open(directory);
      return {
        store,
        close: () => store.close(),
        agentSetup: {
          name: 'atlasdesk-test',
          command: 'node',
          args: ['mcp', '--data-dir', directory],
          fileImportEnabled: false,
        },
      };
    });
    const { id: targetId } = await library.create('目标画布');
    const target = (await library.open(targetId)).store;
    const move: BoardMoveRequest = {
      operationId: randomUUID(),
      targetBoardId: targetId,
      targetZoneId: null,
      sourceRevision: 0,
      targetRevision: 0,
      savedOnly: false,
      sourceLayout: 'keep',
      nodeIds: [demoNodeId],
    };
    const mappings = await library.reserveCopy(origin, move);
    const sourcePath = join(folder.root, 'board.json');
    const original = await readFile(sourcePath);
    await expect(source.finishMove(target, move, mappings, 'move')).rejects.toMatchObject({
      code: 'MOVE_TARGET_NOT_SAVED',
    });
    expect(await readFile(sourcePath)).toEqual(original);

    await target.copyCards(source, move, mappings);
    const changedTarget = mappings[0]!.targetNodeId;
    await target.updateMarkdown(changedTarget, { markdown: '# 目标已有编辑', expectedRevision: 1 });
    await expect(source.finishMove(target, move, mappings, 'move')).rejects.toMatchObject({
      code: 'MOVE_TARGET_CHANGED',
    });
    expect(await readFile(sourcePath)).toEqual(original);
    expect((await target.readMarkdown(changedTarget)).markdown).toBe('# 目标已有编辑');
    expect(await source.finishMove(target, move, mappings, 'copy')).toMatchObject({
      outcome: 'copied',
    });
    expect(await source.finishMove(target, move, mappings, 'move')).toMatchObject({
      outcome: 'copied',
    });
    expect(source.read().nodes.some(({ id }) => id === demoNodeId)).toBe(true);

    const next = { ...move, operationId: randomUUID(), sourceRevision: 1, targetRevision: 2 };
    const nextMappings = await library.reserveCopy(origin, next);
    await target.copyCards(source, next, nextMappings);
    await source.updateMarkdown(demoNodeId, { markdown: '# 源已有编辑', expectedRevision: 1 });
    await expect(source.finishMove(target, next, nextMappings, 'move')).rejects.toMatchObject({
      code: 'MOVE_SOURCE_CHANGED',
    });
    expect((await source.readMarkdown(demoNodeId)).markdown).toBe('# 源已有编辑');
    expect(target.read().nodes).toHaveLength(2);
    expect(target.read().copyReceipts).toHaveLength(2);
  } finally {
    await library?.close();
    await source?.close();
    await folder.dispose();
  }
});
