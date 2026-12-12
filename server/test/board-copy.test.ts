import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BoardCopyRequest } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { demoNodeId, temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { diskOperations } from '../src/storage/atomic-write.js';
import { BoardLibrary } from '../src/storage/board-library.js';
import { BoardStore } from '../src/storage/board-store.js';

it('keeps the source on destination write failure and resumes the same copy after reopening', async () => {
  const folder = await temporaryBoard();
  let source: BoardStore | undefined;
  let library: BoardLibrary | undefined;
  let failCommit = false;
  try {
    source = await BoardStore.open(folder.root);
    const sourceId = source.read().boardId;
    function openLibrary() {
      return new BoardLibrary(folder.root, sourceId, async (directory) => {
        const store = await BoardStore.open(directory, {
          disk: {
            ...diskOperations,
            rename: async (from, to) => {
              if (failCommit && to === join(directory, 'board.json'))
                throw Object.assign(new Error('Test disk write failure'), { code: 'EIO' });
              await diskOperations.rename(from, to);
            },
          },
        });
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
    }
    library = openLibrary();
    const { id: targetId } = await library.create('目标画布');
    let target = (await library.open(targetId)).store;
    const receiptPath = join(folder.root, 'boards', targetId, 'board.json');
    const originalBoard = await readFile(join(folder.root, 'board.json'));
    const originalPath = await source.managedPath(demoNodeId);
    const originalNote = await readFile(originalPath);
    const targetBefore = await readFile(receiptPath);
    const request: BoardCopyRequest = {
      operationId: randomUUID(),
      targetBoardId: targetId,
      nodeIds: [demoNodeId],
      targetZoneId: null,
      sourceRevision: 0,
      targetRevision: 0,
      savedOnly: false,
    };
    const mappings = await library.reserveCopy(sourceId, request);
    failCommit = true;
    await expect(target.copyCards(source, request, mappings)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(await readFile(receiptPath)).toEqual(targetBefore);
    expect(await readFile(join(folder.root, 'board.json'))).toEqual(originalBoard);
    expect(await readFile(originalPath)).toEqual(originalNote);

    await library.close();
    failCommit = false;
    library = openLibrary();
    target = (await library.open(targetId)).store;
    const pending = await library.reserveCopy(sourceId, request);
    expect(pending).toEqual(mappings);
    const result = await target.copyCards(source, request, pending);
    expect(result).toMatchObject({ revision: 1, mappings });
    const copied = target.read().nodes[0];
    if (copied?.kind !== 'markdown') throw new Error('Missing copied note');
    expect(await readFile(await target.managedPath(copied.id))).toEqual(originalNote);

    await source.updateMarkdown(demoNodeId, { markdown: '# Source changed', expectedRevision: 0 });
    await library.close();
    library = openLibrary();
    target = (await library.open(targetId)).store;
    await expect(
      library.reserveCopy(sourceId, { ...request, targetRevision: 1 }),
    ).rejects.toMatchObject({ code: 'COPY_CONFLICT' });
    expect(
      await target.copyCards(source, request, await library.reserveCopy(sourceId, request)),
    ).toEqual(result);
    expect(target.read().nodes).toHaveLength(1);
    const newer = { ...request, operationId: randomUUID(), targetRevision: 1 };
    await expect(
      target.copyCards(source, newer, await library.reserveCopy(sourceId, newer)),
    ).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
    expect(target.read().revision).toBe(1);

    const savedBytes = Buffer.from('saved text');
    const file = await source.createAttachment(
      {
        id: randomUUID(),
        name: '待回存.txt',
        x: 20,
        y: 20,
        expectedRevision: 1,
      },
      savedBytes,
    );
    const working = await source.createExternalAttachmentCopy(file.node.id, {
      mode: 'edit',
      assetId: file.node.asset.id,
    });
    await writeFile(working.path, 'private work in progress');
    const editing = {
      ...newer,
      operationId: randomUUID(),
      nodeIds: [file.node.id],
      sourceRevision: file.revision,
    };
    expect(await target.previewCopy(source, editing)).toMatchObject({ pendingEdits: true });
    await expect(
      target.copyCards(source, editing, await library.reserveCopy(sourceId, editing)),
    ).rejects.toMatchObject({ code: 'COPY_EDITS_PENDING' });
    const savedOnly = { ...editing, operationId: randomUUID(), savedOnly: true };
    const copiedFile = await target.copyCards(
      source,
      savedOnly,
      await library.reserveCopy(sourceId, savedOnly),
    );
    const exported = await target.exportNode(copiedFile.mappings[0]!.targetNodeId);
    expect(await readFile(exported.path)).toEqual(savedBytes);
    expect(await readFile(working.path, 'utf8')).toBe('private work in progress');

    const zone = { id: randomUUID(), title: '资料区', x: 3000, y: 0, width: 800, height: 700 };
    const added = await target.arrange({
      expectedRevision: target.read().revision,
      zoneOps: [{ op: 'upsert', zone }],
      moves: [],
    });
    const settings = { collapsed: true, description: '分区说明' };
    const configured = await target.updateRegionSettings({
      expectedRevision: added.revision,
      kind: 'zone',
      id: zone.id,
      settings,
    });
    const intoZone = { ...editing, targetZoneId: zone.id };
    expect((await target.previewCopy(source, intoZone)).targetZone).toEqual(zone);
    await target.updateRegionSettings({
      expectedRevision: configured.revision,
      kind: 'zone',
      id: zone.id,
      settings: { ...settings, locked: true },
    });
    await expect(target.previewCopy(source, intoZone)).rejects.toMatchObject({
      code: 'REGION_LOCKED',
    });
  } finally {
    await library?.close();
    await source?.close();
    await folder.dispose();
  }
});
