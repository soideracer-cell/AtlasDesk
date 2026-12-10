import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { MAX_NOTE_VERSIONS } from '@atlasdesk/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { diskOperations, type DiskOperations } from '../src/storage/atomic-write.js';
import { BoardStore } from '../src/storage/board-store.js';

let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let store: BoardStore;

beforeEach(async () => {
  folder = await temporaryBoard(false);
});
afterEach(async () => {
  await store?.close();
  await folder.dispose();
});

const name = '原始便签.md';
const original = '\ufeff# 原始版本\r\n\r\n正文 🧪\r\n';

async function initialize(disk?: DiskOperations) {
  store = await BoardStore.open(folder.root, { init: true, disk });
  const id = randomUUID();
  await store.createManagedMarkdown({
    id,
    name,
    markdown: original,
    x: -160,
    y: 200,
    expectedRevision: 0,
  });
  return { id, path: join(folder.root, 'files', id, name) };
}

async function reopen() {
  await store.close();
  store = await BoardStore.open(folder.root);
}

it('restores a note with its exact bytes and archives the version being replaced', async () => {
  const { id, path } = await initialize();
  await store.updateMarkdown(id, { expectedRevision: 1, markdown: '# 第二版', appearance: 'grid' });
  await reopen();
  const [version] = (await store.listNoteVersions(id)).items;
  expect(version).toMatchObject({ appearance: 'paper', bytes: Buffer.byteLength(original) });
  expect(version).not.toHaveProperty('markdown');
  expect((await store.readNoteVersion(id, version!.id)).markdown).toBe(original);
  await expect(store.restoreNoteVersion(id, version!.id, 1)).rejects.toMatchObject({
    code: 'REVISION_CONFLICT',
  });
  await store.restoreNoteVersion(id, version!.id, 2);
  expect(await readFile(path)).toEqual(Buffer.from(original));
  expect(store.read().nodes[0]).not.toHaveProperty('appearance');
  await reopen();
  const [replaced] = (await store.listNoteVersions(id)).items;
  expect(await store.readNoteVersion(id, replaced!.id)).toMatchObject({
    markdown: '# 第二版',
    appearance: 'grid',
  });
  await store.restoreNoteVersion(id, replaced!.id, 3);
  expect(store.read().nodes[0]).toMatchObject({ appearance: 'grid' });
  const noChange = await store.restoreNoteVersion(id, replaced!.id, 4);
  expect(noChange).toMatchObject({ changed: false, revision: 4 });
});

it('keeps the most recent note versions, reserves deleted IDs and purges archived history', async () => {
  const { id } = await initialize();
  for (let revision = 1; revision <= MAX_NOTE_VERSIONS + 1; revision++)
    await store.updateMarkdown(id, {
      expectedRevision: revision,
      markdown: `第 ${revision} 次修改`,
    });
  const { revision, items } = await store.listNoteVersions(id);
  expect(items).toHaveLength(MAX_NOTE_VERSIONS);
  expect((await store.readNoteVersion(id, items.at(-1)!.id)).markdown).toBe('第 1 次修改');
  await store.deleteNode(id, revision);
  const [record] = (await store.listTrash(0)).items;
  await expect(store.readNoteVersion(id, items[0]!.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await expect(
    store.createLink({
      id,
      url: 'https://example.test/',
      x: 0,
      y: 0,
      expectedRevision: revision + 1,
    }),
  ).rejects.toMatchObject({ code: 'ID_EXISTS' });
  await store.applyTrash(id, {
    action: 'purge',
    confirm: true,
    deletionId: record!.deletionId,
    expectedRevision: revision + 1,
  });
  await reopen();
  expect((await store.listTrash(0)).total).toBe(0);
  for (const file of [`card-${id}.json`, `card-${id}.bin`, `note-${id}.json`])
    await expect(readFile(join(folder.root, 'recovery', file))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  expect(await readFile(join(folder.root, 'operation-history.json'), 'utf8')).not.toContain(
    '次修改',
  );
});

it.each(['delete', 'restore'] as const)(
  'reconciles an interrupted %s against the published manifest',
  async (action) => {
    let replaced = '';
    let interrupt = false;
    const { id, path } = await initialize({
      ...diskOperations,
      rename: async (source, target) => {
        await diskOperations.rename(source, target);
        replaced = basename(target);
      },
      syncDirectory: (directory) =>
        interrupt && replaced === 'board.json'
          ? Promise.reject(new Error('Interrupted after replacing the manifest'))
          : diskOperations.syncDirectory(directory),
    });
    if (action === 'delete') {
      replaced = '';
      interrupt = true;
      await expect(store.deleteNode(id, 1)).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    } else {
      await store.deleteNode(id, 1);
      const [entry] = (await store.listTrash(0)).items;
      interrupt = true;
      await expect(
        store.applyTrash(id, {
          action,
          deletionId: entry!.deletionId,
          placement: 'original',
          expectedRevision: 2,
        }),
      ).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    }
    expect(store.ready).toBe(false);
    await reopen();
    const parked = join(folder.root, 'recovery', `card-${id}.bin`);
    if (action === 'delete') {
      expect(store.read().nodes).toEqual([]);
      expect((await store.listTrash(0)).items).toMatchObject([{ id }]);
      expect(await readFile(parked)).toEqual(Buffer.from(original));
      await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(store.read().nodes[0]).toMatchObject({ id, x: -160, y: 200 });
      expect((await store.listTrash(0)).items).toEqual([]);
      expect(await readFile(path)).toEqual(Buffer.from(original));
      await expect(readFile(parked)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  },
);

it('rejects a filename collision and keeps both files when recovery is retried with a new name', async () => {
  const { id, path } = await initialize();
  await store.deleteNode(id, 1);
  const [entry] = (await store.listTrash(0)).items;
  const restore = {
    action: 'restore',
    placement: 'original',
    deletionId: entry!.deletionId,
    expectedRevision: 2,
  } as const;
  await writeFile(path, '现场同名文件', { flag: 'wx' });
  await expect(store.applyTrash(id, restore)).rejects.toMatchObject({
    code: 'TRASH_FILENAME_CONFLICT',
  });
  expect(store.read().revision).toBe(2);
  await expect(store.applyTrash(id, { ...restore, filename: '新名称.txt' })).rejects.toMatchObject({
    code: 'VALIDATION_ERROR',
  });
  await store.applyTrash(id, { ...restore, filename: '恢复的便签.md' });
  expect(await readFile(path, 'utf8')).toBe('现场同名文件');
  expect(await readFile(await store.managedPath(id))).toEqual(Buffer.from(original));
});
