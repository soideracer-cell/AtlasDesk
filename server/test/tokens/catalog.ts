import assert from 'node:assert/strict';
import { temporaryBoard } from '../../../tests/fixtures/temporary-board.js';
import { BoardStore } from '../../src/storage/board-store.js';
import { listenForMcp } from '../../src/mcp/connection.js';
import { launchMcp } from '../mcp-client.js';
import { discovery, jsonMeasure } from './measure.js';
const { root, dispose } = await temporaryBoard();
const store = await BoardStore.open(root);
const close = await listenForMcp(root, store);
try {
  for (const set of ['full', 'organize']) {
    const session = await launchMcp({
      command: process.execPath,
      args: ['server/dist/mcp/main.js', '--data-dir', root, '--tool-set', set],
    });
    try {
      const { list, names, descriptions, schemas } = await discovery(session.client);
      console.log(set, { list, names, descriptions, schemas });
      assert(list.tokens <= (set === 'full' ? 5500 : 4000));
      if (process.argv.includes('--detail')) {
        const { tools } = await session.client.listTools();
        console.log(tools.map((t) => [t.name, jsonMeasure(t.inputSchema).tokens]));
      }
    } finally {
      await session.close();
    }
  }
} finally {
  await close();
  await store.close();
  await dispose();
}
