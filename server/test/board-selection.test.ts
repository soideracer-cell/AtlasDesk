import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { SELECTION_PATH } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { buildApp } from '../src/app.js';
import { diskOperations } from '../src/storage/atomic-write.js';
import { BoardStore } from '../src/storage/board-store.js';

it('passes only the selected files to the system opener and reports an individual failure', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const nodeIds = [randomUUID(), randomUUID()];
    for (const [index, id] of nodeIds.entries()) {
      await store.createAttachment(
        { id, expectedRevision: index, name: `资料 ${index + 1}.txt`, x: 0, y: 0 },
        Buffer.from(`测试内容 ${index + 1}`),
      );
    }
    const attempts: string[] = [];
    const host = '127.0.0.1:47325';
    const app = buildApp({
      allowedHosts: [host],
      store,
      uiToken: 'selection-test',
      openAttachment: async (path, format) => {
        expect(format).toBe('txt');
        expect(await readFile(path, 'utf8')).toBe(`测试内容 ${attempts.length + 1}`);
        attempts.push(basename(path));
        if (attempts.length === 2) throw new Error('Simulated application failure');
      },
    });
    try {
      const request = (expectedRevision: number) =>
        app.inject({
          method: 'POST',
          url: `${SELECTION_PATH}/open`,
          headers: { host, authorization: 'Bearer selection-test' },
          payload: { expectedRevision, nodeIds },
        });
      expect((await request(1)).statusCode).toBe(409);
      expect(attempts).toEqual([]);
      expect((await request(2)).json()).toEqual({ opened: 1, failed: [nodeIds[1]] });
      expect(attempts).toEqual(['资料 1.txt', '资料 2.txt']);
      expect(store.read().revision).toBe(2);
    } finally {
      await app.close();
    }
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});

it('commits, reopens, and reverses a selection as one operation, including managed files', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const initial = store.read();
    const nodeIds = initial.nodes.map(({ id }) => id);
    const sourceBytes = await Promise.all(
      nodeIds.map(async (id) => readFile(await store!.managedPath(id))),
    );
    const host = '127.0.0.1:47325';
    const app = buildApp({ allowedHosts: [host], store, uiToken: 'selection-test' });
    try {
      const send = (payload: unknown, url = SELECTION_PATH) =>
        app.inject({
          method: 'POST',
          url,
          payload: payload as object,
          headers: {
            host,
            authorization: 'Bearer selection-test',
          },
        });
      const unknown = await send({
        expectedRevision: 0,
        nodeIds: [...nodeIds, randomUUID()],
        action: 'delete',
      });
      expect(unknown.statusCode).toBe(404);
      const duplicate = await send({
        expectedRevision: 0,
        nodeIds: [nodeIds[0], nodeIds[0]],
        action: 'copy',
      });
      expect(duplicate.statusCode).toBe(422);
      expect(store.read()).toBe(initial);
      const exported = await send({ expectedRevision: 0, nodeIds }, `${SELECTION_PATH}/export`);
      expect(exported.statusCode).toBe(200);
      const { directory, count } = exported.json<{ directory: string; count: number }>();
      expect(count).toBe(nodeIds.length);
      const paths = await readdir(join(fixture.root, directory));
      const contents = await Promise.all(
        paths.map((path) => readFile(join(fixture.root, directory, path))),
      );
      expect(contents).toEqual(expect.arrayContaining(sourceBytes));
      expect((await send({ expectedRevision: 0, nodeIds, action: 'copy' })).json()).toEqual({
        revision: 1,
        changed: true,
      });
      expect(store.operationHistory()).toMatchObject([
        { kind: 'copy-cards', nodes: nodeIds.length },
      ]);
      const copyIds = store
        .read()
        .nodes.slice(nodeIds.length)
        .map(({ id }) => id);
      expect(
        await Promise.all(copyIds.map(async (id) => readFile(await store!.managedPath(id)))),
      ).toEqual(sourceBytes);
      await store.applyHistory({ action: 'undo', expectedRevision: 1 });
      expect(store.read().nodes).toEqual(initial.nodes);
      await store.applyHistory({ action: 'redo', expectedRevision: 2 });
      expect(
        store
          .read()
          .nodes.slice(nodeIds.length)
          .map(({ id }) => id),
      ).toEqual(copyIds);
      expect((await send({ expectedRevision: 3, nodeIds, action: 'delete' })).json()).toEqual({
        revision: 4,
        changed: true,
      });
      expect(store.operationHistory()[0]).toMatchObject({
        kind: 'delete-cards',
        nodes: nodeIds.length,
      });
    } finally {
      await app.close();
    }
    await store.close();
    store = await BoardStore.open(fixture.root);
    expect((await store.listTrash(0)).total).toBe(nodeIds.length);
    await store.applyHistory({ action: 'undo', expectedRevision: 4 });
    expect(store.read().nodes.slice(0, nodeIds.length)).toEqual(initial.nodes);
    expect(
      await Promise.all(nodeIds.map(async (id) => readFile(await store!.managedPath(id)))),
    ).toEqual(sourceBytes);
    expect((await store.listTrash(0)).total).toBe(0);
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});

