import assert from 'node:assert/strict';
import type { BoardState, CanvasNode } from '@atlasdesk/shared';
import type { BoardStore } from '../../src/storage/board-store.js';
import { id, matchGroup, matchTitle, noteText, startRevision } from './fixture.js';
import type { Trace } from './measure.js';

export const newUrl = 'https://example.invalid/new-bookmark';
export const newZoneTitle = 'Orchid 汇总区';
export const targetZone = id(5000);
const targetIds: string[] = Array.from({ length: 5 }, (_, i) => id(i)).sort();
const compact = { compact: true };
const nodesOutside = (board: BoardState, zoneId: string) =>
  board.nodes.filter((n) => n.zoneId !== zoneId);
const position = ({ x, y }: CanvasNode) => [x, y];
const withoutPosition = (node: CanvasNode) => ({ ...node, x: 0, y: 0 });
const nodeContent = (node: CanvasNode) => ({ ...withoutPosition(node), zoneId: null });
const countMoved = <T extends { id: string; x: number; y: number }>(before: T[], after: T[]) => {
  const originals = new Map(before.map((node) => [node.id, node]));
  return after.filter(({ id, x, y }) => x !== originals.get(id)?.x || y !== originals.get(id)?.y)
    .length;
};

export async function seedChanges(store: BoardStore) {
  for (const index of [12, 13]) await store.deleteNode(id(index), store.read().revision);
  for (const index of [0, 1, 2, 3, 4, 5, 6]) {
    await store.updateLinkTitle(id(index), {
      expectedRevision: store.read().revision,
      title: `Updated ${index}`,
    });
  }
  await store.createLink({
    id: id(7100),
    expectedRevision: store.read().revision,
    url: newUrl,
    x: -4000,
    y: -4000,
  });
}

type Task = {
  run(mcp: Trace, board: BoardState, released: boolean): Promise<void>;
  verify?(before: BoardState, after: BoardState): void;
  released?: boolean;
  spare?: boolean;
  cluster?: number;
};

