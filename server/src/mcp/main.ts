import { createConnection } from 'node:net';
import { parseArgs } from 'node:util';
import { endpointPath, readConnection } from './connection.js';

async function main() {
  const { values } = parseArgs({ options: { 'data-dir': { type: 'string' } } });
  const directory = values['data-dir'] ?? process.env.ATLASDESK_DATA_DIR;
  if (!directory) throw new Error('Pass --data-dir <directory> or set ATLASDESK_DATA_DIR.');
  const connection = await readConnection(directory).catch(() => {
    throw new Error('Start AtlasDesk with the same --data-dir before connecting the MCP client.');
  });

  const socket = createConnection(endpointPath(connection.endpoint));
  socket.once('connect', () => {
    socket.write(Buffer.from(connection.capability, 'hex'));
    process.stdin.pipe(socket);
    socket.pipe(process.stdout, { end: false });
  });
  socket.once('error', () => fail(new Error('AtlasDesk MCP connection lost or unavailable.')));
  socket.once('close', () => {
    process.stdin.unpipe(socket);
    process.stdin.pause();
  });
}

function fail(error: unknown) {
  console.error(error instanceof Error ? error.message : 'AtlasDesk MCP startup failed.');
  process.exitCode = 1;
}

void main().catch(fail);
