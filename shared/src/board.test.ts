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

describe('explicit zone groups', () => {
  const second = { ...zone, id: '123e4567-e89b-42d3-a456-426614174091', x: 640 };
  const third = { ...zone, id: '123e4567-e89b-42d3-a456-426614174092', x: 1250 };
  const group = {
    id: '123e4567-e89b-42d3-a456-426614174093',
    title: '产品官网',
    zoneIds: [zone.id, second.id, third.id],
  };
  const zones = [zone, second, third];

  it('keeps legacy geometry as-is and validates one-level membership and the stored version', () => {
    for (const schemaVersion of [1, 2]) {
      expect(BoardState.parse({ ...board, schemaVersion, zones })).toEqual({
        ...board,
        schemaVersion,
        zones,
      });
      expect(
        BoardState.safeParse({ ...board, schemaVersion, zones, zoneGroups: [group] }).success,
      ).toBe(false);
    }
    const grouped = { ...board, schemaVersion: 3, zones, zoneGroups: [group] };
    expect(BoardState.parse(grouped)).toEqual(grouped);
    expect(BoardState.safeParse({ ...grouped, zones: zones.slice(1) }).success).toBe(false);
    expect(
      BoardState.safeParse({
        ...grouped,
        zoneGroups: [group, { ...group, id: board.boardId, zoneIds: [second.id, third.id] }],
      }).success,
    ).toBe(false);
  });

  it('requires a grouped zone and its cards to translate together, while accepting single-zone edits', () => {
    const grouped = BoardState.parse({
      ...board,
      schemaVersion: 3,
      zones,
      zoneGroups: [group],
      nodes: [{ ...board.nodes[0], zoneId: zone.id }],
    });
    const translated = BatchArrangeRequest.parse({
      ...batch,
      zoneOps: [{ op: 'upsert', zone: { ...zone, x: 180, y: 0 } }],
      moves: [{ ...move, x: 10 + 180 - zone.x, y: 20 - zone.y }],
    });
    expect(applyArrangement(grouped, { ...translated, moves: [] })).toMatchObject({
      code: 'ZONE_GROUP_CONFLICT',
    });
    expect(applyArrangement(grouped, translated)).toMatchObject({
      candidate: { zones: [{ ...zone, x: 180, y: 0 }, second, third], zoneGroups: [group] },
    });
    expect(applyArrangement(grouped, { ...batch, moves: [move] })).toMatchObject({
      candidate: { zones, zoneGroups: [group], nodes: [{ x: move.x, zoneId: zone.id }] },
    });
  });

  it('drops deleted members and dissolves groups with fewer than two surviving zones', () => {
    const grouped = BoardState.parse({ ...board, schemaVersion: 3, zones, zoneGroups: [group] });
    const batch = BatchArrangeRequest.parse({
      expectedRevision: board.revision,
      zoneOps: [{ op: 'delete', zoneId: third.id }],
      moves: [],
    });
    expect(applyArrangement(grouped, batch)).toMatchObject({
      candidate: {
        zones: [zone, second],
        zoneGroups: [{ ...group, zoneIds: [zone.id, second.id] }],
      },
    });
    expect(
      applyArrangement(grouped, {
        ...batch,
        zoneOps: [...batch.zoneOps, { op: 'delete', zoneId: second.id }],
      }),
    ).toMatchObject({ candidate: { nodes: board.nodes, zones: [zone], zoneGroups: [] } });
  });
});