export const tasks: Record<string, Task> = {
  T01: {
    released: true,
    async run(mcp, board, released) {
      if (released) {
        const data = (await mcp.call('snapshot'))?.board as BoardState;
        assert.equal(data.nodes.length, board.nodes.length);
        assert.equal(data.zones.length, board.zones.length);
        assert.equal(data.revision, board.revision);
        return;
      }
      const overview = await mcp.call('revision', { overview: true }, compact);
      assert.equal(overview?.nodeCount, board.nodes.length);
      assert.equal(overview?.zoneCount, board.zones.length);
      assert.equal(overview?.revision, board.revision);
      assert(mcp.events.at(-1)!.response.bytes <= 300);
    },
  },
  T02: {
    released: true,
    async run(mcp, board, released) {
      const fields = ['id', 'name', 'zoneId', 'x', 'y'];
      const result = await mcp.call(
        'search',
        {
          query: matchTitle,
          fields,
          ...(!released && compact),
        },
        { compact: !released },
      );
      const { id: nodeId, zoneId, x, y } = board.nodes.find((node) => node.id === id(8))!;
      assert.deepEqual(result?.items, [{ id: nodeId, name: matchTitle, zoneId, x, y }]);
      assert.equal(result?.nextCursor, null);
    },
  },
  T03: {
    released: true,
    spare: true,
    async run(mcp, board, released) {
      const check = await mcp.call('revision', released ? {} : { overview: true }, {
        compact: !released,
      });
      const result = await mcp.call(
        'import_items',
        {
          expectedRevision: check!.revision,
          items: [{ kind: 'link', url: newUrl }],
          ...(!released && compact),
        },
        { compact: !released },
      );
      assert.equal(result?.revision, board.revision + 1);
      const ids = released ? (result?.nodes as CanvasNode[]).map(({ id }) => id) : result?.nodeIds;
      assert(Array.isArray(ids) && ids.length === 1);
    },
    verify(before, after) {
      assert.equal(after.revision, before.revision + 1);
      assert.equal(after.nodes.filter((n) => n.kind === 'link' && n.url === newUrl).length, 1);
      assert.equal(after.nodes.length, before.nodes.length + 1);
      assert.deepEqual(after.nodes.slice(0, -1), before.nodes);
    },
  },
  T04: {
    released: true,
    spare: true,
    async run(mcp, board, released) {
      const hits = await mcp.call(
        'search',
        { query: matchGroup, ...(released ? { fields: ['id', 'name'] } : compact) },
        { compact: !released },
      );
      assert.deepEqual(hits!.items.map(({ id }) => id).sort(), targetIds);
      assert.equal(hits!.nextCursor, null);
      const base = released ? await mcp.call('revision') : hits;
      // Both versions receive the same known vacant rectangle for this comparison.
      const zone = {
        id: id(7000),
        title: newZoneTitle,
        x: -3000,
        y: -4000,
        width: 800,
        height: 600,
      };
      assert.equal(
        (
          await mcp.call('batch_arrange', {
            expectedRevision: base!.revision,
            zoneOps: [{ op: 'upsert', zone }],
            moves: targetIds.map((nodeId) => ({ nodeId, placeInZone: zone.id })),
          })
        )?.revision,
        board.revision + 1,
      );
    },
    verify(before, after) {
      const zone = after.zones.find(({ title }) => title === newZoneTitle)!;
      assert(zone);
      assert.equal(after.zones.length, before.zones.length + 1);
      assert.deepEqual(
        after.nodes
          .filter((node) => node.zoneId === zone.id)
          .map(({ id }) => id)
          .sort(),
        targetIds,
      );
      assert.deepEqual(
        nodesOutside(after, zone.id),
        before.nodes.filter(({ id }) => !targetIds.includes(id)),
      );
      assert.deepEqual(after.nodes.map(nodeContent), before.nodes.map(nodeContent));
    },
  },
  T05: {
    released: true,
    async run(mcp, board) {
      const check = await mcp.call('revision');
      assert.equal(
        (
          await mcp.call('batch_arrange', {
            expectedRevision: check!.revision,
            layout: 'grid',
            zoneId: targetZone,
          })
        )?.revision,
        board.revision + 1,
      );
    },
    verify(before, after) {
      assert.equal(after.revision, before.revision + 1);
      assert.deepEqual(nodesOutside(after, targetZone), nodesOutside(before, targetZone));
      assert.deepEqual(after.nodes.map(withoutPosition), before.nodes.map(withoutPosition));
      const zone = after.zones.find(({ id }) => id === targetZone)!;
      const members = after.nodes.filter((n) => n.zoneId === targetZone);
      for (const { x, y, width, height } of members) {
        assert(
          x >= zone.x &&
            y >= zone.y &&
            x + width <= zone.x + zone.width &&
            y + height <= zone.y + zone.height,
        );
      }
      assert.equal(new Set(members.map((node) => position(node).join(','))).size, members.length);
      assert(countMoved(before.nodes, after.nodes) > 0);
    },
  },
  T06: {
    async run(mcp, board) {
      const check = await mcp.call('revision', { overview: true }, compact);
      const args = { expectedRevision: check!.revision, lockedZoneIds: [targetZone] };
      const preview = await mcp.call('arrange_board', { ...args, dryRun: true }, compact);
      const moved = await mcp.call('arrange_board', args, compact);
      assert.equal(preview?.revision, board.revision);
      assert.equal(moved?.revision, board.revision + 1);
      assert(Number(preview?.zoneCount) + Number(preview?.nodeCount) > 0);
      assert.equal(preview?.zoneCount, moved?.zoneCount);
      assert.equal(preview?.nodeCount, moved?.nodeCount);
    },
    verify(before, after) {
      assert.deepEqual(after.zoneGroups, before.zoneGroups);
      assert.deepEqual(after.zones.slice(0, 2), before.zones.slice(0, 2));
      assert.deepEqual(after.nodes.map(withoutPosition), before.nodes.map(withoutPosition));
      assert(countMoved(before.nodes, after.nodes) > 0);
      assert(countMoved(before.zones, after.zones) > 0);
      const zoneTuples = new Map(
        after.zones.map((zone, i) => [zone.id, [before.zones[i]!, zone] as const]),
      );
      for (const [i, node] of after.nodes.entries()) {
        if (node.zoneId === null) continue;
        const [original, next] = zoneTuples.get(node.zoneId)!;
        const oldNode = before.nodes[i]!;
        assert.deepEqual(
          [node.x - next.x, node.y - next.y],
          [oldNode.x - original.x, oldNode.y - original.y],
        );
      }
    },
  },
  T07: overlapTask(0),
  'T07-ten': overlapTask(5),
  'T07-pages': overlapTask(9),
  T08: {
    async run(mcp, board) {
      const changes = await pages(
        mcp,
        'changes_since',
        { since: startRevision, limit: 4 },
        10,
        board.revision,
      );
      const expected = [
        ...[12, 13].map((n) => `deleted:${id(n)}`),
        ...Array.from({ length: 7 }, (_, n) => `updated:${id(n)}`),
        `added:${id(7100)}`,
      ];
      assert.deepEqual(
        changes.map(({ id, op }) => `${op}:${id}`),
        expected,
      );
    },
  },
};

function overlapTask(cluster: number): Task {
  return {
    cluster,
    async run(mcp, board) {
      const expected = [];
      for (let i = 20; i < 20 + cluster; i++) {
        for (let j = i + 1; j < 20 + cluster; j++) expected.push([id(i), id(j)].sort().join(':'));
      }
      const pairs = await pages(
        mcp,
        'check_overlap',
        { limit: 10 },
        expected.length,
        board.revision,
      );
      assert.deepEqual(pairs.map(({ a, b }) => [a, b].sort().join(':')).sort(), expected.sort());
    },
  };
}

