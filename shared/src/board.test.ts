import { describe, expect, it } from 'vitest';
import { applyArrangement, BatchArrangeRequest, BoardState } from './board.js';

const board = BoardState.parse({
  schemaVersion: 1,
  boardId: '123e4567-e89b-42d3-a456-426614174000',
  revision: 3,
  zones: [],
  nodes: [
    {
      id: '123e4567-e89b-42d3-a456-426614174001',
      contentId: '123e4567-e89b-42d3-a456-426614174002',
      kind: 'markdown',
      zoneId: null,
      x: 10,
      y: 20,
      width: 320,
      height: 220,
    },
  ],
});
const move = { nodeId: '123e4567-e89b-42d3-a456-426614174001', x: -5, y: 22 };
const zone = {
  id: '123e4567-e89b-42d3-a456-426614174090',
  title: '整理',
  x: 40,
  y: 50,
  width: 500,
  height: 400,
};
const batch = { expectedRevision: 3, zoneOps: [], moves: [move] };

describe('board layout', () => {
  it('moves a node without mutating the input board or changing its revision', () => {
    const result = applyArrangement(board, batch);
    expect(result).toMatchObject({ candidate: { revision: 3, nodes: [{ x: -5, y: 22 }] } });
    expect(board.nodes[0]).toMatchObject({ x: 10, y: 20 });
  });

  it('returns the original value on a no-op and rejects unknown nodes', () => {
    const result = applyArrangement(board, { ...batch, moves: [{ ...move, x: 10, y: 20 }] });
    expect('candidate' in result && result.candidate).toBe(board);
    expect(
      applyArrangement(board, { ...batch, moves: [{ ...move, nodeId: board.boardId }] }),
    ).toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('upserts zones first, keeps memberships by default, and clears them explicitly', () => {
    const arrange = BatchArrangeRequest.parse({
      ...batch,
      zoneOps: [{ op: 'upsert', zone }],
      moves: [{ ...move, zoneId: zone.id }],
    });
    const applied = applyArrangement(board, arrange);
    expect(applied).toMatchObject({ candidate: { zones: [zone], nodes: [{ zoneId: zone.id }] } });
    if (!('candidate' in applied)) throw new Error('Missing candidate');
    expect(
      applyArrangement(applied.candidate, { ...batch, moves: [{ ...move, x: 12 }] }),
    ).toMatchObject({ candidate: { nodes: [{ zoneId: zone.id, x: 12 }] } });
    expect(
      applyArrangement(applied.candidate, { ...batch, moves: [{ ...move, zoneId: null }] }),
    ).toMatchObject({ candidate: { nodes: [{ zoneId: null }] } });
    const same = applyArrangement(applied.candidate, arrange);
    expect('candidate' in same && same.candidate).toBe(applied.candidate);
    const removed = BatchArrangeRequest.parse({
      ...batch,
      zoneOps: [{ op: 'delete', zoneId: zone.id }],
      moves: [{ ...move, zoneId: null }],
    });
    expect(applyArrangement(applied.candidate, { ...removed, moves: [] })).toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(applyArrangement(applied.candidate, removed)).toMatchObject({
      candidate: { zones: [], nodes: [{ zoneId: null }] },
    });
  });

  it('accepts a valid replacement when the final zone count is at the limit', () => {
    const zones = Array.from({ length: 128 }, (_, index) => ({
      ...zone,
      id: `123e4567-e89b-42d3-a456-426614175${String(index).padStart(3, '0')}`,
    }));
    const full = BoardState.parse({ ...board, zones });
    const operations = [{ op: 'upsert', zone }] as const;
    expect(applyArrangement(full, { ...batch, zoneOps: [...operations], moves: [] })).toMatchObject(
      { code: 'BOARD_LIMIT_EXCEEDED' },
    );
    const replace = BatchArrangeRequest.parse({
      ...batch,
      zoneOps: [...operations, { op: 'delete', zoneId: zones[0]?.id }],
      moves: [],
    });
    expect(applyArrangement(full, replace)).toMatchObject({
      candidate: { zones: [...zones.slice(1), zone] },
    });
  });

  it.each([
    { expectedRevision: -1 },
    { expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
    { moves: [move, move] },
    { moves: [{ ...move, x: NaN }] },
    { moves: [{ ...move, x: 1_000_001 }] },
    {
      zoneOps: [
        { op: 'delete', zoneId: zone.id },
        { op: 'upsert', zone },
      ],
    },
    { zoneOps: [{ op: 'upsert', zone: { ...zone, width: 0 } }] },
    { moves: [] },
    { moves: [{ nodeId: move.nodeId, zoneId: null, x: 10 }] },
  ])('rejects invalid batch data %j', (invalid) => {
    expect(BatchArrangeRequest.safeParse({ ...batch, ...invalid }).success).toBe(false);
  });

  it('rejects duplicate node IDs, dangling zones and invalid stored file IDs', () => {
    const node = board.nodes[0];
    expect(BoardState.safeParse({ ...board, nodes: [node, node] }).success).toBe(false);
    expect(
      BoardState.safeParse({ ...board, nodes: [{ ...node, zoneId: board.boardId }] }).success,
    ).toBe(false);
    expect(
      BoardState.safeParse({ ...board, nodes: [{ ...node, contentId: '../other' }] }).success,
    ).toBe(false);
  });
});
