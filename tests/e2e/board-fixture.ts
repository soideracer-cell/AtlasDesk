import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm, rmdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, test as base, type Page } from '@playwright/test';
import { temporaryBoard } from '../fixtures/temporary-board.js';

const host = '127.0.0.1';
const entryPoint = fileURLToPath(new URL('../../server/dist/main.js', import.meta.url));
const offlinePreload = new URL('../fixtures/block-server-egress.mjs', import.meta.url).href;

export async function findPort() {
  const socket = createServer();
  socket.listen(0, host);
  await once(socket, 'listening');
  const address = socket.address();
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  if (!address || typeof address === 'string')
    throw new Error('Could not find a loopback test port');
  return address.port;
}

export async function startBoard(
  directory: string,
  {
    init = false,
    offline = false,
    desktop = false,
    importRoot,
    toolsRoot,
    port: requestedPort,
  }: {
    init?: boolean;
    offline?: boolean;
    desktop?: boolean;
    importRoot?: string;
    toolsRoot?: string;
    port?: number;
  } = {},
) {
  const port = requestedPort ?? (await findPort());
  const origin = `http://${host}:${port}`;
  const child = spawn(
    process.execPath,
    [
      ...(offline ? ['--import', offlinePreload] : []),
      entryPoint,
      '--port',
      String(port),
      '--data-dir',
      directory,
      ...(init ? ['--init'] : []),
      ...(desktop ? ['--desktop'] : []),
      ...(offline ? [] : ['--disable-auto-link-preview']),
      ...(importRoot ? ['--import-root', importRoot] : []),
      ...(toolsRoot ? ['--tools-root', toolsRoot] : []),
      ...(offline ? ['--enable-link-preview'] : []),
    ],
    { windowsHide: true },
  );
  const exited = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr = (stderr + text).slice(-4000);
  });
  const lines = createInterface({ input: child.stdout });

  async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    await exited;
  }

  try {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const credentials = await Promise.race([
        (async () => {
          for await (const line of lines) {
            if (line.startsWith('UI token: ')) return { token: line.slice('UI token: '.length) };
          }
          await exited;
          throw new Error(`AtlasDesk exited during startup: ${stderr.trim()}`);
        })(),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(
            () => reject(new Error('AtlasDesk did not start within 10 seconds')),
            10_000,
          );
        }),
      ]);
      return { origin, ...credentials, stop };
    } finally {
      clearTimeout(timeout);
    }
  } catch (error) {
    await stop().catch(() => undefined);
    throw error;
  } finally {
    lines.close();
  }
}

export async function clearTestLock(directory: string) {
  const lock = join(directory, '.atlasdesk.lock');
  await rm(join(lock, 'mcp.json'), { force: true });
  await rm(join(lock, 'desktop.txt'), { force: true });
  await unlink(join(lock, 'owner.json'));
  await rmdir(lock);
}

export async function connect(page: Page, token: string) {
  await page.getByLabel('UI token').fill(token);
  await page.getByRole('button', { name: '连接画布' }).click();
  await expect(page.getByRole('region', { name: '画布' })).toBeVisible();
}

export const test = base.extend<{
  fixtureBoard: { root: string; app: Awaited<ReturnType<typeof startBoard>> };
}>({
  // Playwright uses the destructured argument to discover fixture dependencies.
  // eslint-disable-next-line no-empty-pattern
  fixtureBoard: async ({}, use) => {
    const directory = await temporaryBoard();
    try {
      const app = await startBoard(directory.root);
      try {
        await use({ root: directory.root, app });
      } finally {
        await app.stop();
      }
    } finally {
      await directory.dispose();
    }
  },
});