it('rolls back all managed files and keeps the same revision when staging a batch fails midway', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  let failure: 'delete' | 'copy' | undefined;
  let placements = 0;
  try {
    store = await BoardStore.open(fixture.root, {
      disk: {
        ...diskOperations,
        rename: async (from, to) => {
          const placing =
            failure === 'delete'
              ? /[\\/]recovery[\\/]card-.*\.bin$/.test(to)
              : failure === 'copy' &&
                /[\\/]incoming[\\/].*\.tmp$/.test(from) &&
                /[\\/]files[\\/]/.test(to);
          if (placing && ++placements === 2)
            throw Object.assign(new Error('Simulated I/O error'), { code: 'EIO' });
          return diskOperations.rename(from, to);
        },
      },
    });
    const before = store.read();
    const nodeIds = before.nodes.map(({ id }) => id);
    expect(nodeIds).toHaveLength(2);
    const paths = await Promise.all(nodeIds.map((id) => store!.managedPath(id)));
    const contents = await Promise.all(paths.map((path) => readFile(path)));
    const directories = await readdir(join(fixture.root, 'files'));
    for (const action of ['delete', 'copy'] as const) {
      placements = 0;
      failure = action;
      await expect(
        store.mutateSelection({ action, expectedRevision: before.revision, nodeIds }),
      ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(placements).toBe(2);
      expect(store.read()).toBe(before);
      expect(await Promise.all(paths.map((path) => readFile(path)))).toEqual(contents);
      expect((await store.listTrash(0)).total).toBe(0);
      expect(store.operationHistory()).toEqual([]);
      expect(await readdir(join(fixture.root, 'recovery'))).toEqual([]);
      expect(await readdir(join(fixture.root, 'files'))).toEqual(directories);
    }
    await store.close();
    store = await BoardStore.open(fixture.root);
    expect(store.read()).toEqual(before);
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});

it('accepts one concurrent selection write and keeps no-op moves out of history', async () => {
  const fixture = await temporaryBoard();
  const store = await BoardStore.open(fixture.root);
  try {
    const before = store.read();
    const nodeIds = before.nodes.map(({ id }) => id);
    const selection = { expectedRevision: before.revision, nodeIds };
    await expect(
      store.mutateSelection({ ...selection, action: 'move', dx: 0, dy: 0 }),
    ).resolves.toEqual({ changed: false, revision: before.revision });
    expect(store.operationHistory()).toEqual([]);
    const results = await Promise.allSettled([
      store.mutateSelection({ ...selection, action: 'move', dx: -30, dy: 12 }),
      store.mutateSelection({ ...selection, action: 'delete' }),
    ]);
    expect(results).toMatchObject([
      { status: 'fulfilled', value: { changed: true, revision: before.revision + 1 } },
      { status: 'rejected', reason: { code: 'REVISION_CONFLICT' } },
    ]);
    expect(store.read().nodes).toEqual(
      before.nodes.map((card) => ({ ...card, x: card.x - 30, y: card.y + 12 })),
    );
    expect(store.operationHistory()).toHaveLength(1);
    expect((await store.listTrash(0)).total).toBe(0);
    await store.applyHistory({ expectedRevision: before.revision + 1, action: 'undo' });
    expect(store.read().nodes).toEqual(before.nodes);
  } finally {
    await store.close();
    await fixture.dispose();
  }
});

it('leaves every selected card in place when any member is locked or the destination cannot fit the batch', async () => {
  const fixture = await temporaryBoard();
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(fixture.root);
    const nodeIds = store.read().nodes.map(({ id }) => id);
    const first = store.read().nodes[0]!;
    const zone = { id: randomUUID(), title: '锁定区', x: 100, y: 100, width: 600, height: 450 };
    const small = { ...zone, id: randomUUID(), title: '小分区', x: -1000, width: 180, height: 120 };
    await store.arrange({
      expectedRevision: 0,
      zoneOps: [
        { op: 'upsert', zone },
        { op: 'upsert', zone: small },
      ],
      moves: [{ nodeId: first.id, x: first.x, y: first.y, zoneId: zone.id }],
    });
    const before = store.read();
    await expect(
      store.mutateSelection({
        action: 'join',
        zoneId: small.id,
        expectedRevision: 1,
        nodeIds,
      }),
    ).rejects.toMatchObject({ code: 'ZONE_NO_SPACE' });
    expect(store.read()).toBe(before);
    await store.updateRegionSettings({
      expectedRevision: 1,
      kind: 'zone',
      id: zone.id,
      settings: { locked: true },
    });
    const pinned = store.read();
    await expect(
      store.mutateSelection({
        action: 'join',
        zoneId: zone.id,
        expectedRevision: 2,
        nodeIds: nodeIds.slice(1),
      }),
    ).rejects.toMatchObject({ code: 'REGION_LOCKED' });
    for (const action of ['copy', 'delete', 'resize'] as const) {
      await expect(
        store.mutateSelection({ action, expectedRevision: 2, nodeIds, width: 200, height: 180 }),
      ).rejects.toMatchObject({ code: 'REGION_LOCKED' });
      expect(store.read()).toBe(pinned);
    }
  } finally {
    await store?.close();
    await fixture.dispose();
  }
});
