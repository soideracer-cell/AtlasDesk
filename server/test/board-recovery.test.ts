import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { MAX_NOTE_VERSIONS } from '@atlasdesk/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  const beforeMigration = vi.fn();
  store = await BoardStore.open(folder.root, { beforeMigration });
  expect(beforeMigration).toHaveBeenCalledOnce();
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

it('keeps an external save made during rollback and retains the displaced bodies', async () => {
  let live = '';
  let armed = false;
  const newer = '# second external save';
  const { id, path } = await initialize({
    ...diskOperations,
    async rename(from, to) {
      if (armed && basename(to) === 'board.json') throw new Error('Primary publication failed');
      if (armed && from === live && to.endsWith('.rollback.tmp')) {
        await writeFile(live, '# external save inside rollback');
        await diskOperations.rename(from, to);
        await writeFile(live, newer, { flag: 'wx' });
        return;
      }
      await diskOperations.rename(from, to);
    },
  });
  live = path;
  armed = true;
  await expect(
    store.updateMarkdown(id, { expectedRevision: 1, markdown: '# attempted' }),
  ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  expect(await readFile(live, 'utf8')).toBe(newer);
  expect(store.read().revision).toBe(1);
  expect((await store.listNoteVersions(id)).items).toEqual([]);
  const dir = join(folder.root, 'file-operations');
  const entries = await readdir(dir);
  expect(entries).toHaveLength(2);
  expect(entries.every((name) => name.endsWith('.conflict.md'))).toBe(true);
  expect(await Promise.all(entries.map((name) => readFile(join(dir, name), 'utf8')))).toEqual(
    expect.arrayContaining([original, '# external save inside rollback']),
  );
  await reopen();
  expect(await readFile(live, 'utf8')).toBe(newer);
  expect(await readdir(dir)).toEqual(entries);
});

it.each(['after-link', 'after-primary', 'after-primary-with-external'] as const)(
  'reconciles interrupted Markdown transaction %s across reopen',
  async (point) => {
    const attempted = '# candidate after crash';
    const outside = '# external save after crash';
    let live = '';
    let armed = false;
    let primaryReplaced = false;
    let linked = false;
    const { id, path } = await initialize({
      ...diskOperations,
      async rename(from, to) {
        if (point === 'after-link' && linked && to.endsWith('.rollback.tmp'))
          throw new Error('Rollback stopped; leave the old manifest as the recovery authority');
        await diskOperations.rename(from, to);
        if (armed && basename(to) === 'board.json') primaryReplaced = true;
      },
      async link(from, to) {
        await diskOperations.link(from, to);
        if (armed && to === live && from.endsWith('.next.tmp')) linked = true;
      },
      async syncDirectory(directory) {
        if (
          armed &&
          ((point === 'after-link' && linked && directory === dirname(live)) ||
            (point !== 'after-link' && primaryReplaced && directory === folder.root))
        )
          throw new Error('Interrupted transaction durability boundary');
        await diskOperations.syncDirectory(directory);
      },
    });
    live = path;
    armed = true;
    await expect(
      store.updateMarkdown(id, { expectedRevision: 1, markdown: attempted }),
    ).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    const dir = join(folder.root, 'file-operations');
    expect(await readdir(dir)).toContain(id + '.json');
    if (point === 'after-primary-with-external') await writeFile(live, outside);
    await reopen();
    expect(store.read().revision).toBe(point === 'after-link' ? 1 : 2);
    expect(await readFile(live, 'utf8')).toBe(
      point === 'after-link' ? original : point === 'after-primary' ? attempted : outside,
    );
    const { items } = await store.listNoteVersions(id);
    expect(items).toHaveLength(point === 'after-link' ? 0 : 1);
    if (items[0]) expect((await store.readNoteVersion(id, items[0].id)).markdown).toBe(original);
    expect(await readdir(dir)).toEqual([]);
    await reopen();
    expect(await readdir(dir)).toEqual([]);
  },
);

it('fails without moving the live note if its filesystem does not support hard links', async () => {
  const { id, path } = await initialize({
    ...diskOperations,
    link() {
      return Promise.reject(
        Object.assign(new Error('Hard links unsupported'), { code: 'ENOTSUP' }),
      );
    },
  });
  await expect(
    store.updateMarkdown(id, { expectedRevision: 1, markdown: '# candidate' }),
  ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  expect(await readFile(path, 'utf8')).toBe(original);
  expect(await readdir(join(folder.root, 'file-operations'))).toEqual([]);
  await reopen();
  expect(store.read().revision).toBe(1);
  expect(await readFile(path, 'utf8')).toBe(original);
});

it.each(['probe', 'park', 'publish', 'publish-then-editor', 'primary'] as const)(
  'recovers after a process exits abruptly at the Markdown %s boundary',
  async (point) => {
    const { id, path } = await initialize();
    const attempted = '# candidate from abruptly exiting process';
    await store.close();
    const script = `
      import { basename } from 'node:path';
      import { diskOperations } from './server/dist/storage/atomic-write.js';
      import { BoardStore } from './server/dist/storage/board-store.js';
      const [root, id, point, markdown] = process.argv.slice(1);
      let live;
      const store = await BoardStore.open(root, {
        disk: {
          ...diskOperations,
          async rename(from, to) {
            await diskOperations.rename(from, to);
            if ((point === 'park' && from === live) ||
                (point === 'primary' && basename(to) === 'board.json')) process.exit(73);
          },
          async link(from, to) {
            await diskOperations.link(from, to);
            if ((point.startsWith('publish') && to === live) ||
                (point === 'probe' && basename(to).startsWith('.atlasdesk-'))) process.exit(73);
          },
        },
      });
      live = await store.managedPath(id);
      await store.updateMarkdown(id, { expectedRevision: 1, markdown });
      process.exit(74);
    `;
    await expect(
      promisify(execFile)(process.execPath, [
        '--input-type=module',
        '-e',
        script,
        folder.root,
        id,
        point,
        attempted,
      ]),
    ).rejects.toMatchObject({ code: 73 });
    const overwrittenAlias = '# first save into published inode';
    const latest = '# editor replaced its pathname';
    if (point === 'publish-then-editor') {
      await writeFile(path, overwrittenAlias);
      const editorTemp = join(dirname(path), 'editor-save.tmp');
      await writeFile(editorTemp, latest);
      await rename(editorTemp, path);
    }
    const beforeMigration = vi.fn(async () => {
      expect(await readFile(path, 'utf8')).toBe(
        point === 'primary' ? attempted : point === 'publish-then-editor' ? latest : original,
      );
    });
    store = await BoardStore.open(folder.root, { beforeMigration });
    expect(beforeMigration).toHaveBeenCalledOnce();
    expect(store.read().revision).toBe(point === 'primary' ? 2 : 1);
    expect((await store.listNoteVersions(id)).items).toHaveLength(point === 'primary' ? 1 : 0);
    const dir = join(folder.root, 'file-operations');
    const entries = await readdir(dir);
    if (point === 'publish-then-editor') {
      expect(entries).toHaveLength(2);
      expect(entries.every((entry) => entry.endsWith('.conflict.md'))).toBe(true);
      expect(await Promise.all(entries.map((entry) => readFile(join(dir, entry), 'utf8')))).toEqual(
        expect.arrayContaining([original, overwrittenAlias]),
      );
    } else expect(entries).toEqual([]);
    expect(await readdir(dirname(path))).toEqual([name]);
  },
);

it.each([false, true])(
  'safely recovers an old Markdown journal with occupied path %s',
  async (occupied) => {
    const { id, path } = await initialize();
    const directory = join(folder.root, 'file-operations');
    await mkdir(directory);
    await rename(path, join(directory, id + '.tmp'));
    await writeFile(
      join(directory, id + '.json'),
      JSON.stringify({
        before: name,
        after: null,
        replaceWithContentId: randomUUID(),
      }),
    );
    const newer = '# editor filled the old Markdown path';
    if (occupied) await writeFile(path, newer);
    await reopen();
    expect(await readFile(path, 'utf8')).toBe(occupied ? newer : original);
    const entries = await readdir(directory);
    if (occupied) {
      expect(entries).toEqual([expect.stringMatching(/\.conflict\.md$/)]);
      expect(await readFile(join(directory, entries[0]!), 'utf8')).toBe(original);
    } else expect(entries).toEqual([]);
  },
);
