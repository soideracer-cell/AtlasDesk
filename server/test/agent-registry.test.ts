import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateAgentGrant } from '@atlasdesk/shared';
import { expect, it, vi } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { agentContext } from '../src/mcp/access-context.js';
import { AgentRegistry } from '../src/mcp/agent-registry.js';
import { BoardStore } from '../src/storage/board-store.js';

const policy: CreateAgentGrant = {
  label: '测试连接',
  role: 'edit',
  zoneIds: null,
  unassigned: true,
  content: true,
  files: false,
  targets: [],
  minutes: null,
};

it('expires an attached authorization and persists revocation and the legacy policy', async () => {
  const folder = await temporaryBoard(false);
  const id = randomUUID();
  const started = Date.now();
  const time = vi.spyOn(Date, 'now').mockReturnValue(started);
  try {
    const registry = await AgentRegistry.open(folder.root, id);
    const { grant: temporary, token } = await registry.issue({ ...policy, minutes: 1 });
    const session = registry.openConnection('scoped', temporary);
    expect(registry.findToken(Buffer.from(token, 'hex'))).toEqual(temporary);
    expect(registry.list().connections).toHaveLength(1);
    expect(await readFile(join(folder.root, 'agent-access.json'), 'utf8')).not.toContain(token);
    time.mockReturnValue(started + 60_000);
    expect(registry.findToken(Buffer.from(token, 'hex'))).toBeUndefined();
    expect(() => session.access.assertActive()).toThrow(/expired or been revoked/);
    expect(registry.list().connections).toEqual([]);

    const { grant, token: durable } = await registry.issue(policy);
    await registry.setLegacy(false);
    const reopened = await AgentRegistry.open(folder.root, id);
    expect(reopened.list().legacyEnabled).toBe(false);
    expect(reopened.findToken(Buffer.from(durable, 'hex'))).toEqual(grant);
    await reopened.revoke(grant.id);
    expect(
      (await AgentRegistry.open(folder.root, id)).findToken(Buffer.from(durable, 'hex')),
    ).toBeUndefined();
  } finally {
    time.mockRestore();
    await folder.dispose();
  }
});

it('checks revocation again before a queued Agent write begins', async () => {
  const folder = await temporaryBoard(false);
  const store = await BoardStore.open(folder.root, { init: true });
  try {
    const id = randomUUID();
    await store.createManagedMarkdown({ id, markdown: '原文', expectedRevision: 0, x: 20, y: 20 });
    const registry = await AgentRegistry.open(folder.root, store.read().boardId);
    const { grant } = await registry.issue(policy);
    const session = registry.openConnection('scoped', grant);
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holding = BoardStore.withStableBoards([store], () => barrier);
    const queued = agentContext.run(session.access, () =>
      store.updateMarkdown(id, {
        markdown: '已撤权，请勿写入',
        expectedRevision: 1,
      }),
    );
    const denied = expect(queued).rejects.toMatchObject({ code: 'AGENT_ACCESS_DENIED' });
    try {
      await registry.revoke(grant.id);
    } finally {
      release();
    }
    await holding;
    await denied;
    expect(await store.readMarkdown(id)).toMatchObject({ markdown: '原文' });
    expect(store.read().revision).toBe(1);
  } finally {
    await store.close();
    await folder.dispose();
  }
});

it('rechecks membership after moves and deletion, isolating same-grant connections and boards', async () => {
  const folder = await temporaryBoard(false);
  const store = await BoardStore.open(folder.root, { init: true });
  try {
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    for (const [i, id] of ids.entries())
      await store.createManagedMarkdown({
        id,
        markdown: '私密',
        expectedRevision: i,
        x: 20 + i * 360,
        y: 20,
      });
    const board = store.read();
    const registry = await AgentRegistry.open(folder.root, board.boardId);
    const { grant } = await registry.issue({ ...policy, zoneIds: [] });
    const a = registry.openConnection('scoped', grant);
    const connection = registry.list().connections[0]!.id;
    const b = registry.openConnection('scoped', grant);
    const id = randomUUID();
    const end = vi.fn();
    const input = { nodeIds: ids, expectedRevision: 3 };
    expect(() =>
      registry.share(connection, id, board, { ...input, expectedRevision: 2 }, end),
    ).toThrow(/revision/);
    registry.share(connection, id, board, input, end);
    const read = a.access.selection!;
    expect(() => b.access.selection!(board, id)).toThrow();
    expect(() => read({ ...board, boardId: randomUUID() }, id)).toThrow();
    const changed = {
      ...board,
      revision: 5,
      nodes: [board.nodes[0]!, { ...board.nodes[1]!, zoneId: randomUUID() }],
    };
    expect(read(changed, id)).toEqual({ revision: 5, nodeIds: [ids[0]], available: 1, initial: 3 });
    expect(read(changed, 'list')).toMatchObject({ shares: [{ count: 1 }] });
    expect(read({ ...changed, nodes: [] }, true)).toEqual({
      revision: 5,
      nodeIds: [],
      available: 0,
      initial: 3,
    });
    await registry.revoke(grant.id);
    expect(end).toHaveBeenCalledOnce();
    expect(() => read(board, id)).toThrow();
  } finally {
    await folder.dispose();
  }
});
