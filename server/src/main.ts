import { randomBytes } from 'node:crypto';
import { access, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_API_PORT, DEV_UI_PORT, LOOPBACK_HOST } from '@atlasdesk/shared';
import { buildApp } from './app.js';
import {
  backupOptions,
  markVersion,
  prepareUpgrade,
  readBackupSettings,
  runBackupCommand,
  scheduleBackups,
  serverVersion,
} from './backup-cli.js';
import { listenForMcp } from './mcp/connection.js';
import { AgentRegistry } from './mcp/agent-registry.js';
import { RasterSlots } from './media/raster.js';
import { BoardLibrary } from './storage/board-library.js';
import { BackupRepository, assertBackupLocation } from './storage/backups.js';
import { BoardStore } from './storage/board-store.js';
import { scanDataHealth } from './storage/data-health.js';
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
      'desktop-host': { type: 'boolean', default: false },
      'data-dir': { type: 'string' },
      'tools-root': { type: 'string' },
      'import-root': { type: 'string' },
      init: { type: 'boolean', default: false },
      'recover-legacy-lock': { type: 'boolean', default: false },
      'enable-link-preview': { type: 'boolean', default: false },
      'disable-auto-link-preview': { type: 'boolean', default: false },
      ...backupOptions,
    },
  });

  const hosted = values['desktop-host'];
  if (hosted && (!values.desktop || values.dev || process.stdin.isTTY))
    throw new Error('--desktop-host requires --desktop and a private stdin pipe.');
  const host: { gone: boolean; requestShutdown?: () => void } = { gone: false };
  if (hosted) {
    // Install before the first await so closing the host during startup also cleans up.
    const ownerLost = () => {
      host.gone = true;
      host.requestShutdown?.();
    };
    process.stdin.once('end', ownerLost);
    process.stdin.once('error', ownerLost);
    process.stdin.resume();
  }

  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('--port must be an integer between 1 and 65535.');
  }
  const dataDirectory = values['data-dir'] ?? process.env.ATLASDESK_DATA_DIR;
  const requestedBackup = values['backup-root'] ?? process.env.ATLASDESK_BACKUP_DIR;
  if (!dataDirectory && !requestedBackup)
    throw new Error('Pass --data-dir <directory> or --backup-root for a backup command.');

  const workspace = fileURLToPath(new URL('../../', import.meta.url));
  const privateDirectory =
    dataDirectory && (await privateDataDirectory(dataDirectory, [workspace]));
  const toolsRoot = values['tools-root']
    ? resolve(values['tools-root'])
    : privateDirectory || undefined;
  const backupRoot = await privateDataDirectory(requestedBackup ?? join(toolsRoot!, 'backups'), [
    workspace,
  ]);
  const needsPolicy =
    !values['list-backups'] &&
    !values['verify-backup'] &&
    !values['restore-backup'] &&
    !values['data-health'];
  const policy = await readBackupSettings(needsPolicy ? toolsRoot : undefined);
  const repo = new BackupRepository(backupRoot, policy);
  const inbox =
    values['import-root'] === undefined
      ? undefined
      : values['data-health']
        ? await privateDataDirectory(values['import-root'], [workspace])
        : await realpath(values['import-root']);
  const source =
    privateDirectory && toolsRoot
      ? { board: privateDirectory, settings: toolsRoot, inbox }
      : undefined;
  const destination =
    values['restore-to'] && (await privateDataDirectory(values['restore-to'], [workspace]));
  if (await runBackupCommand(values, repo, serverVersion, source, destination || undefined)) return;
  if (!source) throw new Error('Pass --data-dir <directory> or set ATLASDESK_DATA_DIR.');
  if (values.desktop || policy.intervalHours) assertBackupLocation(backupRoot, source);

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
    await privateDataDirectory(source.board, [staticRoot]);
    if (values.desktop || policy.intervalHours)
      await privateDataDirectory(backupRoot, [staticRoot]);
  }

  const importDirectory =
    inbox === undefined ? undefined : await allowFileImports(inbox, source.board);
  const store = await BoardStore.open(source.board, {
    init: values.init,
    recoverLegacyLock: values['recover-legacy-lock'],
    beforeMigration:
      values.desktop && !values.dev
        ? async ({ boardId }) => {
            try {
              await prepareUpgrade(source, repo, serverVersion, boardId);
            } catch (cause) {
              throw new Error(
                `AtlasDesk upgrade backup failed: ${cause instanceof Error ? cause.message : 'backup unavailable'}`,
                { cause },
              );
            }
          }
        : undefined,
  });
  const handoffProtectedRoots = [
    workspace,
    source.board,
    source.settings,
    backupRoot,
    ...(inbox ? [inbox] : []),
  ];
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
  const agentRegistry = await AgentRegistry.open(source.board, store.read().boardId).catch(
    async (error: unknown) => {
      await store.close();
      throw error;
    },
  );
  const library: BoardLibrary = new BoardLibrary(
    source.board,
    store.read().boardId,
    async (directory, id) => {
      const selected = await BoardStore.open(directory);
      try {
        if (selected.read().boardId !== id)
          throw new Error('Board content and folder IDs do not match.');
        const registry = await AgentRegistry.open(directory, id);
        const closeMcp = await listenForMcp(directory, selected, importDirectory, slots, {
          registry,
          library,
          defaultStore: store,
          handoffProtectedRoots,
        });
        return {
          store: selected,
          agentSetup: agentSetup(selected, directory),
          agentRegistry: registry,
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
    importDirectory,
    allowedHosts,
    staticRoot,
    store,
    slots,
    uiToken,
    desktopKey,
    library,
    autoPreview: !values['disable-auto-link-preview'],
    agentSetup: agentSetup(store, source.board),
    agentRegistry,
    inspectData: () => scanDataHealth(source, repo),
    preview: {
      enabled: values['enable-link-preview'],
      proxyFor: process.platform === 'win32' ? windowsProxyFor : undefined,
    },
    revealFile: process.platform === 'win32' ? revealWindowsFile : undefined,
    openAttachment:
      process.platform === 'win32'
        ? (path, format) => openExternalCopy(source.settings, format, path)
        : undefined,
  });
  const closeMcp = await listenForMcp(source.board, store, importDirectory, slots, {
    registry: agentRegistry,
    library,
    defaultStore: store,
    handoffProtectedRoots,
  }).catch(async (error: unknown) => {
    await app.close();
    throw error;
  });
  let stopBackups: (() => Promise<void>) | undefined;
  const stop = async () => {
    try {
      await stopBackups?.();
    } finally {
      try {
        await closeMcp();
      } finally {
        await app.close();
      }
    }
  };
  // Published descriptors for previously shared boards make existing STDIO
  // configurations work at startup, even while the UI stays on the default board.
  const sharedEndpointsReady = await library.restoreSharedEndpoints().catch(() => false);
  if (!sharedEndpointsReady) console.error('Some shared boards could not be opened at startup.');
  const address = await app.listen({ host: LOOPBACK_HOST, port }).catch(async (error: unknown) => {
    await stop();
    throw error;
  });
  if (desktopKey) {
    await writeFile(
      join(source.board, LOCK_NAME, DESKTOP_CONNECTION_FILE),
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
  if (values.desktop && !values.dev)
    await markVersion(repo, store.read().boardId, serverVersion).catch(async (error: unknown) => {
      await stop();
      throw error;
    });
  if (policy.intervalHours > 0) {
    const capture = () =>
      library.captureForBackup(store, () =>
        repo.create(source, store.read().boardId, serverVersion, 'scheduled'),
      );
    stopBackups = scheduleBackups(
      repo,
      store.read().boardId,
      policy.intervalHours,
      () => (importDirectory ? importDirectory.runImport(capture) : capture()),
      (error) =>
        console.error(
          'Scheduled AtlasDesk backup failed:',
          error instanceof Error ? error.message : error,
        ),
    );
  }
  let stopping: Promise<void> | undefined;
  const onSignal = () => {
    if (hosted) process.stdin.pause();
    stopping ??= stop().catch(reportError);
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  if (process.platform === 'win32') process.once('SIGHUP', onSignal);
  host.requestShutdown = onSignal;
  if (host.gone) return onSignal();
  console.log(`AtlasDesk listening at ${address}`);
  // Only the interactive startup terminal receives the credentials.
  if (!hosted) console.log(`UI token: ${uiToken}`);
}

function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

void main().catch(reportError);
