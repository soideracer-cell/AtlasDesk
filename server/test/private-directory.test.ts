import { mkdir, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { privateDataDirectory } from '../src/storage/paths.js';

let fixture: Awaited<ReturnType<typeof temporaryBoard>>;
let workspace: string;

beforeEach(async () => {
  fixture = await temporaryBoard(false);
  workspace = join(fixture.root, 'workspace');
  await mkdir(workspace);
});

afterEach(async () => {
  await fixture.dispose();
});

it('rejects the workspace and an uncreated data directory beneath it', async () => {
  await expect(privateDataDirectory(workspace, [workspace])).rejects.toThrow(
    /outside the AtlasDesk workspace/,
  );
  const nested = join(workspace, 'frontend', 'dist', 'private-board');
  await expect(privateDataDirectory(nested, [workspace])).rejects.toThrow(
    /outside the AtlasDesk workspace/,
  );
  await expect(realpath(nested)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('allows a distinct sibling path with a common textual prefix', async () => {
  const sibling = join(fixture.root, 'workspace-my-board');
  await expect(privateDataDirectory(sibling, [workspace])).resolves.toBe(
    join(await realpath(fixture.root), 'workspace-my-board'),
  );
});

it('checks the physical target of directory links in both directions', async () => {
  const outside = join(fixture.root, 'outside');
  await mkdir(outside);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  const pointsOut = join(workspace, 'alias');
  const pointsIn = join(fixture.root, 'points-in');
  await symlink(outside, pointsOut, kind);
  await symlink(workspace, pointsIn, kind);
  await expect(privateDataDirectory(join(pointsOut, 'board'), [workspace])).rejects.toThrow(
    /outside the AtlasDesk workspace/,
  );
  await expect(privateDataDirectory(join(pointsIn, 'board'), [workspace])).rejects.toThrow(
    /outside the AtlasDesk workspace/,
  );
});

it('also rejects the physical root of static assets if it is outside the workspace', async () => {
  const staticOutput = join(fixture.root, 'external-output');
  await mkdir(staticOutput);
  const staticRoot = join(workspace, 'dist');
  await symlink(staticOutput, staticRoot, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(
    privateDataDirectory(join(staticOutput, 'private-board'), [workspace, staticRoot]),
  ).rejects.toThrow(/outside the AtlasDesk workspace/);
});
