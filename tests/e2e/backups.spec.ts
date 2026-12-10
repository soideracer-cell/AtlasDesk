import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from '@playwright/test';
import {
  BoardState,
  DATA_HEALTH_PATH,
  DataHealthReport,
  NODES_PATH,
  isManagedFile,
} from '../../shared/src/index.js';
import { demoNodeId, temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

const server = fileURLToPath(new URL('../../server/dist/main.js', import.meta.url));

async function command(...args: string[]) {
  const { stdout } = await promisify(execFile)(process.execPath, [server, ...args], {
    windowsHide: true,
    timeout: 20_000,
  });
  return JSON.parse(stdout) as unknown;
}

test('backs up before desktop migration and verifies a CLI restore in a fresh server', async ({
  request,
}) => {
  test.setTimeout(60_000);
  const original = await temporaryBoard();
  const tools = await temporaryBoard(false);
  const inbox = join(tools.root, 'Inbox');
  const repo = join(tools.root, 'backups');
  const backupArgs = ['--backup-root', repo];
  const sourceArgs = [
    '--data-dir',
    original.root,
    '--tools-root',
    tools.root,
    '--import-root',
    inbox,
  ];
  const manifest = join(original.root, 'board.json');
  const legacy = await readFile(manifest);
  await mkdir(inbox);
  await writeFile(join(inbox, '合成测试.txt'), '离线收件箱');
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    app = await startBoard(original.root, {
      desktop: true,
      toolsRoot: tools.root,
      importRoot: inbox,
    });
    const points = (await command(...backupArgs, '--list-backups')) as {
      id: string;
      reason: string;
    }[];
    expect(points).toHaveLength(1);
    expect(points[0]?.reason).toBe('upgrade');
    const id = points[0]!.id;
    expect(await readFile(join(repo, id, 'data', 'Board', 'board.json'))).toEqual(legacy);
    expect(BoardState.parse(JSON.parse(await readFile(manifest, 'utf8'))).schemaVersion).toBe(9);
    const noteUrl = `${NODES_PATH}/${demoNodeId}/markdown`;
    const header = { Authorization: `Bearer ${app.token}` };
    const before = (await (await request.get(app.origin + noteUrl, { headers: header })).json())
      .markdown as string;
    expect(
      (
        await request.put(app.origin + noteUrl, {
          headers: header,
          data: { expectedRevision: 0, markdown: '升级后修改' },
        })
      ).ok(),
    ).toBe(true);
    await app.stop();
    app = await startBoard(original.root, {
      desktop: true,
      toolsRoot: tools.root,
      importRoot: inbox,
    });
    expect(await command(...backupArgs, '--list-backups')).toEqual(points);
    await app.stop();
    await expect(command(...sourceArgs, '--backup-now')).resolves.toMatchObject({
      reason: 'manual',
    });
    await expect(command(...backupArgs, '--verify-backup', id)).resolves.toMatchObject({ id });
    const restore = (await command(
      ...backupArgs,
      '--restore-backup',
      id,
      '--restore-to',
      join(tools.root, '恢复副本'),
    )) as { data: string };
    expect(await readFile(join(restore.data, 'Inbox', '合成测试.txt'), 'utf8')).toBe('离线收件箱');
    app = await startBoard(join(restore.data, 'Board'));
    const restored = await request.get(app.origin + noteUrl, {
      headers: { Authorization: `Bearer ${app.token}` },
    });
    expect(await restored.json()).toMatchObject({ markdown: before });
  } finally {
    await app?.stop();
    await Promise.all([original.dispose(), tools.dispose()]);
  }
});

test('takes an opt-in scheduled point from a running server and honors its interval on restart', async () => {
  const original = await temporaryBoard();
  const tools = await temporaryBoard(false);
  const repo = join(tools.root, 'backups');
  await writeFile(join(tools.root, 'backup-settings.json'), '{"intervalHours":1}');
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  const count = async () =>
    (await readdir(repo).catch(() => [])).filter((name) => /^[0-9a-f-]{36}$/.test(name));
  try {
    app = await startBoard(original.root, { toolsRoot: tools.root });
    await expect.poll(async () => (await count()).length, { timeout: 12_000 }).toBe(1);
    await app.stop();
    const [id] = await count();
    await expect(command('--backup-root', repo, '--list-backups')).resolves.toMatchObject([
      { id, reason: 'scheduled' },
    ]);
    app = await startBoard(original.root, { toolsRoot: tools.root });
    await expect(command('--backup-root', repo, '--verify-backup', id!)).resolves.toMatchObject({
      id,
    });
    await app.stop();
    expect(await count()).toEqual([id]);
  } finally {
    await app?.stop();
    await Promise.all([original.dispose(), tools.dispose()]);
  }
});

test('displays read-only health for an active board and diagnoses a broken manifest offline', async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const original = await temporaryBoard();
  const tools = await temporaryBoard(false);
  const raw = join(original.root, 'board.json');
  const flags = ['--data-dir', original.root, '--tools-root', tools.root];
  let app: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    const first = (await command(...flags, '--backup-incremental')) as {
      id: string;
      mode: string;
      writtenFiles: number;
    };
    expect(first.mode).toBe('incremental');
    expect(first.writtenFiles).toBeGreaterThan(1);
    const second = await command(...flags, '--backup-incremental');
    expect(second).toMatchObject({ mode: 'incremental', writtenBytes: 0, writtenFiles: 0 });
    app = await startBoard(original.root, { toolsRoot: tools.root });
    const before = await readFile(raw);
    const board = BoardState.parse(JSON.parse(before.toString('utf8')));
    const node = board.nodes.find(({ id }) => id === demoNodeId);
    if (!node || !isManagedFile(node)) throw new Error('Expected migrated fixture note');
    await unlink(join(original.root, 'files', node.id, node.name));
    const orphan = `${randomUUID()}.bin`;
    await writeFile(join(original.root, 'assets', orphan), 'synthetic orphan');
    expect((await request.get(app.origin + DATA_HEALTH_PATH)).status()).toBe(401);
    await page.goto(app.origin);
    await connect(page, app.token);
    await page.getByRole('button', { name: '画布菜单' }).click();
    await page.getByRole('button', { name: '数据健康' }).click();
    const dialog = page.getByRole('dialog', { name: '数据健康' });
    await expect(dialog.getByText('2 个恢复点', { exact: false })).toBeVisible();
    await expect(
      dialog.getByText(`Board/files/${node.id}/${node.name}`, { exact: true }),
    ).toBeVisible();
    await expect(dialog.getByText(`Board/assets/${orphan}`, { exact: true })).toBeVisible();
    expect(await readFile(raw)).toEqual(before);
    await app.stop();
    await writeFile(raw, '{broken');
    const offline = DataHealthReport.parse(await command(...flags, '--data-health'));
    expect(offline.issues).toContainEqual({ kind: 'corrupt-manifest', path: 'Board/board.json' });
    expect(await readFile(raw, 'utf8')).toBe('{broken');
  } finally {
    await app?.stop();
    await Promise.all([original.dispose(), tools.dispose()]);
  }
});
