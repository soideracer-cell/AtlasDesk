import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  cp,
  link,
  mkdir,
  readFile,
  readdir,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, join } from 'node:path';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline';
import type { BatchArrangeRequest } from '@atlasdesk/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diskOperations } from '../src/storage/atomic-write.js';
import { BoardStore } from '../src/storage/board-store.js';
import { LOCK_NAME } from '../src/storage/directory-lock.js';
import { demoNodeId, demoNote, temporaryBoard } from '../../tests/fixtures/temporary-board.js';

const zone = {
  id: '123e4567-e89b-42d3-a456-426614174088',
  title: '检验提交',
  x: -100,
  y: 220,
  width: 600,
  height: 440,
};
const move: BatchArrangeRequest = {
  expectedRevision: 0,
  zoneOps: [{ op: 'upsert', zone }],
  moves: [{ nodeId: demoNodeId, x: -20, y: 320, zoneId: zone.id }],
};

describe('board storage', () => {
  let folder: Awaited<ReturnType<typeof temporaryBoard>>;
  let store: BoardStore | undefined;

  beforeEach(async () => {
    folder = await temporaryBoard();
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    await folder.dispose();
  });

  const file = (name = 'board.json') => join(folder.root, name);
  const diskBoard = async () => JSON.parse(await readFile(file(), 'utf8'));

  it('requires explicit initialization and keeps an existing board intact', async () => {
    const empty = await temporaryBoard(false);
    try {
      await expect(BoardStore.open(empty.root)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(empty.root)).toEqual([]);
      store = await BoardStore.open(empty.root, { init: true });
      expect(store.read()).toMatchObject({ schemaVersion: 1, revision: 0, nodes: [], zones: [] });
      expect((await readdir(empty.root)).sort()).toEqual([LOCK_NAME, 'assets', 'board.json']);
      await store.close();
      expect(await readdir(empty.root)).not.toContain(LOCK_NAME);
      await expect(BoardStore.open(empty.root, { init: true })).rejects.toThrow(
        /empty data directory/,
      );
      await expect(BoardStore.open(folder.root, { init: true })).rejects.toThrow(
        /empty data directory/,
      );
      expect((await diskBoard()).revision).toBe(0);
    } finally {
      await store?.close();
      await empty.dispose();
    }
  });

  it('holds an exclusive directory lock and releases it on close', async () => {
    store = await BoardStore.open(folder.root);
    await expect(BoardStore.open(folder.root)).rejects.toThrow(/locked/);
    await store.close();
    expect((await readdir(folder.root)).filter((name) => name.startsWith('.atlasdesk-'))).toEqual(
      [],
    );
    store = await BoardStore.open(folder.root);
    expect(store.read().revision).toBe(0);
  });

  it('retries a failed legacy Markdown migration without changing or losing the original', async () => {
    const source = join(folder.root, 'notes', demoNote);
    const bytes = Buffer.from('\uFEFF# 旧便签\r\n原稿\r\n');
    await writeFile(source, bytes);
    const before = await diskBoard();
    await expect(
      BoardStore.open(folder.root, {
        disk: {
          ...diskOperations,
          rename: (from, to) =>
            to === file()
              ? Promise.reject(new Error('Migration manifest replacement failed'))
              : diskOperations.rename(from, to),
        },
      }),
    ).rejects.toThrow('Migration manifest replacement failed');
    expect(await diskBoard()).toEqual(before);
    expect(await readFile(source)).toEqual(bytes);
    store = await BoardStore.open(folder.root);
    const migrated = store.read().nodes[0]!;
    expect(migrated).toMatchObject(before.nodes[0]);
    expect(await readFile(await store.managedPath(migrated.id))).toEqual(bytes);
    expect(await readdir(file('files'))).toHaveLength(before.nodes.length);
    expect(await readdir(folder.root)).not.toContain('notes');
    expect(await readFile(join(folder.root, 'legacy-notes', demoNote))).toEqual(bytes);
    expect(JSON.parse(await readFile(file('board-before-managed-notes.json'), 'utf8'))).toEqual(
      before,
    );
  });

  it('refuses a stale marker without changing or removing it', async () => {
    await mkdir(file(LOCK_NAME));
    const owner = join(file(LOCK_NAME), 'owner.json');
    await writeFile(owner, '{"pid":0}');
    await expect(BoardStore.open(folder.root)).rejects.toThrow(/locked/);
    expect(await readFile(owner, 'utf8')).toBe('{"pid":0}');
  });

  it('recovers a dead local owner with exactly one writer and preserves the board', async () => {
    const processFixture = spawn(process.execPath, ['-e', ''], { windowsHide: true });
    const pid = processFixture.pid;
    await once(processFixture, 'exit');
    const lock = file(LOCK_NAME);
    await mkdir(lock);
    await writeFile(
      join(lock, 'owner.json'),
      JSON.stringify({ id: randomUUID(), pid, host: hostname() }),
    );
    await writeFile(join(lock, 'desktop.txt'), 'old ticket');
    const attempts = await Promise.allSettled([
      BoardStore.open(folder.root),
      BoardStore.open(folder.root),
    ]);
    const opened = attempts.filter((result) => result.status === 'fulfilled');
    try {
      expect(opened).toHaveLength(1);
      expect(opened[0]?.value.read()).toEqual(await diskBoard());
      const recovered = (await readdir(folder.root)).find((name) =>
        name.startsWith('.atlasdesk-recovered-'),
      );
      expect(recovered).toBeDefined();
      expect(await readdir(file(recovered))).toEqual(['owner.json']);
    } finally {
      await Promise.all(opened.map((result) => result.value.close()));
    }
  });

  it.each(['before backup replacement', 'before primary replacement'])(
    'keeps the published board on a failure %s',
    async (point) => {
      let fail = false;
      store = await BoardStore.open(folder.root, {
        disk: {
          ...diskOperations,
          rename: (source, target) => {
            const failing = point === 'before backup replacement' ? 'board.json.bak' : 'board.json';
            return fail && basename(target) === failing
              ? Promise.reject(new Error('Injected replacement failure'))
              : diskOperations.rename(source, target);
          },
        },
      });
      const before = await readFile(file(), 'utf8');
      fail = true;
      await expect(store.arrange(move)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(store.read().revision).toBe(0);
      expect(await readFile(file(), 'utf8')).toBe(before);
      expect((await readdir(folder.root)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      await store.close();
      store = await BoardStore.open(folder.root);
      expect(store.read().revision).toBe(0);
    },
  );

  it('freezes writes after a primary directory-sync failure and reloads the on-disk revision', async () => {
    let replaced = '';
    let fail = false;
    store = await BoardStore.open(folder.root, {
      disk: {
        ...diskOperations,
        rename: async (source, target) => {
          await diskOperations.rename(source, target);
          replaced = target;
        },
        syncDirectory: async () => {
          if (fail && replaced === file())
            throw new Error('Injected sync failure after main file was replaced');
        },
      },
    });
    fail = true;
    await expect(store.arrange(move)).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    expect(store.ready).toBe(false);
    expect(store.read().revision).toBe(1);
    await expect(store.arrange({ ...move, expectedRevision: 1 })).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    await store.close();
    store = await BoardStore.open(folder.root);
    expect(store.ready).toBe(true);
    expect(store.read().revision).toBe(1);
    expect(store.operationHistory()).toEqual([
      expect.objectContaining({ revision: 1, kind: 'layout', state: 'applied' }),
    ]);
  });

  it('does not recover a staged history entry whose board replacement failed', async () => {
    let fail = false;
    store = await BoardStore.open(folder.root, {
      disk: {
        ...diskOperations,
        rename: (source, target) =>
          fail && target === file()
            ? Promise.reject(new Error('Injected primary replacement failure'))
            : diskOperations.rename(source, target),
      },
    });
    fail = true;
    await expect(store.arrange(move)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(store.read().revision).toBe(0);
    expect(store.operationHistory()).toEqual([]);
    await store.close();
    store = await BoardStore.open(folder.root);
    expect(store.operationHistory()).toEqual([]);
    await store.createLink({
      expectedRevision: 0,
      id: randomUUID(),
      x: 0,
      y: 0,
      url: 'https://example.test/',
    });
    expect(store.read().revision).toBe(1);
    await store.close();
    store = await BoardStore.open(folder.root);
    expect(store.operationHistory()).toEqual([]);
  });

  it('rejects layout undo when another card occupies the original position', async () => {
    store = await BoardStore.open(folder.root);
    const original = store.read().nodes.find(({ id }) => id === demoNodeId)!;
    await store.arrange({
      expectedRevision: 0,
      zoneOps: [],
      moves: [{ nodeId: demoNodeId, x: 30_000, y: 0 }],
    });
    await store.createLink({
      id: randomUUID(),
      expectedRevision: 1,
      x: original.x,
      y: original.y,
      url: 'https://example.test/occupies-old-position',
    });
    const before = await readFile(file());
    await expect(store.applyHistory({ action: 'undo', expectedRevision: 2 })).rejects.toMatchObject(
      { code: 'UNDO_CONFLICT' },
    );
    expect(await readFile(file())).toEqual(before);
    expect(store.operationHistory()[0]?.state).toBe('applied');
  });

  it('replays note edits and managed renames across restart with exact original bytes', async () => {
    const original = Buffer.from('\uFEFF# 旧便签\r\n🧪\r\n');
    await writeFile(join(folder.root, 'notes', demoNote), original);
    store = await BoardStore.open(folder.root);
    const originalPath = await store.managedPath(demoNodeId);
    const edited = '# 新稿\n内容 🌱\n';
    await store.updateMarkdown(demoNodeId, {
      expectedRevision: 0,
      markdown: edited,
      appearance: 'grid',
    });
    const edit = store.operationHistory()[0]!.id;
    await store.close();
    store = await BoardStore.open(folder.root);
    await store.applyHistory({ action: 'undo', id: edit, expectedRevision: 1 });
    expect(await readFile(originalPath)).toEqual(original);
    expect(store.read().nodes.find(({ id }) => id === demoNodeId)).not.toHaveProperty('appearance');
    await store.applyHistory({ action: 'redo', id: edit, expectedRevision: 2 });
    expect(await readFile(originalPath, 'utf8')).toBe(edited);
    expect(store.read().nodes.find(({ id }) => id === demoNodeId)).toHaveProperty(
      'appearance',
      'grid',
    );
    await store.renameManagedFile(demoNodeId, 3, 'Agent 更名.md', 'agent');
    const rename = store.operationHistory()[0]!;
    expect(rename).toMatchObject({ source: 'agent', kind: 'file-name', state: 'applied' });
    await writeFile(originalPath, '保留同名文件');
    await expect(
      store.applyHistory({ action: 'undo', id: rename.id, expectedRevision: 4 }),
    ).rejects.toMatchObject({ code: 'UNDO_CONFLICT' });
    expect(await readFile(originalPath, 'utf8')).toBe('保留同名文件');
    await unlink(originalPath);
    await store.applyHistory({ action: 'undo', id: rename.id, expectedRevision: 4 });
    expect(await store.managedPath(demoNodeId)).toBe(originalPath);
    expect(await readFile(originalPath, 'utf8')).toBe(edited);
    await store.applyHistory({ action: 'redo', id: rename.id, expectedRevision: 5 });
    expect(await readFile(await store.managedPath(demoNodeId), 'utf8')).toBe(edited);
    expect(store.operationHistory()).toHaveLength(2);
  });

  it.each(['flushing the new note', 'replacing the primary board'])(
    'preserves the live Markdown reference after failure while %s',
    async (point) => {
      let fail = false;
      let linked = false;
      const original = await readFile(join(folder.root, 'notes', demoNote), 'utf8');
      store = await BoardStore.open(folder.root, {
        disk: {
          ...diskOperations,
          link: async (source, target) => {
            await diskOperations.link(source, target);
            if (fail && source.endsWith('.next.tmp') && !basename(target).startsWith('.atlasdesk-'))
              linked = true;
          },
          rename: (source, target) => {
            if (
              fail &&
              point === 'replacing the primary board' &&
              basename(target) === 'board.json'
            ) {
              return Promise.reject(new Error('Injected primary replacement failure'));
            }
            return diskOperations.rename(source, target);
          },
          syncDirectory: (directory) => {
            if (
              fail &&
              linked &&
              point === 'flushing the new note' &&
              basename(directory) === demoNodeId
            ) {
              linked = false;
              return Promise.reject(new Error('Injected note publication failure'));
            }
            return diskOperations.syncDirectory(directory);
          },
        },
      });
      const before = await readFile(file(), 'utf8');
      const managedPath = await store.managedPath(demoNodeId);
      fail = true;
      await expect(
        store.updateMarkdown(demoNodeId, { expectedRevision: 0, markdown: '未提交稿件' }),
      ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(await readFile(file(), 'utf8')).toBe(before);
      expect(await store.readMarkdown(demoNodeId)).toMatchObject({ markdown: original });
      expect(await readFile(managedPath, 'utf8')).toBe(original);
      expect(await readdir(join(folder.root, 'files', demoNodeId))).toEqual([
        basename(managedPath),
      ]);
      expect(await readdir(join(folder.root, 'file-operations'))).toEqual([]);
      expect(await readdir(folder.root)).not.toContain('notes');
      await store.close();
      store = await BoardStore.open(folder.root);
      expect(store.read().revision).toBe(0);
      expect(await store.readMarkdown(demoNodeId)).toMatchObject({ markdown: original });
    },
  );

  it('keeps the managed Markdown file when the deletion manifest cannot be saved', async () => {
    let failCommit = false;
    store = await BoardStore.open(folder.root, {
      disk: {
        ...diskOperations,
        rename: (from, to) => {
          if (failCommit && basename(to) === 'board.json')
            return Promise.reject(new Error('Injected deletion manifest failure'));
          return diskOperations.rename(from, to);
        },
      },
    });
    const id = randomUUID();
    const name = '待删除.md';
    const markdown = '# 仍应保留';
    const managed = join(folder.root, 'files', id, name);
    const { revision } = await store.createManagedMarkdown({
      id,
      name,
      markdown,
      x: 0,
      y: 0,
      expectedRevision: 0,
    });
    failCommit = true;
    await expect(store.deleteNode(id, revision)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(await readFile(managed, 'utf8')).toBe(markdown);
    expect(store.read().nodes.some((node) => node.id === id)).toBe(true);

    await store.close();
    store = await BoardStore.open(folder.root);
    await expect(store.deleteNode(id, revision)).resolves.toMatchObject({ changed: true });
    await expect(readFile(managed)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps the committed Markdown after a restart with an unfinished edit journal', async () => {
    let replaced = '';
    let interrupt = false;
    store = await BoardStore.open(folder.root, {
      disk: {
        ...diskOperations,
        rename: async (source, target) => {
          await diskOperations.rename(source, target);
          replaced = target;
        },
        syncDirectory: (directory) => {
          if (interrupt && replaced === file())
            return Promise.reject(new Error('Interrupted after publishing the edited board'));
          return diskOperations.syncDirectory(directory);
        },
      },
    });
    const markdown = '# 已写入的便签';
    interrupt = true;
    await expect(
      store.updateMarkdown(demoNodeId, { expectedRevision: 0, markdown }),
    ).rejects.toMatchObject({ code: 'COMMIT_UNCERTAIN' });
    expect(await readdir(file('file-operations'))).toHaveLength(2);
    await store.close();
    store = await BoardStore.open(folder.root);
    expect(store.read().revision).toBe(1);
    expect(await store.readMarkdown(demoNodeId)).toMatchObject({ markdown });
    expect(store.operationHistory()[0]).toMatchObject({ kind: 'markdown', revision: 1 });
    const {
      items: [version],
    } = await store.listNoteVersions(demoNodeId);
    expect((await store.readNoteVersion(demoNodeId, version!.id)).markdown).toContain('AtlasDesk');
    expect(await readdir(file('file-operations'))).toEqual([]);
  });

  it('reads from the captured immutable note version when an edit commits concurrently', async () => {
    store = await BoardStore.open(folder.root);
    const before = await store.readMarkdown(demoNodeId);
    const read = store.readMarkdown(demoNodeId);
    const commit = store.updateMarkdown(demoNodeId, {
      expectedRevision: 0,
      markdown: '后来写入的内容',
    });
    const [previous, next] = await Promise.all([read, commit]);
    expect(previous).toEqual(before);
    expect(next.node.contentId).not.toBe(before.contentId);
    expect(await store.readMarkdown(demoNodeId)).toEqual({
      contentId: next.node.contentId,
      markdown: '后来写入的内容',
    });
  });

  it('recovers the prior board from a separate copy without overwriting a corrupted original', async () => {
    store = await BoardStore.open(folder.root);
    await store.arrange(move);
    await store.close();
    await writeFile(file(), '{"schemaVersion":');
    await expect(BoardStore.open(folder.root)).rejects.toThrow(/valid UTF-8 JSON/);
    expect(await readFile(file(), 'utf8')).toBe('{"schemaVersion":');
    expect(await readdir(folder.root)).not.toContain(LOCK_NAME);

    const copy = await temporaryBoard(false);
    try {
      await cp(folder.root, copy.root, { recursive: true });
      await cp(join(copy.root, 'board.json.bak'), join(copy.root, 'board.json'));
      const restored = await BoardStore.open(copy.root);
      try {
        expect(restored.read().revision).toBe(0);
        expect(restored.read().nodes[0]).toMatchObject({ x: 160, y: 140 });
        expect(await readFile(await restored.managedPath(demoNodeId), 'utf8')).toContain(
          'AtlasDesk',
        );
      } finally {
        await restored.close();
      }
    } finally {
      await copy.dispose();
    }
    expect(await readFile(file(), 'utf8')).toBe('{"schemaVersion":');
  });

  it('reports unknown formats and missing referenced notes without initializing over them', async () => {
    const board = await diskBoard();
    await writeFile(file(), JSON.stringify({ ...board, schemaVersion: 42 }));
    await expect(BoardStore.open(folder.root)).rejects.toThrow(/Unsupported/);
    await writeFile(file(), JSON.stringify(board));
    await unlink(join(folder.root, 'notes', demoNote));
    await expect(BoardStore.open(folder.root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await diskBoard()).toEqual(board);
  });

  it('blocks junctions or symbolic directories and hard-linked note files', async () => {
    const other = await temporaryBoard();
    const notes = file('notes');
    const outsideNotes = join(other.root, 'notes');
    const original = await readFile(join(outsideNotes, demoNote), 'utf8');
    try {
      for (const name of await readdir(notes)) await unlink(join(notes, name));
      await rmdir(notes);
      await symlink(outsideNotes, notes, process.platform === 'win32' ? 'junction' : 'dir');
      await expect(BoardStore.open(folder.root)).rejects.toThrow(/Unsafe directory/);
      if (process.platform === 'win32') await rmdir(notes);
      else await unlink(notes);
      await mkdir(notes);
      await link(join(outsideNotes, demoNote), join(notes, demoNote));
      await expect(BoardStore.open(folder.root)).rejects.toThrow(/Unsafe file/);
      expect(await readFile(join(outsideNotes, demoNote), 'utf8')).toBe(original);
    } finally {
      await other.dispose();
    }
  });

  it.skipIf(process.platform !== 'win32')(
    'keeps the original board when Windows denies replacing an open file',
    async () => {
      const path = file();
      store = await BoardStore.open(folder.root);
      const before = await readFile(path, 'utf8');
      const lock = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(
            `
            $ErrorActionPreference = 'Stop'
            $file = [IO.File]::Open($env:ATLASDESK_LOCK_TEST_FILE, 'Open', 'Read', 'Read')
            try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $file.Dispose() }
            `,
            'utf16le',
          ).toString('base64'),
        ],
        { env: { ...process.env, ATLASDESK_LOCK_TEST_FILE: path }, windowsHide: true },
      );
      const exit = once(lock, 'close');
      const output = createInterface({ input: lock.stdout });
      try {
        const ready = await Promise.race([once(output, 'line'), exit.then(() => [])]);
        expect(ready).toEqual(['ready']);
        await expect(store.arrange(move)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
        expect(await readFile(path, 'utf8')).toBe(before);
        expect(store.read().revision).toBe(0);
      } finally {
        lock.stdin.end();
        await exit;
        output.close();
      }
      expect(await store.arrange(move)).toEqual({ changed: true, revision: 1 });
      await store.close();
      store = await BoardStore.open(folder.root);
      expect(store.read().nodes[0]).toMatchObject({ x: -20, y: 320 });
    },
    20_000,
  );
});
