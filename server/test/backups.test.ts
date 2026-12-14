import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { referenceHref } from '@atlasdesk/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { fixturePng } from '../../tests/fixtures/raster-fixture.js';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { agentContext } from '../src/mcp/access-context.js';
import { AgentRegistry } from '../src/mcp/agent-registry.js';
import { AttachmentCopies } from '../src/mcp/attachment-copies.js';
import { diskOperations } from '../src/storage/atomic-write.js';
import { BackupRepository, BackupSettings, offlineCapture } from '../src/storage/backups.js';
import { BoardLibrary } from '../src/storage/board-library.js';
import { BoardStore } from '../src/storage/board-store.js';
import { referenceIndex } from '../src/storage/references.js';

let folder: Awaited<ReturnType<typeof temporaryBoard>>;
let source: { board: string; inbox: string; settings: string };
let repo: BackupRepository;
let boardId: string;

beforeEach(async () => {
  folder = await temporaryBoard(false);
  source = {
    board: join(folder.root, 'Board'),
    inbox: join(folder.root, 'Inbox'),
    settings: folder.root,
  };
  repo = new BackupRepository(join(folder.root, 'backups'), BackupSettings.parse({}));
  const store = await BoardStore.open(source.board, { init: true });
  boardId = store.read().boardId;
  await store.close();
  await mkdir(source.inbox);
});
afterEach(async () => {
  await folder.dispose();
});

function capture(repository = repo) {
  return offlineCapture(source, () => repository.create(source, boardId, '0.5.0-dev', 'manual'));
}

it('restores offline text and screenshot together with their link in a clean data directory', async () => {
  const id = randomUUID(),
    url = 'https://example.com/',
    savedAt = new Date().toISOString();
  const store = await BoardStore.open(source.board);
  const article = { url, savedAt, text: '纯文本留存' };
  const screenshot = { url, savedAt, data: fixturePng.toString('base64'), ext: 'png' as const };
  try {
    await store.createLink({ id, url, expectedRevision: 0, x: 0, y: 0 });
    const first = await store.updatePageCopy(
      id,
      { action: 'capture', version: null, expectedRevision: 1 },
      url,
      { article },
    );
    await store.updatePageCopy(
      id,
      { action: 'upload', data: screenshot.data, version: first.version, expectedRevision: 1 },
      url,
      { screenshot },
    );
  } finally {
    await store.close();
  }
  const point = await capture();
  const { data } = await repo.restore(point.id, join(folder.root, 'restored'), source);
  const path = join('page-copies', id + '.json');
  const board = join(data, 'Board');
  expect(await hash(join(board, path))).toBe(await hash(join(source.board, path)));
  const restored = await BoardStore.open(board);
  try {
    expect(await restored.pageCopy(id)).toMatchObject({ article, screenshot, source: url });
  } finally {
    await restored.close();
  }
});

