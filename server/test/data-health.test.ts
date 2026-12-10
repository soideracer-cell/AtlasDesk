import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DataHealthReport } from '@atlasdesk/shared';
import { expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { captureInventory } from '../src/storage/backup-files.js';
import { BackupRepository, BackupSettings } from '../src/storage/backups.js';
import { BoardStore } from '../src/storage/board-store.js';
import { scanDataHealth } from '../src/storage/data-health.js';

it('reports a broken manifest, missing reference and orphan without changing any data files', async () => {
  const folder = await temporaryBoard(false);
  const source = {
    board: join(folder.root, 'Board'),
    settings: folder.root,
    inbox: join(folder.root, 'Inbox'),
  };
  const repo = new BackupRepository(join(folder.root, 'backups'), BackupSettings.parse({}));
  const id = randomUUID();
  const orphan = `${randomUUID()}.png`;
  const corrupt = randomUUID();
  try {
    await mkdir(source.inbox);
    await writeFile(join(source.inbox, '待导入.txt'), '原样保留');
    const store = await BoardStore.open(source.board, { init: true });
    let note: string;
    let boardId: string;
    try {
      await store.createManagedMarkdown({
        id,
        name: '健康检查.md',
        markdown: '数据健康',
        x: 50,
        y: 60,
        expectedRevision: 0,
      });
      note = await store.managedPath(id);
      boardId = store.read().boardId;
    } finally {
      await store.close();
    }
    const point = await repo.create(source, boardId, '0.5.0-dev', 'manual');
    const damaged = join(source.board, 'boards', corrupt);
    await mkdir(damaged, { recursive: true });
    await writeFile(join(damaged, 'board.json'), '[broken');
    await writeFile(join(source.board, 'assets', orphan), '不属于任何卡片');
    await unlink(note);

    const contents = async () =>
      Promise.all(
        (await captureInventory(source)).map(async ({ path, absolute, info }) => [
          path,
          info.isFile() ? (await readFile(absolute)).toString('hex') : 'directory',
        ]),
      );
    const before = await contents();
    const beforeBoardEntries = await readdir(source.board);
    const beforeRepositoryEntries = await readdir(repo.root);
    const health = DataHealthReport.parse(await scanDataHealth(source, repo));
    expect(health.issues).toEqual(
      expect.arrayContaining([
        { kind: 'missing-reference', path: `Board/files/${id}/健康检查.md`, nodeId: id },
        { kind: 'orphan-file', path: `Board/assets/${orphan}` },
        { kind: 'corrupt-manifest', path: `Board/boards/${corrupt}/board.json` },
      ]),
    );
    expect(health.backups).toMatchObject({ points: 1, latest: { id: point.id, mode: 'full' } });
    expect(health.areas).toContainEqual({
      area: 'inbox',
      files: 1,
      bytes: Buffer.byteLength('原样保留'),
    });
    expect(await contents()).toEqual(before);
    expect(await readdir(source.board)).toEqual(beforeBoardEntries);
    expect(await readdir(repo.root)).toEqual(beforeRepositoryEntries);
  } finally {
    await folder.dispose();
  }
});

it('does not flag a legacy asset held by a deleted card as orphaned', async () => {
  const folder = await temporaryBoard(false);
  const source = { board: folder.root, settings: folder.root };
  const repo = new BackupRepository(join(folder.root, 'backups'), BackupSettings.parse({}));
  let store: BoardStore | undefined;
  try {
    store = await BoardStore.open(source.board, { init: true });
    const board = store.read();
    await store.close();
    const id = randomUUID();
    const assetId = randomUUID();
    const manifest = join(folder.root, 'board.json');
    const asset = join(folder.root, 'assets', `${assetId}.png`);
    await writeFile(asset, '保留的图标字节');
    await writeFile(
      manifest,
      JSON.stringify({
        ...board,
        nodes: [
          {
            kind: 'link',
            id,
            x: 20,
            y: 30,
            width: 200,
            height: 90,
            zoneId: null,
            url: 'https://example.test/',
            title: '待删除网站',
            favicon: { id: assetId, ext: 'png' },
          },
        ],
      }),
    );
    store = await BoardStore.open(folder.root);
    await store.deleteNode(id, 0);
    await unlink(join(folder.root, 'board.json.bak'));
    expect((await scanDataHealth(source, repo)).issues).toEqual([]);
    expect(await readFile(asset, 'utf8')).toBe('保留的图标字节');
  } finally {
    await store?.close();
    await folder.dispose();
  }
});
