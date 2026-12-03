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
      expect((await readdir(empty.root)).sort()).toEqual([
        LOCK_NAME,
        'assets',
        'board.json',
        'notes',
      ]);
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
      const before = await readFile(file(), 'utf8');
      store = await BoardStore.open(folder.root, {
        disk: {
          ...diskOperations,
          rename: (source, target) => {
            const failing = point === 'before backup replacement' ? 'board.json.bak' : 'board.json';
            return basename(target) === failing
              ? Promise.reject(new Error('Injected replacement failure'))
              : diskOperations.rename(source, target);
          },
        },
      });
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
    let syncCount = 0;
    store = await BoardStore.open(folder.root, {
      disk: {
        ...diskOperations,
        syncDirectory: async () => {
          if (++syncCount === 2)
            throw new Error('Injected sync failure after main file was replaced');
        },
      },
    });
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
  });

  it.each(['flushing the new note', 'replacing the primary board'])(
    'preserves the live Markdown reference after failure while %s',
    async (point) => {
      const original = await readFile(join(folder.root, 'notes', demoNote), 'utf8');
      const before = await readFile(file(), 'utf8');
      store = await BoardStore.open(folder.root, {
        disk: {
          rename: (source, target) => {
            if (point === 'replacing the primary board' && basename(target) === 'board.json') {
              return Promise.reject(new Error('Injected primary replacement failure'));
            }
            return diskOperations.rename(source, target);
          },
          syncDirectory: (directory) => {
            if (point === 'flushing the new note' && basename(directory) === 'notes') {
              return Promise.reject(new Error('Injected note publication failure'));
            }
            return diskOperations.syncDirectory(directory);
          },
        },
      });
      await expect(
        store.updateMarkdown(demoNodeId, { expectedRevision: 0, markdown: '未提交稿件' }),
      ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
      expect(await readFile(file(), 'utf8')).toBe(before);
      expect(await store.readMarkdown(demoNodeId)).toMatchObject({ markdown: original });
      const versions = await readdir(join(folder.root, 'notes'));
      expect(versions.filter((entry) => entry.endsWith('.md'))).toHaveLength(3);
      await store.close();
      store = await BoardStore.open(folder.root);
      expect(store.read().revision).toBe(0);
      expect(await store.readMarkdown(demoNodeId)).toMatchObject({ markdown: original });
    },
  );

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
        expect(await readFile(join(copy.root, 'notes', demoNote), 'utf8')).toContain('AtlasDesk');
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
      const before = await readFile(path, 'utf8');
      store = await BoardStore.open(folder.root);
      const lock = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `
      $ErrorActionPreference = 'Stop'
      $file = [IO.File]::Open($env:ATLASDESK_LOCK_TEST_FILE, 'Open', 'Read', 'Read')
      try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $file.Dispose() }
    `,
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
  );
});