async function hash(path: string) {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

it('restores two boards, membership, exact file bytes, settings, Inbox, trash and versions', async () => {
  const store = await BoardStore.open(source.board);
  const library = new BoardLibrary(source.board, boardId, async (path) => {
    const selected = await BoardStore.open(path);
    return {
      store: selected,
      close: () => selected.close(),
      agentSetup: { name: 'test', command: 'test', args: [], fileImportEnabled: false },
    };
  });
  const note = randomUUID();
  const photo = randomUUID();
  const attachment = randomUUID();
  const zone = { id: randomUUID(), title: '备份验收区', x: 50, y: 60, width: 900, height: 700 };
  let additional: string;
  let baseline: ReturnType<BoardStore['read']>;
  try {
    additional = (await library.create('第二张画布')).id;
    const { store: second } = await library.open(additional);
    await store.arrange({ expectedRevision: 0, zoneOps: [{ op: 'upsert', zone }], moves: [] });
    await store.createManagedMarkdown({
      id: note,
      name: '便签.md',
      markdown: '最初版\r\n',
      x: 80,
      y: 80,
      zoneId: zone.id,
      expectedRevision: 1,
    });
    await store.updateMarkdown(note, { expectedRevision: 2, markdown: '第二版\n' });
    await store.importManagedFile(
      { id: photo, name: '图片.png', x: 900, y: 200, expectedRevision: 3 },
      Readable.from([fixturePng]),
    );
    await store.deleteNode(photo, 4);
    await second.importManagedFile(
      { id: attachment, name: '文档.pdf', x: 125, y: 225, expectedRevision: 0 },
      Readable.from([Buffer.from('%PDF-1.7\nSynthetic backup fixture')]),
    );
    baseline = store.read();
    const baselineNote = await store.readMarkdown(note);
    await mkdir(join(source.inbox, '待导入'));
    await writeFile(join(source.inbox, '待导入', '计划.txt'), 'Inbox 原文');
    await writeFile(join(source.settings, 'external-tools.json'), '{}');
    await writeFile(join(source.settings, 'backup-settings.json'), '{"keep":5}');
    const registry = await AgentRegistry.open(source.board, boardId);
    await registry.setLegacy(false);
    await registry.issue({
      label: '原数据目录的连接',
      role: 'read',
      zoneIds: null,
      unassigned: true,
      content: false,
      files: false,
      targets: [],
      minutes: null,
    });
    await expect(capture()).rejects.toThrow(/locked/);
    const point = await library.captureForBackup(store, () =>
      repo.create(source, boardId, '0.5.0-dev', 'scheduled'),
    );
    expect(point.reason).toBe('scheduled');
    await store.updateMarkdown(note, { expectedRevision: 5, markdown: '备份后编辑' });
    const originalFile = join(source.board, 'boards', additional, 'files', attachment, '文档.pdf');
    const { data } = await repo.restore(point.id, join(folder.root, 'restored'), source);
    const restoredPath = join(data, 'Board');
    const restoredRegistry = await AgentRegistry.open(restoredPath, boardId);
    expect(restoredRegistry.list()).toMatchObject({ legacyEnabled: false, grants: [] });
    expect(registry.list().grants).toHaveLength(1);
    expect(await readFile(join(data, 'Inbox', '待导入', '计划.txt'), 'utf8')).toBe('Inbox 原文');
    expect(await readFile(join(data, 'external-tools.json'), 'utf8')).toBe('{}');
    expect(await readFile(join(data, 'backup-settings.json'), 'utf8')).toBe('{"keep":5}');
    expect(await readdir(restoredPath)).not.toContain('.atlasdesk.lock');
    expect(
      await hash(join(restoredPath, 'boards', additional, 'files', attachment, '文档.pdf')),
    ).toBe(await hash(originalFile));
    expect(
      await readFile(join(restoredPath, 'boards', additional, 'title.json'), 'utf8'),
    ).toContain('第二张画布');
    const reopened = await BoardStore.open(restoredPath);
    try {
      await reopened.refreshManagedFiles();
      expect(reopened.read().revision).toBe(baseline.revision);
      expect(reopened.read().zones).toEqual(baseline.zones);
      expect(reopened.read().nodes[0]).toMatchObject({
        id: note,
        zoneId: zone.id,
        contentId: baselineNote.contentId,
      });
      expect(await reopened.readMarkdown(note)).toEqual(baselineNote);
      const [version] = (await reopened.listNoteVersions(note)).items;
      expect((await reopened.readNoteVersion(note, version!.id)).markdown).toBe('最初版\r\n');
      const [item] = (await reopened.listTrash(0)).items;
      await reopened.applyTrash(photo, {
        action: 'restore',
        placement: 'original',
        expectedRevision: 5,
        deletionId: item!.deletionId,
      });
      expect(await readFile(await reopened.managedPath(photo))).toEqual(fixturePng);
    } finally {
      await reopened.close();
    }
    expect((await store.readMarkdown(note)).markdown).toBe('备份后编辑');
  } finally {
    await library.close();
    await store.close();
  }
});

it.each([
  ['ENOSPC', 'manifest.json'],
  ['ENOSPC', 'RECOVERY.txt'],
  ['EIO', 'point'],
])(
  'keeps source and the previous verified point when publication fails with %s at %s',
  async (code, stage) => {
    const previous = await capture();
    const before = await readFile(join(source.board, 'board.json'));
    const faulty = new BackupRepository(repo.root, BackupSettings.parse({ keep: 1 }), {
      ...diskOperations,
      rename: (from, to) =>
        (code === 'ENOSPC' ? basename(to) === stage : basename(from).startsWith('.capture-'))
          ? Promise.reject(Object.assign(new Error('Injected filesystem failure'), { code }))
          : diskOperations.rename(from, to),
    });
    await expect(capture(faulty)).rejects.toMatchObject({ code });
    expect(await repo.list()).toEqual([previous]);
    expect(await repo.verify(previous.id)).toMatchObject({ id: previous.id });
    expect(await readFile(join(source.board, 'board.json'))).toEqual(before);
    expect((await readdir(repo.root)).filter((name) => name.startsWith('.capture-'))).toEqual([]);
  },
);

it('rejects corrupt points before publication and will not replace an existing destination', async () => {
  const previous = await capture();
  const corrupt = await capture();
  await writeFile(join(repo.root, corrupt.id, 'data', 'Board', 'board.json'), '{}');
  await expect(repo.verify(corrupt.id)).rejects.toThrow(/checksum mismatch/);
  const failed = join(folder.root, 'failed');
  await expect(repo.restore(corrupt.id, failed)).rejects.toThrow(/checksum mismatch/);
  expect(await readdir(folder.root)).not.toContain('failed');
  const occupied = join(folder.root, 'existing');
  await mkdir(occupied);
  await expect(repo.restore(previous.id, occupied)).rejects.toThrow(/already exists/);
  expect(await readdir(occupied)).toEqual([]);
  expect(await repo.verify(previous.id)).toMatchObject({ id: previous.id });
});

it('enforces both point count and retained bytes after publishing a valid point', async () => {
  const initial = await capture();
  const limited = new BackupRepository(
    repo.root,
    BackupSettings.parse({ maxBytes: initial.bytes, keep: 5 }),
  );
  const second = await capture(limited);
  expect(await repo.list()).toEqual([second]);
  const count = new BackupRepository(repo.root, BackupSettings.parse({ keep: 1 }));
  const last = await capture(count);
  expect(await repo.list()).toEqual([last]);
  await writeFile(join(source.inbox, '超限.bin'), Buffer.alloc(512));
  await expect(capture(limited)).rejects.toThrow(/size limit/);
  expect(await repo.verify(last.id)).toMatchObject({ id: last.id });
});

it('stores only new content and restores both retained incremental points after pruning', async () => {
  const unchanged = join(source.inbox, '不变.txt');
  const changing = join(source.inbox, '每版不同.txt');
  const stable = Buffer.alloc(2048, 'Z');
  await writeFile(unchanged, stable);
  await writeFile(changing, 'A');
  const initialRepo = new BackupRepository(repo.root, BackupSettings.parse({ incremental: true }));
  const first = await capture(initialRepo);
  expect(first).toMatchObject({
    mode: 'incremental',
    writtenBytes: first.bytes,
    writtenFiles: first.files,
  });
  const limited = new BackupRepository(
    repo.root,
    BackupSettings.parse({ incremental: true, keep: 2, maxBytes: first.bytes + 1 }),
  );
  await writeFile(changing, 'B');
  const second = await capture(limited);
  expect(second).toMatchObject({ mode: 'incremental', writtenBytes: 1, writtenFiles: 1 });
  await writeFile(changing, 'C');
  const third = await capture(limited);
  expect(third).toMatchObject({ mode: 'incremental', writtenBytes: 1, writtenFiles: 1 });
  expect((await limited.list()).map(({ id }) => id)).toEqual([third.id, second.id]);
  const obsolete = createHash('sha256').update('A').digest('hex');
  await expect(readFile(join(repo.root, 'objects', `${obsolete}.bin`))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  expect(await limited.status(boardId)).toMatchObject({
    points: 2,
    bytes: first.bytes + 1,
    missing: [],
  });
  for (const [name, point] of [
    ['B', second],
    ['C', third],
  ] as const) {
    await expect(limited.verify(point.id)).resolves.toMatchObject({ files: point.files });
    const { data } = await limited.restore(point.id, join(folder.root, `恢复-${name}`));
    expect(await readFile(join(data, 'Inbox', '每版不同.txt'), 'utf8')).toBe(name);
    expect(await readFile(join(data, 'Inbox', '不变.txt'))).toEqual(stable);
    const restored = await BoardStore.open(join(data, 'Board'));
    try {
      expect(restored.read().boardId).toBe(boardId);
    } finally {
      await restored.close();
    }
  }
});

it('finds a damaged shared object and leaves the restore destination untouched', async () => {
  const policy = BackupSettings.parse({ incremental: true });
  const incremental = new BackupRepository(repo.root, policy);
  await writeFile(join(source.inbox, '附件.txt'), 'stored');
  const point = await capture(incremental);
  const id = createHash('sha256').update('stored').digest('hex');
  await writeFile(join(repo.root, 'objects', `${id}.bin`), 'wrong!');
  await expect(incremental.verify(point.id)).rejects.toThrow(/checksum mismatch/);
  await expect(incremental.restore(point.id, join(folder.root, 'bad'))).rejects.toThrow(
    /checksum mismatch/,
  );
  expect(await readdir(folder.root)).not.toContain('bad');
  await writeFile(join(repo.root, 'objects', `${id}.bin`), 'too short or long');
  expect((await incremental.status()).missing).toContain(`objects/${id}.bin`);
});

it.each([false, true])(
  'recovers tagged references and original bytes without leaking temporary copies (incremental=%s)',
  async (incremental) => {
    const store = await BoardStore.open(source.board);
    const copies = await AttachmentCopies.open(source.board, [
      source.settings,
      source.inbox,
      repo.root,
    ]);
    const id = randomUUID(),
      note = randomUUID(),
      privateNote = randomUUID();
    const zone = { id: randomUUID(), title: '资料', x: 0, y: 0, width: 1200, height: 700 };
    const markdown = '[资料](' + referenceHref(boardId, id) + ')\r\n';
    const original = Buffer.from('id,value\r\n7,13\r\n');
    const digest = createHash('sha256').update(original).digest('hex');
    const isolated = new BackupRepository(repo.root, BackupSettings.parse({ incremental }));
    try {
      await store.arrange({ expectedRevision: 0, moves: [], zoneOps: [{ op: 'upsert', zone }] });
      await store.importManagedFile(
        { id, name: '资料.csv', expectedRevision: 1, x: 100, y: 100, zoneId: zone.id },
        Readable.from([original]),
      );
      await store.createManagedMarkdown({
        id: note,
        name: '链接.md',
        markdown,
        x: 550,
        y: 100,
        zoneId: zone.id,
        expectedRevision: 2,
      });
      await store.createManagedMarkdown({
        id: privateNote,
        name: '未选.md',
        markdown: '私密内容',
        x: 1500,
        y: 100,
        expectedRevision: 3,
      });
      await store.updateTags({
        action: 'add',
        expectedRevision: 4,
        nodeIds: [note, id],
        names: ['研究'],
        color: '#228877',
      });
      const before = store.read();
      const registry = await AgentRegistry.open(source.board, boardId);
      const { grant, token } = await registry.issue({
        label: '仅授权附件',
        role: 'read',
        zoneIds: [zone.id],
        unassigned: false,
        content: false,
        files: false,
        attachments: true,
        targets: [],
        minutes: null,
      });
      const share = await registry.createPersistentShare(
        grant.id,
        before,
        { expectedRevision: before.revision, nodeIds: [id] },
        '不得进入备份',
      );
      const session = registry.openConnection('scoped', grant);
      const result = await agentContext.run(session.access, () =>
        copies.prepare(store, { expectedRevision: before.revision, shareId: share.id }),
      );
      const item = result.items[0];
      if (!item || !('path' in item) || !item.path) throw new Error('Missing attachment copy');
      expect(await hash(item.path)).toBe(digest);
      const temporary = 'agent-only-' + randomUUID();
      await writeFile(item.path, temporary);
      const exported = await store.exportCardSelection({
        expectedRevision: before.revision,
        nodeIds: [id],
      });
      const location = join(source.board, exported.directory);
      expect(await readdir(location)).toEqual(['资料.csv']);
      expect(await readFile(join(location, '资料.csv'))).toEqual(original);
      const point = await BoardStore.withStableBoards([store], () =>
        isolated.create(source, boardId, 'test', 'manual'),
      );
      const root = join(repo.root, point.id);
      const manifest = await readFile(join(root, 'manifest.json'), 'utf8');
      expect(manifest).not.toContain('agent-access.json');
      expect(manifest).not.toContain(share.id);
      expect(manifest).not.toContain('atlasdesk-agent-');
      expect(manifest).not.toContain(createHash('sha256').update(temporary).digest('hex'));
      expect(await readFile(item.path, 'utf8')).toBe(temporary);
      const index = await readFile(join(root, 'RECOVERY.txt'), 'utf8');
      // The native Windows launcher dispatches on argv[0], unlike the Node entry point.
      expect(index.split(/\r?\n/).filter((line) => line.includes('AtlasDesk.Cli.exe '))).toEqual([
        '.\\AtlasDesk.Cli.exe --verify-backup <恢复点ID> --backup-root "<仓库>"',
        '.\\AtlasDesk.Cli.exe --restore-backup <恢复点ID> --backup-root "<仓库>" --restore-to "<新目录>"',
      ]);
      for (const field of [
        boardId,
        zone.id,
        zone.title,
        note,
        '研究',
        'Board/files/' + id + '/资料.csv',
        digest,
        'manifest.json',
      ])
        expect(index).toContain(field);
      expect(index).not.toContain(token);
      expect(index).not.toContain(temporary);
      expect(index).not.toContain('私密内容');
      if (incremental) expect(index).toContain('../objects/' + digest + '.bin');
      const originalPath = incremental
        ? join(repo.root, 'objects', digest + '.bin')
        : join(root, 'data', 'Board', 'files', id, '资料.csv');
      expect(await readFile(originalPath)).toEqual(original);
      expect(await isolated.verify(point.id)).toMatchObject({ id: point.id });
      const { data } = await isolated.restore(point.id, join(folder.root, '空目录恢复'), source);
      const restored = await BoardStore.open(join(data, 'Board'));
      try {
        expect(restored.read().boardId).toBe(boardId);
        expect(restored.read().zones).toEqual(before.zones);
        expect(restored.read().labeling).toEqual(before.labeling);
        expect(restored.read().nodes.map((n) => [n.id, n.zoneId])).toEqual(
          before.nodes.map((n) => [n.id, n.zoneId]),
        );
        expect((await restored.readMarkdown(note)).markdown).toBe(markdown);
        expect((await referenceIndex(restored, new AbortController().signal)).links).toEqual([
          { source: note, boardId, id, description: '资料' },
        ]);
        expect(await hash(await restored.managedPath(id))).toBe(digest);
        expect((await restored.readMarkdown(privateNote)).markdown).toBe('私密内容');
      } finally {
        await restored.close();
      }
    } finally {
      await copies.close();
      await store.close();
    }
  },
);

it('rejects a truncated manifest, cleans interrupted staging and recovers only a verifiably stale local lock', async () => {
  const point = await capture();
  const lock = join(repo.root, '.atlasdesk.lock');
  await mkdir(lock);
  const owner = join(lock, 'owner.json');
  await writeFile(owner, '{');
  await expect(repo.list()).rejects.toThrow(/locked/);
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  await once(child, 'close');
  await writeFile(owner, JSON.stringify({ host: hostname(), id: randomUUID(), pid: child.pid }));
  const interrupted = join(repo.root, '.capture-aB3456');
  await mkdir(interrupted);
  await writeFile(join(interrupted, 'partial'), 'uncommitted');
  const second = await capture();
  expect(await readdir(repo.root)).not.toContain('.capture-aB3456');
  await writeFile(join(repo.root, second.id, 'manifest.json'), '{"entries":[');
  expect((await repo.status()).invalid).toContain(second.id);
  await expect(repo.verify(second.id)).rejects.toThrow();
  await expect(repo.restore(second.id, join(folder.root, 'bad'))).rejects.toThrow();
  expect(await readdir(folder.root)).not.toContain('bad');
  expect(await repo.verify(point.id)).toMatchObject({ id: point.id });
});

it.runIf(process.platform === 'win32')(
  'fails safely when Windows exclusively locks a source file',
  async () => {
    const path = join(source.inbox, 'lock.txt');
    await writeFile(path, 'unchanged');
    const point = await capture();
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:ATLASDESK_LOCK_TEST_FILE,'Open','Read','None'); try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $f.Dispose() }",
      ],
      { env: { ...process.env, ATLASDESK_LOCK_TEST_FILE: path }, windowsHide: true },
    );
    const closed = once(child, 'close');
    const reader = createInterface({ input: child.stdout });
    try {
      expect(await Promise.race([once(reader, 'line'), closed.then(() => [])])).toEqual(['ready']);
      await expect(capture()).rejects.toMatchObject({
        code: expect.stringMatching(/EBUSY|EACCES|EPERM/),
      });
    } finally {
      child.stdin.end();
      await closed;
      reader.close();
    }
    expect(await readFile(path, 'utf8')).toBe('unchanged');
    expect(await repo.list()).toEqual([point]);
    expect(await repo.verify(point.id)).toMatchObject({ id: point.id });
  },
  20000,
);

it('flags a missing managed original, preserves old points without the index and never trusts it for restore', async () => {
  const store = await BoardStore.open(source.board);
  const id = randomUUID();
  try {
    await store.createManagedMarkdown({
      id,
      markdown: 'old note',
      name: 'old.md',
      x: 100,
      y: 100,
      expectedRevision: 0,
    });
  } finally {
    await store.close();
  }
  const first = await capture();
  const sidecar = join(repo.root, first.id, 'RECOVERY.txt');
  await writeFile(sidecar, 'invalid guidance');
  expect(await repo.verify(first.id)).toMatchObject({ id: first.id });
  await unlink(sidecar);
  await unlink(join(source.board, 'files', id, 'old.md'));
  const second = await capture();
  const index = await readFile(join(repo.root, second.id, 'RECOVERY.txt'), 'utf8');
  expect(index).toContain('原件缺失');
  const { data } = await repo.restore(first.id, join(folder.root, '旧恢复点'), source);
  expect(await readFile(join(data, 'Board', 'files', id, 'old.md'), 'utf8')).toBe('old note');
});
