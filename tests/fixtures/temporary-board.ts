import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const demoNodeId = '123e4567-e89b-42d3-a456-426614174001';
export const demoNote = '123e4567-e89b-42d3-a456-426614174002.md';

export async function temporaryBoard(seed = true) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'atlasdesk-board-'));
  const dispose = () => rm(root, { recursive: true, force: true });
  if (seed) {
    try {
      await cp(fileURLToPath(new URL('./m1-board/', import.meta.url)), root, {
        recursive: true,
      });
    } catch (error) {
      await dispose();
      throw error;
    }
  }
  return { root, dispose };
}
