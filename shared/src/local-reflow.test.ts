import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { applyArrangement, type BoardState, type LinkNode, type Zone } from './board.js';
import { MAX_AXIS } from './geometry.js';
import { planLocalReflow, undoLocalReflow } from './local-reflow.js';

function fixture(y = 0) {
  const source: Zone = { id: randomUUID(), title: '创客', x: 0, y, width: 400, height: 216 };
  const below: Zone = {
    id: randomUUID(),
    title: '邻区',
    x: 0,
    y: y + 230,
    width: 400,
    height: 190,
  };
  const side: Zone = { ...below, id: randomUUID(), title: '旁边', x: 800 };
  const link = (x: number, y: number, zoneId: string | null): LinkNode => ({
    kind: 'link',
    id: randomUUID(),
    url: 'https://example.test/',
    title: '链接',
    x,
    y,
    zoneId,
    width: 336,
    height: 152,
    favicon: null,
  });
  const existing = link(16, y + 48, source.id);
  const staged = link(440, y, null);
  const board: BoardState = {
    schemaVersion: 1,
    revision: 4,
    boardId: randomUUID(),
    zones: [source, below, side],
    nodes: [existing, staged],
  };
  return { board, source, below, side, staged, existing, link };
}

it('keeps loose cards fixed and rejects a downstream move that would cross the canvas boundary', () => {
  const { board, source, staged, link } = fixture();
  const loose = link(0, 230, null);
  expect(
    planLocalReflow({ ...board, nodes: [...board.nodes, loose] }, source.id, staged.id),
  ).toMatchObject({ kind: 'blocked' });

  const edge = fixture(MAX_AXIS - 430);
  expect(planLocalReflow(edge.board, edge.source.id, edge.staged.id)).toMatchObject({
    kind: 'no-space',
    blocker: edge.below.title,
  });
});

it('guards undo against edits to affected geometry and objects occupying the original position', () => {
  const { board, source, below, side, staged, link } = fixture();
  const planned = planLocalReflow(board, source.id, staged.id);
  expect(planned.kind).toBe('ready');
  if (planned.kind !== 'ready') throw new Error('Expected a local arrangement');
  const result = applyArrangement(board, planned.plan.batch);
  if ('code' in result) throw new Error(result.message);
  const current = { ...result.candidate, revision: 5 };
  const movedNeighbor = current.zones.map((zone) =>
    zone.id === below.id ? { ...zone, y: zone.y + 32 } : zone,
  );
  expect(undoLocalReflow({ ...current, zones: movedNeighbor }, planned.plan)).toBeUndefined();
  expect(
    undoLocalReflow(
      {
        ...current,
        nodes: [...current.nodes, link(staged.x, staged.y, null)],
      },
      planned.plan,
    ),
  ).toBeUndefined();

  const unrelated = current.zones.map((zone) =>
    zone.id === side.id ? { ...zone, x: zone.x + 100 } : zone,
  );
  expect(undoLocalReflow({ ...current, zones: unrelated, revision: 6 }, planned.plan)).toEqual({
    expectedRevision: 6,
    zoneOps: [
      { op: 'upsert', zone: source },
      { op: 'upsert', zone: below },
    ],
    moves: [{ nodeId: staged.id, x: staged.x, y: staged.y, zoneId: null }],
  });
});
