import { createConnection } from 'node:net';
import { parseArgs } from 'node:util';
import { AgentGrantToken } from '@atlasdesk/shared';
import { endpointPath, organizeCapability, readConnection } from './connection.js';

async function main() {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      'tool-set': { type: 'string', default: 'full' },
      'grant-token': { type: 'string' },
    },
  });
  if (values['tool-set'] !== 'full' && values['tool-set'] !== 'organize')
    throw new Error('Use --tool-set full or --tool-set organize.');
  const directory = values['data-dir'] ?? process.env.ATLASDESK_DATA_DIR;
  if (!directory) throw new Error('Pass --data-dir <directory> or set ATLASDESK_DATA_DIR.');
  const connection = await readConnection(directory).catch(() => {
    throw new Error('Start AtlasDesk with the same --data-dir before connecting the MCP client.');
  });
  const token = values['grant-token'];
  if (
    token !== undefined &&
    (!AgentGrantToken.safeParse(token).success || values['tool-set'] !== 'full')
  )
    throw new Error('Invalid Agent authorization configuration.');
  const capability = Buffer.from(token ?? connection.capability, 'hex');

  const socket = createConnection(endpointPath(connection.endpoint));
  socket.once('connect', () => {
    socket.write(values['tool-set'] === 'organize' ? organizeCapability(capability) : capability);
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
