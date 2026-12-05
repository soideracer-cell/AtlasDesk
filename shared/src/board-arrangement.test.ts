import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { planBoardArrangement, undoLayout, type BoardLayoutMode } from './board-arrangement.js';
import { applyArrangement, type BoardState, type LinkNode, type Zone } from './board.js';
import { GRID_SIZE, MAX_AXIS } from './geometry.js';

function zone(title: string, x: number, y: number): Zone {
  return { id: randomUUID(), title, x, y, width: 240, height: 180 };
}

function link(title: string, x: number, y: number, zoneId: string | null): LinkNode {
  return {
    id: randomUUID(),
    kind: 'link',
    title,
    url: 'https://example.test/',
    favicon: null,
    x,
    y,
    width: 120,
    height: 80,
    zoneId,
  };
}

function fixture(zones: Zone[], nodes: LinkNode[]): BoardState {
  return { schemaVersion: 1, boardId: randomUUID(), revision: 4, zones, nodes };
}

function arrange(board: BoardState, mode: BoardLayoutMode, locked: string[] = []) {
  const result = planBoardArrangement(board, mode, new Set(locked));
  if (result.kind !== 'ready') throw new Error(`Expected a layout, got ${result.kind}`);
  const applied = applyArrangement(board, result.plan.batch);
  if ('code' in applied) throw new Error(applied.message);
  return { plan: result.plan, current: { ...applied.candidate, revision: board.revision + 1 } };
}

it.each([
  ['compact', GRID_SIZE],
  ['spacious', 2 * GRID_SIZE],
] as const)(
  'uses the %s gap across columns and wrapped rows, and preserves member offsets',
  (mode, gap) => {
    const first = zone('一', 100, 100);
    const second = zone('二', 800, 130);
    const third = zone('三', 1250, 320);
    const member = link('区内卡片', second.x + 16, second.y + 40, second.id);
    const { current } = arrange(fixture([third, second, first], [member]), mode);

    const secondX = first.x + first.width + gap;
    expect(current.zones).toEqual([
      { ...third, x: first.x, y: first.y + first.height + gap },
      { ...second, x: secondX, y: first.y },
      first,
    ]);
    expect(current.nodes).toEqual([{ ...member, x: secondX + 16, y: first.y + 40 }]);
  },
);

it('uses the entire locked footprint as an obstacle, including cards outside its frame', () => {
  const locked = zone('锁定', 100, 100);
  const card = link('越框的区内卡片', 300, 142, locked.id);
  const loose = link('未分区卡片', 372, 100, null);
  const board = fixture([locked], [card, loose]);
  const { plan, current } = arrange(board, 'compact', [locked.id]);

  expect(plan.locked).toEqual([
    { id: locked.id, title: locked.title, bounds: { x: 100, y: 100, width: 320, height: 180 } },
  ]);
  expect(plan.batch.zoneOps).toEqual([]);
  expect(current.zones).toEqual([locked]);
  expect(current.nodes).toEqual([card, { ...loose, y: locked.y + locked.height + GRID_SIZE }]);
});

it('fits units near the positive canvas edge and leaves an entirely locked canvas unchanged', () => {
  const first = zone('分区一', MAX_AXIS - 145, MAX_AXIS - 90);
  const second = zone('分区二', MAX_AXIS - 120, MAX_AXIS - 80);
  const board = fixture([first, second], []);
  const { current } = arrange(board, 'compact');
  expect(current.zones).toEqual([
    { ...first, x: MAX_AXIS - 2 * first.width - GRID_SIZE, y: MAX_AXIS - first.height },
    { ...second, x: MAX_AXIS - second.width, y: MAX_AXIS - second.height },
  ]);
  expect(planBoardArrangement(board, 'compact', new Set([first.id, second.id]))).toEqual({
    kind: 'unchanged',
  });
});

it('undoes all layout changes atomically and checks for intersecting concurrent changes', () => {
  const first = zone('一', 100, 100);
  const second = zone('二', 800, 130);
  const member = link('区内卡片', second.x + 16, second.y + 40, second.id);
  const loose = link('未分区卡片', 1250, 320, null);
  const board = fixture([first, second], [member, loose]);
  const { plan, current } = arrange(board, 'spacious');
  const changed = {
    ...current,
    nodes: current.nodes.map((node) => ({ ...node, title: '更新内容' })),
  };
  const batch = undoLayout(changed, plan);
  if (!batch) throw new Error('Expected an inverse layout');
  expect(batch.expectedRevision).toBe(changed.revision);
  const undone = applyArrangement(changed, batch);
  expect(undone).toEqual({
    candidate: {
      ...board,
      revision: changed.revision,
      nodes: board.nodes.map((node) => ({ ...node, title: '更新内容' })),
    },
  });

  const movedAgain = current.nodes.map((node) =>
    node.id === member.id ? { ...node, x: node.x + 20 } : node,
  );
  expect(undoLayout({ ...current, nodes: movedAgain }, plan)).toBeUndefined();
  const blocker = link('后来新增的卡片', loose.x, loose.y, null);
  expect(undoLayout({ ...current, nodes: [...current.nodes, blocker] }, plan)).toBeUndefined();
});

it.each(['compact', 'spacious'] as const)(
  'uses one %s layout unit for an explicit group and locks it as a whole',
  (mode) => {
    const first = zone('索引', 100, 100);
    const second = zone('设计工具', 800, 800);
    const third = zone('品牌参考', 1350, 820);
    const member = link('品牌卡', third.x + 16, third.y + 48, third.id);
    const group = { id: randomUUID(), title: '产品官网', zoneIds: [second.id, third.id] };
    const board: BoardState = {
      ...fixture([first, second, third], [member]),
      schemaVersion: 3,
      zoneGroups: [group],
    };
    const { plan, current } = arrange(board, mode);
    const [groupChange] = plan.groups;
    if (!groupChange) throw new Error('Expected a grouped move');
    const dx = groupChange.after.x - groupChange.before.x;
    const dy = groupChange.after.y - groupChange.before.y;
    expect(plan.groups).toHaveLength(1);
    expect(current.zones).toEqual([
      first,
      { ...second, x: second.x + dx, y: second.y + dy },
      { ...third, x: third.x + dx, y: third.y + dy },
    ]);
    expect(current.nodes).toEqual([{ ...member, x: member.x + dx, y: member.y + dy }]);
    expect(undoLayout(current, plan)).toBeDefined();
    expect(undoLayout({ ...current, zoneGroups: [] }, plan)).toBeUndefined();

    expect(planBoardArrangement(board, mode, new Set([second.id])).kind).toBe('unchanged');
    const loose = link('未分区卡片', second.x + 100, second.y - 10, null);
    const locked = arrange({ ...board, nodes: [member, loose] }, mode, [second.id]);
    expect(locked.plan.locked).toEqual([
      { id: group.id, title: group.title, bounds: groupChange.before },
    ]);
    expect(locked.current.zones.slice(1)).toEqual([second, third]);
    expect(locked.current.nodes[0]).toEqual(member);
    expect(
      locked.plan.batch.zoneOps.every(
        (op) => op.op === 'upsert' && !group.zoneIds.includes(op.zone.id),
      ),
    ).toBe(true);
  },
);
