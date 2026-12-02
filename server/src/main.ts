import { randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_API_PORT, DEV_UI_PORT, LOOPBACK_HOST } from '@atlasdesk/shared';
import { buildApp } from './app.js';
import { BoardStore } from './storage/board-store.js';
import { privateDataDirectory } from './storage/paths.js';

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: String(DEFAULT_API_PORT) },
      dev: { type: 'boolean', default: false },
      'data-dir': { type: 'string' },
      init: { type: 'boolean', default: false },
      'enable-link-preview': { type: 'boolean', default: false },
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
  const store = await BoardStore.open(privateDirectory, { init: values.init });
  const uiToken = randomBytes(32).toString('base64url');
  const agentToken = randomBytes(32).toString('base64url');
  const app = buildApp({
    allowedHosts,
    staticRoot,
    store,
    uiToken,
    agentToken,
    preview: { enabled: values['enable-link-preview'] },
  });
  const address = await app.listen({ host: LOOPBACK_HOST, port }).catch(async (error: unknown) => {
    await app.close();
    throw error;
  });
  const stop = () => {
    void app.close().catch(reportError);
  };

  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log(`AtlasDesk listening at ${address}`);
  // Only the interactive startup terminal receives the credentials.
  console.log(`UI token: ${uiToken}`);
  console.log(`Agent token: ${agentToken}`);
}

function reportError(error: unknown) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

void main().catch(reportError);
