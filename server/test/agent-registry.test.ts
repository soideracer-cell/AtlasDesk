import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { CreateAgentGrant } from '@atlasdesk/shared';
import { expect, it, vi } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { agentContext } from '../src/mcp/access-context.js';
import { AgentRegistry } from '../src/mcp/agent-registry.js';
import { diskOperations } from '../src/storage/atomic-write.js';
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

it('persists only scoped IDs; validates latest membership, expiry and same-name isolation', async () => {
  const folder = await temporaryBoard(false);
  const store = await BoardStore.open(folder.root, { init: true });
  const time = vi.spyOn(Date, 'now');
  const started = Date.now();
  try {
    time.mockReturnValue(started);
    const ids = [randomUUID(), randomUUID()];
    for (const [revision, id] of ids.entries())
      await store.createManagedMarkdown({
        id,
        name: '原件.md',
        markdown: '原始正文不可进入授权记录',
        expectedRevision: revision,
        x: 20 + 370 * revision,
        y: 20,
      });
    const board = store.read();
    const registry = await AgentRegistry.open(folder.root, board.boardId);
    const a = await registry.issue({ ...policy, zoneIds: [], minutes: 1 });
    const ordered = [...ids].reverse();
    const saved = await registry.createPersistentShare(
      a.grant.id,
      board,
      {
        expectedRevision: board.revision,
        nodeIds: ordered,
      },
      '持久选区',
    );
    expect(saved.nodeIds).toEqual(ordered);
    const reopened = await AgentRegistry.open(folder.root, board.boardId);
    const b = await reopened.issue({ ...policy, zoneIds: [], label: a.grant.label });
    const first = reopened.openConnection('scoped', a.grant);
    const next = reopened.openConnection('scoped', a.grant);
    const different = reopened.openConnection('scoped', b.grant);
    expect(first.access.selection!(board, saved.id)).toMatchObject({ nodeIds: ordered });
    first.close();
    expect(next.access.selection!(board, saved.id)).toMatchObject({ nodeIds: ordered });
    expect(() => different.access.selection!(board, saved.id)).toThrow(/unavailable/);
    expect(() => next.access.selection!({ ...board, boardId: randomUUID() }, saved.id)).toThrow();
    const moved = { ...board, revision: 4, nodes: [{ ...board.nodes[0]!, zoneId: randomUUID() }] };
    expect(next.access.selection!(moved, saved.id)).toMatchObject({
      nodeIds: [],
      available: 0,
      initial: 2,
    });
    const stored = await readFile(join(folder.root, 'agent-access.json'), 'utf8');
    expect(stored).not.toContain(a.token);
    expect(stored).not.toContain('原始正文不可进入授权记录');
    time.mockReturnValue(started + 60_000);
    expect(next.access.shareGeneration!(saved.id)).toBeUndefined();
    const restored = await AgentRegistry.open(folder.root, board.boardId);
    expect(restored.hasPersistentShares).toBe(false);
    const replacement = await restored.issue({ ...policy, label: a.grant.label });
    expect(() =>
      restored.openConnection('scoped', replacement.grant).access.selection!(board, saved.id),
    ).toThrow();
    const path = join(folder.root, 'agent-access.json');
    const state = JSON.parse(await readFile(path, 'utf8'));
    expect(state).not.toHaveProperty('shares');
    await writeFile(
      path,
      JSON.stringify({
        ...state,
        shares: [{ id: saved.id, grantId: a.grant.id, name: '无效归属', nodeIds: ids }],
      }),
    );
    await expect(AgentRegistry.open(folder.root, board.boardId)).rejects.toThrow(/ownership/);
  } finally {
    time.mockRestore();
    await store.close();
    await folder.dispose();
  }
});

it('fails share mutations before or after replace without false success or lost grants', async () => {
  const folder = await temporaryBoard(false);
  const store = await BoardStore.open(folder.root, { init: true });
  try {
    const id = randomUUID();
    await store.createManagedMarkdown({
      id,
      markdown: 'fixture',
      expectedRevision: 0,
      x: 50,
      y: 50,
    });
    const board = store.read();
    const input = { expectedRevision: board.revision, nodeIds: [id] };
    let fault: 'none' | 'replace' | 'sync' = 'none';
    const registry = await AgentRegistry.open(folder.root, board.boardId, {
      ...diskOperations,
      rename: async (from, to) => {
        if (fault === 'replace')
          throw Object.assign(new Error('test disk full'), { code: 'ENOSPC' });
        await diskOperations.rename(from, to);
      },
      syncDirectory: async (path) => {
        if (fault === 'sync') throw new Error('test directory sync failure');
        await diskOperations.syncDirectory(path);
      },
    });
    const { grant, token } = await registry.issue(policy);
    fault = 'replace';
    await expect(
      registry.createPersistentShare(grant.id, board, input, '不发布'),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(registry.hasPersistentShares).toBe(false);
    fault = 'none';
    const saved = await registry.createPersistentShare(grant.id, board, input, '已保存');
    const session = registry.openConnection('scoped', grant);
    fault = 'replace';
    await expect(registry.stopPersistentShare(saved.id)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(session.access.shareGeneration!(saved.id)).not.toBeUndefined();
    expect((await AgentRegistry.open(folder.root, board.boardId)).hasPersistentShares).toBe(true);
    fault = 'sync';
    await expect(registry.stopPersistentShare(saved.id)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
    expect(() => session.access.assertActive()).toThrow();
    await expect(registry.issue(policy)).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    const reopened = await AgentRegistry.open(folder.root, board.boardId);
    expect(reopened.hasPersistentShares).toBe(false);
    expect(reopened.findToken(Buffer.from(token, 'hex'))).toEqual(grant);
    await reopened.revoke(grant.id);
    expect((await AgentRegistry.open(folder.root, board.boardId)).list().grants).toEqual([]);
  } finally {
    await store.close();
    await folder.dispose();
  }
});
