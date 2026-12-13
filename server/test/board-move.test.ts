import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ZONES, type BoardMoveRequest } from '@atlasdesk/shared';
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

it('guards whole-zone membership, locks, grouping, staging and undo against later edits', async () => {
  const folder = await temporaryBoard();
  const other = await temporaryBoard(false);
  const source = await BoardStore.open(folder.root);
  const target = await BoardStore.open(other.root, { init: true });
  try {
    const zone = { id: randomUUID(), title: '来源', x: 0, y: 0, width: 900, height: 500 };
    const peer = { ...zone, id: randomUUID(), x: 1000 };
    const nodeIds = source.read().nodes.map((n) => n.id);
    await source.arrange({
      expectedRevision: 0,
      zoneOps: [
        { op: 'upsert', zone },
        { op: 'upsert', zone: peer },
      ],
      moves: nodeIds.map((nodeId, i) => ({ nodeId, x: 100 + 350 * i, y: 100, zoneId: zone.id })),
    });
    const move: BoardMoveRequest = {
      sourceZoneId: zone.id,
      targetZoneId: null,
      targetBoardId: target.read().boardId,
      nodeIds,
      operationId: randomUUID(),
      sourceRevision: 1,
      targetRevision: 0,
      sourceLayout: 'keep',
      savedOnly: false,
    };
    await expect(
      target.previewCopy(source, { ...move, nodeIds: [demoNodeId] }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await source.updateRegionSettings({
      kind: 'zone',
      id: zone.id,
      expectedRevision: 1,
      settings: { locked: true },
    });
    await expect(target.previewCopy(source, { ...move, sourceRevision: 2 })).rejects.toMatchObject({
      code: 'REGION_LOCKED',
    });
    await source.updateRegionSettings({
      kind: 'zone',
      id: zone.id,
      expectedRevision: 2,
      settings: {},
    });
    const group = { id: randomUUID(), title: '编组', zoneIds: [zone.id, peer.id] };
    await source.updateZoneGroups({ op: 'create', expectedRevision: 3, group });
    await expect(target.previewMove(source, { ...move, sourceRevision: 4 })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await source.updateZoneGroups({ op: 'delete', expectedRevision: 4, groupId: group.id });
    move.sourceRevision = 5;
    const mappings = nodeIds.map((sourceNodeId) => ({ sourceNodeId, targetNodeId: randomUUID() }));
    const original = source.read();
    await target.copyCards(source, move, mappings);
    await target.updateRegionSettings({
      kind: 'zone',
      id: move.operationId,
      expectedRevision: 1,
      settings: { description: '后续编辑' },
    });
    const edited = target.read();
    await expect(
      target.copyCards(source, { ...move, operationId: randomUUID() }, mappings),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    await expect(source.finishMove(target, move, mappings, 'move')).rejects.toMatchObject({
      code: 'MOVE_TARGET_CHANGED',
    });
    expect(source.read()).toEqual(original);
    await source.finishMove(target, move, mappings, 'copy');
    await expect(source.undoTransfer(target, move, mappings)).rejects.toMatchObject({
      code: 'UNDO_CONFLICT',
    });
    expect(target.read()).toEqual(edited);
    expect(source.read().zones).toEqual(original.zones);
    await target.arrange({
      expectedRevision: edited.revision,
      moves: [],
      zoneOps: Array.from({ length: MAX_ZONES - 1 }, (_, i) => ({
        op: 'upsert' as const,
        zone: { ...zone, id: randomUUID(), x: 2000 + i * 1000 },
      })),
    });
    await expect(
      target.previewCopy(source, { ...move, sourceRevision: source.read().revision }),
    ).rejects.toMatchObject({ code: 'BOARD_LIMIT_EXCEEDED' });
  } finally {
    await source.close();
    await target.close();
    await folder.dispose();
    await other.dispose();
  }
});
