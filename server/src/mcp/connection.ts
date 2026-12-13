import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import type { RasterSlots } from '../media/raster.js';
import type { BoardStore } from '../storage/board-store.js';
import type { BoardLibrary } from '../storage/board-library.js';
import { LOCK_NAME, MCP_CONNECTION_FILE } from '../storage/directory-lock.js';
import type { ImportDirectory } from '../storage/import-directory.js';
import { checkedFile } from '../storage/paths.js';
import { diagnosticsFor } from './diagnostics.js';
import { createBoardMcp } from './tools.js';
import { AttachmentCopies } from './attachment-copies.js';
import type { AgentRegistry } from './agent-registry.js';

const Connection = z.strictObject({
  endpoint: z.string().regex(/^[0-9a-f]{32}$/),
  capability: z.string().regex(/^[0-9a-f]{64}$/),
});
const capabilityBytes = 32;

export function organizeCapability(capability: Buffer) {
  return createHmac('sha256', capability).update('atlasdesk:tool-set:organize').digest();
}

export function endpointPath(id: string) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\atlasdesk-${id}`
    : join(tmpdir(), `atlasdesk-${id}.sock`);
}

export async function readConnection(dataDirectory: string) {
  const root = await realpath(dataDirectory);
  const lock = join(root, LOCK_NAME);
  if (!(await lstat(lock)).isDirectory()) throw new Error('Invalid board lock');
  const path = await checkedFile(root, lock, MCP_CONNECTION_FILE);
  if ((await lstat(path)).size > 512) throw new Error('Invalid MCP discovery file');
  return Connection.parse(JSON.parse(await readFile(path, 'utf8')));
}

export async function listenForMcp(
  root: string,
  store: BoardStore,
  importDirectory?: ImportDirectory,
  rasterSlots?: RasterSlots,
  options: {
    registry?: AgentRegistry;
    library?: BoardLibrary;
    defaultStore?: BoardStore;
    handoffProtectedRoots?: string[];
    handoffRetentionMs?: number;
  } = {},
) {
  const connection = {
    endpoint: randomBytes(16).toString('hex'),
    capability: randomBytes(capabilityBytes).toString('hex'),
  };
  const capability = Buffer.from(connection.capability, 'hex');
  const organizeKey = organizeCapability(capability);
  const diagnostics = diagnosticsFor(store);
  const copies =
    options.registry &&
    (await AttachmentCopies.open(
      root,
      options.handoffProtectedRoots ?? [],
      options.handoffRetentionMs,
    ));
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
    const authenticate = () => {
      const presented = socket.read(capabilityBytes) as Buffer | null;
      if (!presented) return;
      socket.off('readable', authenticate);
      const organize = timingSafeEqual(presented, organizeKey);
      const full = timingSafeEqual(presented, capability);
      const grant = !organize && !full ? options.registry?.findToken(presented) : undefined;
      if (!organize && !full && !grant) {
        socket.destroy();
        return;
      }
      let session: ReturnType<AgentRegistry['openConnection']> | undefined;
      try {
        session = options.registry?.openConnection(
          grant ? 'scoped' : organize ? 'organize' : 'full',
          grant,
        );
      } catch {
        socket.destroy();
        return;
      }
      socket.setTimeout(0);
      const knownTools = new Set<string>();
      const meter = diagnostics.open(knownTools);
      const mcp = createBoardMcp(store, importDirectory, rasterSlots, {
        organize,
        knownTools,
        internalRetry: meter.internalRetry,
        access: session?.access,
        library: options.library,
        defaultStore: options.defaultStore,
        attachmentCopies: copies,
      });
      const transport = new StdioServerTransport(socket, socket, {
        maxBufferSize: 2 * 1024 * 1024,
      });
      const observed: Transport = {
        start() {
          transport.onmessage = (message) => {
            meter.receive(message);
            observed.onmessage?.(message);
          };
          transport.onclose = observed.onclose;
          transport.onerror = observed.onerror;
          return transport.start();
        },
        send(message) {
          meter.send(message);
          return transport.send(message);
        },
        close: () => transport.close(),
      };
      socket.once('close', () => {
        session?.close();
        void copies?.sweep();
        meter.close();
        void mcp.close().catch(() => undefined);
      });
      void mcp.connect(observed).then(
        () => socket.resume(),
        () => socket.destroy(),
      );
    };
    socket.on('readable', authenticate);
  });
  server.maxConnections = 16;
  const close = async () => {
    try {
      await new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      });
    } finally {
      await copies?.close();
    }
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpointPath(connection.endpoint), () => {
      server.off('error', reject);
      resolve();
    });
  }).catch(async (error: unknown) => {
    await copies?.close();
    throw error;
  });
  try {
    await writeFile(join(root, LOCK_NAME, MCP_CONNECTION_FILE), JSON.stringify(connection), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    await close();
    throw error;
  }
  return close;
}