async function pages(
  mcp: Trace,
  tool: string,
  args: Record<string, unknown>,
  total: number,
  revision: number,
) {
  const all = [];
  const cursors = new Set();
  let cursor: string | null = null;
  do {
    const page = await mcp.call(tool, { ...args, ...(cursor && { cursor }) }, compact);
    assert.equal(page?.total, total);
    assert.equal(page?.revision, revision);
    if (tool === 'changes_since') assert.equal(page?.historyAvailable, true);
    all.push(...page!.items);
    cursor = page!.nextCursor;
    if (cursor) {
      assert(!cursors.has(cursor), 'Page cursor repeated');
      cursors.add(cursor);
    }
    assert(cursors.size <= total, 'Unexpected page count');
  } while (cursor);
  assert.equal(all.length, total);
  return all;
}

export async function fullBoardControl(mcp: Trace, board: BoardState) {
  const expectedRevision = board.revision;
  const imported = await mcp.call(
    'import_items',
    {
      expectedRevision,
      ...compact,
      items: [{ kind: 'link', url: newUrl }],
    },
    { error: true },
  );
  assert.equal(imported?.code, 'BOARD_LIMIT_EXCEEDED');
  const zoned = await mcp.call(
    'create_zone',
    {
      expectedRevision,
      title: '超出分区上限',
    },
    { error: true },
  );
  assert.equal(zoned?.code, 'BOARD_LIMIT_EXCEEDED');
}

export async function control(mcp: Trace, store: BoardStore) {
  const board = store.read();
  const head = await mcp.call('revision');
  assert.equal(head?.revision, board.revision);
  const directory = await mcp.call('revision', { zones: true }, compact);
  assert.equal((directory?.zones as unknown[]).length, board.zones.length);
  const count = await mcp.call('list', { countOnly: true, kind: 'file' }, compact);
  assert.deepEqual(count, { revision: board.revision, total: 1 });
  assert.equal(
    (await mcp.call('search', { query: 'missing benchmark sentinel', countOnly: true }, compact))
      ?.total,
    0,
  );
  const first = await mcp.call('list', compact, compact);
  assert.equal(first?.items.length, 10);
  const second = await mcp.call('list', { ...compact, cursor: first?.nextCursor }, compact);
  assert.equal(second?.items.length, 10);
  const listed = new Set([...first!.items, ...second!.items].map(({ id }) => id));
  assert.equal(listed.size, 20);
  const detail = await mcp.call('get', { nodeId: id(8), ...compact }, compact);
  assert.equal(detail?.title, matchTitle);
  const note = await mcp.call('read_markdown', { nodeId: id(9), limit: 2 }, compact);
  const remaining = await mcp.call(
    'read_markdown',
    { nodeId: id(9), cursor: note?.nextCursor, limit: 4 },
    compact,
  );
  assert.equal(note?.markdown, 'A🧪');
  assert.equal(remaining?.markdown, Array.from(noteText).slice(2, 6).join(''));
  await mcp.call('read_image', { nodeId: id(11) });
  assert.equal(mcp.events.at(-1)?.images, 1);
  const denied = await mcp.call(
    'list_import_files',
    { directory: 'PRIVATE_INBOX_PATH' },
    { error: true, denial: true },
  );
  assert.equal(denied?.code, 'FILE_IMPORT_DISABLED');
  const previous = await mcp.call('changes_since', { since: board.revision - 1 }, compact);
  assert.equal(previous?.historyAvailable, false);
  const vacant = await mcp.call('find_free_space', { width: 800, height: 600, gap: 16 }, compact);
  assert.equal(vacant?.revision, board.revision);
  const created = await mcp.call(
    'create_zone',
    { expectedRevision: board.revision, title: '空区' },
    compact,
  );
  const zone = created?.zone as { id: string; x: number; y: number };
  const moved = await mcp.call(
    'move_zone',
    { expectedRevision: created?.revision, zoneId: zone.id, by: { dx: -100, dy: 0 } },
    compact,
  );
  assert.equal(moved?.movedZones, 1);
  const failed = await mcp.call(
    'update_node',
    { expectedRevision: board.revision, nodeId: id(8), title: '旧版本' },
    { error: true },
  );
  assert.equal(failed?.code, 'REVISION_CONFLICT');
  const renamed = await mcp.call(
    'update_node',
    {
      expectedRevision: moved?.revision,
      nodeId: id(8),
      title: '更新后',
      ...compact,
    },
    compact,
  );
  await mcp.call('list', { ...compact, cursor: first?.nextCursor }, { error: true });
  const deleted = await mcp.call('delete_node', {
    expectedRevision: renamed?.revision,
    nodeId: id(12),
  });
  assert.equal(deleted?.revision, board.revision + 4);
  const old = (await mcp.call('snapshot'))?.board as BoardState;
  assert.equal(old.nodes.length, board.nodes.length - 1);
  const layout = await mcp.call(
    'snapshot',
    {
      includeCoordinates: false,
      includeSummaries: false,
      includeDescriptions: false,
      includeFavicons: false,
      limit: 10,
    },
    compact,
  );
  assert.equal((layout?.board as BoardState).nodes.length, 10);
}
