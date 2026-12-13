import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ZONES, type BoardMoveRequest } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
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

it.each(['single', 'batch', 'zone'] as const)(
  'protects offline page copies during a %s transfer, retry, restart and undo',
  async (scope) => {
    const folder = await temporaryBoard();
    const other = await temporaryBoard(false);
    let source = await BoardStore.open(folder.root);
    let target = await BoardStore.open(other.root, { init: true });
    const id = randomUUID();
    const url = 'https://example.com/offline';
    const zone = { id: randomUUID(), title: 'Archive', x: 500, y: 500, width: 940, height: 550 };
    const savedAt = '2026-12-13T00:00:00Z';
    try {
      await source.createLink({ id, url, expectedRevision: 0, x: 50, y: 400 });
      if (scope === 'zone') {
        await source.arrange({
          expectedRevision: 1,
          zoneOps: [{ op: 'upsert', zone }],
          moves: [
            { nodeId: id, zoneId: zone.id, x: 560, y: 565 },
            { nodeId: demoNodeId, zoneId: zone.id, x: 960, y: 565 },
          ],
        });
      }
      const { boardId: targetBoardId } = target.read();
      const move: BoardMoveRequest = {
        operationId: randomUUID(),
        targetBoardId,
        targetZoneId: null,
        ...(scope === 'zone' && { sourceZoneId: zone.id }),
        sourceRevision: source.read().revision,
        targetRevision: 0,
        savedOnly: false,
        sourceLayout: 'keep',
        nodeIds: scope === 'single' ? [id] : [id, demoNodeId],
      };
      const mappings = move.nodeIds.map((sourceNodeId) => ({
        sourceNodeId,
        targetNodeId: randomUUID(),
      }));
      const targetId = mappings[0]!.targetNodeId;
      await target.previewMove(source, move);
      // A legacy/staged move can already have committed its target. A page save doesn't bump
      // the board revision, so checking only revisions at finish is insufficient.
      await target.copyCards(source, move, mappings);
      const article = { text: 'Offline content', url, savedAt };
      const screenshot = { ext: 'png' as const, data: fixturePng.toString('base64'), url, savedAt };
      const saved =
        scope === 'batch'
          ? await source.updatePageCopy(
              id,
              {
                action: 'upload',
                data: screenshot.data,
                version: null,
                expectedRevision: move.sourceRevision,
              },
              url,
              { screenshot },
            )
          : await source.updatePageCopy(
              id,
              { action: 'capture', version: null, expectedRevision: move.sourceRevision },
              url,
              { article },
            );
      expect(source.read().revision).toBe(move.sourceRevision);
      const initial = source.read();
      expect(await target.pageCopy(targetId)).toEqual({ source: url, version: null });
      const state = { code: 'MOVE_PAGE_COPY_BLOCKED' };
      await source.close();
      await target.close();
      source = await BoardStore.open(folder.root);
      target = await BoardStore.open(other.root);
      await expect(source.finishMove(target, move, mappings, 'move')).rejects.toMatchObject(state);
      expect(source.read()).toEqual(initial);
      expect(await source.pageCopy(id)).toEqual(saved);
      await expect(target.previewMove(source, move)).rejects.toMatchObject(state);
      await expect(
        target.copyCards(
          source,
          { ...move, targetRevision: 1, operationId: randomUUID() },
          mappings,
        ),
      ).rejects.toMatchObject(state);
      // If the archived JSON is damaged, don't silently treat it as absence.
      const pagePath = join(folder.root, 'page-copies', id + '.json');
      const original = await readFile(pagePath);
      if (scope === 'single') {
        await writeFile(pagePath, '{broken');
        await expect(source.finishMove(target, move, mappings, 'move')).rejects.toMatchObject(
          state,
        );
        expect(await readFile(pagePath, 'utf8')).toBe('{broken');
        await writeFile(pagePath, original);
      }
      const kept = await source.finishMove(target, move, mappings, 'copy');
      expect(kept.outcome).toBe('copied');
      const targetSaved = await target.updatePageCopy(
        targetId,
        { action: 'capture', version: null, expectedRevision: 1 },
        url,
        { article },
      );
      await expect(source.undoTransfer(target, move, mappings)).rejects.toMatchObject({
        code: 'UNDO_CONFLICT',
      });
      expect(await target.pageCopy(targetId)).toEqual(targetSaved);
      await target.updatePageCopy(
        targetId,
        { action: 'remove', part: 'article', version: targetSaved.version, expectedRevision: 1 },
        url,
        {},
      );
      await source.undoTransfer(target, move, mappings);
      expect(await source.pageCopy(id)).toEqual(saved);
      expect(target.read().nodes).toHaveLength(0);
      await expect(
        readFile(join(other.root, 'page-copies', targetId + '.json')),
      ).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(pagePath)).toEqual(original);
    } finally {
      await source.close();
      await target.close();
      await folder.dispose();
      await other.dispose();
    }
  },
);
