import { randomBytes } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_API_PORT, DEV_UI_PORT, LOOPBACK_HOST } from '@atlasdesk/shared';
import { buildApp } from './app.js';
import { listenForMcp } from './mcp/connection.js';
import { RasterSlots } from './media/raster.js';
import { BoardLibrary } from './storage/board-library.js';
import { BoardStore } from './storage/board-store.js';
import { DESKTOP_CONNECTION_FILE, LOCK_NAME } from './storage/directory-lock.js';
import { allowFileImports } from './storage/import-directory.js';
import { privateDataDirectory } from './storage/paths.js';
import { revealWindowsFile, windowsProxyFor } from './windows/desktop.js';
import { openExternalCopy } from './windows/external-tools.js';

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: String(DEFAULT_API_PORT) },
      dev: { type: 'boolean', default: false },
      desktop: { type: 'boolean', default: false },
      'data-dir': { type: 'string' },
      'tools-root': { type: 'string' },
      'import-root': { type: 'string' },
      init: { type: 'boolean', default: false },
      'recover-legacy-lock': { type: 'boolean', default: false },
      'enable-link-preview': { type: 'boolean', default: false },
      'disable-auto-link-preview': { type: 'boolean', default: false },
    },
  });

  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('--port must be an integer between 1 and 65535.');
  }
  const dataDirectory = values['data-dir'] ?? process.env.ATLASDESK_DATA_DIR;
  if (!dataDirectory) throw new Error('Pass --data-dir <directory> or set ATLASDESK_DATA_DIR.');

  const allowedHosts = [new URL(`http://${LOOPBACK_HOST}:${port}`).host];
  let staticRoot: string | undefined;
  if (values.dev) {
    allowedHosts.push(`${LOOPBACK_HOST}:${DEV_UI_PORT}`);
  } else {
    const frontendDist = new URL('../../frontend/dist/', import.meta.url);
    staticRoot = fileURLToPath(frontendDist);
    await access(new URL('index.html', frontendDist)).catch(() => {
      throw new Error('Frontend build is missing. Run pnpm build before starting AtlasDesk.');
    });
  }

  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const privateDirectory = await privateDataDirectory(
    dataDirectory,
    staticRoot ? [workspace, staticRoot] : [workspace],
  );
  const toolsRoot = resolve(values['tools-root'] ?? privateDirectory);
  const importDirectory =
    values['import-root'] === undefined
      ? undefined
      : await allowFileImports(values['import-root'], privateDirectory);
  const store = await BoardStore.open(privateDirectory, {
    init: values.init,
    recoverLegacyLock: values['recover-legacy-lock'],
  });
  const slots = new RasterSlots();
  const uiToken = randomBytes(32).toString('base64url');
  const desktopKey =
    values.desktop && !values.dev ? randomBytes(32).toString('base64url') : undefined;
  const launcher = fileURLToPath(
    new URL(values.dev ? './mcp/main.ts' : './mcp/main.js', import.meta.url),
  );
  const agentSetup = (board: BoardStore, directory: string) => ({
    name: `atlasdesk-${board.read().boardId.replaceAll('-', '').slice(0, 12)}`,
    command: process.execPath,
    args: [
      ...(values.dev ? ['--import', import.meta.resolve('tsx')] : []),
      launcher,
      '--data-dir',
      directory,
    ],
    fileImportEnabled: importDirectory !== undefined,
  });
  const library = new BoardLibrary(
    privateDirectory,
    store.read().boardId,
    async (directory, id) => {
      const selected = await BoardStore.open(directory);
      try {
        if (selected.read().boardId !== id)
          throw new Error('Board content and folder IDs do not match.');
        const closeMcp = await listenForMcp(directory, selected, importDirectory, slots);
        return {
          store: selected,
          agentSetup: agentSetup(selected, directory),
          close: async () => {
            try {
              await closeMcp();
            } finally {
              await selected.close();
            }
          },
        };
      } catch (error) {
        await selected.close();
        throw error;
      }
    },
  );
  const app = buildApp({
    allowedHosts,
    staticRoot,
    store,
    slots,
    uiToken,
    desktopKey,
    library,
    autoPreview: !values['disable-auto-link-preview'],
    agentSetup: agentSetup(store, privateDirectory),
    preview: {
      enabled: values['enable-link-preview'],
      proxyFor: process.platform === 'win32' ? windowsProxyFor : undefined,
    },
    revealFile: process.platform === 'win32' ? revealWindowsFile : undefined,
    openAttachment:
      process.platform === 'win32'
        ? (path, format) => openExternalCopy(toolsRoot, format, path)
        : undefined,
  });
  const closeMcp = await listenForMcp(privateDirectory, store, importDirectory, slots).catch(
    async (error: unknown) => {
      await app.close();
      throw error;
    },
  );
  const stop = async () => {
    try {
      await closeMcp();
    } finally {
      await app.close();
    }
  };
  const address = await app.listen({ host: LOOPBACK_HOST, port }).catch(async (error: unknown) => {
    await stop();
    throw error;
  });
  if (desktopKey) {
    await writeFile(
      join(privateDirectory, LOCK_NAME, DESKTOP_CONNECTION_FILE),
      `${address}\n${desktopKey}\n`,
      {
        flag: 'wx',
        mode: 0o600,
      },
    ).catch(async (error: unknown) => {
      await stop();
      throw error;
    });
  }
  let stopping: Promise<void> | undefined;
  const onSignal = () => {
    stopping ??= stop().catch(reportError);
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (process.platform === 'win32') process.once('SIGHUP', onSignal);
  console.log(`AtlasDesk listening at ${address}`);
  // Only the interactive startup terminal receives the credentials.
  console.log(`UI token: ${uiToken}`);
}

function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

void main().catch(reportError);
