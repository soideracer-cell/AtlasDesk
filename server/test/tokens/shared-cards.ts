import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BoardState } from '@atlasdesk/shared';
import { temporaryBoard } from '../../../tests/fixtures/temporary-board.js';
import type { DiskOperations } from '../../src/storage/atomic-write.js';
import { fileStamp } from '../../src/storage/managed-files.js';
import { BoardStore } from '../../src/storage/board-store.js';
import { AgentRegistry } from '../../src/mcp/agent-registry.js';
import { listenForMcp } from '../../src/mcp/connection.js';
import { launchMcp } from '../mcp-client.js';
import { fixture, id, writeFixture, noteText } from './fixture.js';

export async function withSharedCards(
  long: boolean,
  run: (context: {
    a: Awaited<ReturnType<typeof launchMcp>>;
    b: Awaited<ReturnType<typeof launchMcp>>;
    registry: AgentRegistry;
    store: BoardStore;
    root: string;
    connection: string;
    grantId: string;
    ids: string[];
    shareId: string;
    stopMcp: () => Promise<void>;
  }) => Promise<void>,
  options: {
    editable?: boolean;
    markdown?: string;
    disk?: DiskOperations;
    editWithoutContent?: boolean;
    attachments?: { name: string; bytes: Buffer }[];
    handoffRetentionMs?: number;
    attachmentsOnly?: boolean;
    peerCanImport?: boolean;
  } = {},
) {
  const { root, dispose } = await temporaryBoard(false);
  try {
    const board = fixture('S');
    board.nodes = board.nodes.slice(0, 15);
    const file = board.nodes[10]!;
    if (file.kind !== 'file') throw new Error('Expected file');
    board.nodes[12] = { ...file, id: id(12), asset: { id: id(6203), ext: 'bin' }, x: 3100 };
    for (const [offset, item] of (options.attachments ?? []).entries()) {
      const index = 10 + offset;
      const directory = join(root, 'files', id(index));
      await mkdir(directory, { recursive: true });
      const destination = join(directory, item.name);
      await writeFile(destination, item.bytes);
      board.nodes[index] = {
        ...file,
        id: id(index),
        name: item.name,
        bytes: item.bytes.length,
        asset: { id: id(7400 + offset), ext: 'bin' },
        managed: { stamp: (await fileStamp(destination)).stamp },
      };
    }
    await writeFixture(root, BoardState.parse(board));
    await copyFile(
      join(root, 'assets', id(6201) + '.bin'),
      join(root, 'assets', id(6203) + '.bin'),
    );
    await writeFile(
      join(root, 'notes', id(6200) + '.md'),
      options.markdown ?? (long ? noteText : '短便签🧪'),
    );
    const store = await BoardStore.open(root, { disk: options.disk });
    try {
      const registry = await AgentRegistry.open(root, board.boardId);
      const close = await listenForMcp(root, store, undefined, undefined, {
        registry,
        handoffRetentionMs: options.handoffRetentionMs,
      });
      let stopping: Promise<void> | undefined;
      const stopMcp = () => (stopping ??= close());
      const clients: Awaited<ReturnType<typeof launchMcp>>[] = [];
      try {
        for (const content of [true, false]) {
          const { token } = await registry.issue({
            label: content ? '甲' : '乙',
            role: (content ? options.editable : options.editWithoutContent || options.peerCanImport)
              ? 'edit'
              : 'read',
            zoneIds: content || options.editWithoutContent ? null : [],
            content: content && !options.attachmentsOnly,
            files: !content && (options.peerCanImport ?? false),
            ...(options.attachments && content ? { attachments: true } : {}),
            targets: [],
            unassigned: true,
            minutes: 60,
          });
          clients.push(
            await launchMcp({
              command: process.execPath,
              args: ['server/dist/mcp/main.js', '--data-dir', root, '--grant-token', token],
            }),
          );
        }
        const { id: connection, grantId } = registry.list().connections[0]!;
        const ids = board.nodes.map((n) => n.id);
        const shareId = id(7000);
        for (const [key, nodeIds] of [
          [shareId, ids],
          [id(7001), ids.slice(1)],
        ] as const) {
          registry.share(
            connection,
            key,
            store.read(),
            { expectedRevision: board.revision, nodeIds },
            () => {},
            '资料',
          );
        }
        await run({
          a: clients[0]!,
          b: clients[1]!,
          registry,
          store,
          root,
          connection,
          grantId: grantId!,
          ids,
          shareId,
          stopMcp,
        });
      } finally {
        await Promise.all(clients.map((c) => c.close()));
        await stopMcp();
      }
    } finally {
      await store.close();
    }
  } finally {
    await dispose();
  }
}
