import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  BoardState,
  MAX_NODES,
  MAX_ZONES,
  type AgentGrant,
  type AgentRole,
} from '@atlasdesk/shared';
import { BoardError } from '../storage/board-store.js';
import type { AgentAccess } from './agent-registry.js';

export const agentContext = new AsyncLocalStorage<AgentAccess>();
const levels = { read: 0, organize: 1, edit: 2, manage: 3 } satisfies Record<AgentRole, number>;

export function roleAllows(grant: AgentGrant, role: AgentRole) {
  return levels[grant.role] >= levels[role];
}

export function denyAgent(): never {
  throw new BoardError('AGENT_ACCESS_DENIED', 'Operation is outside this Agent authorization');
}

export function assertAgentActive() {
  agentContext.getStore()?.assertActive();
}

export function activeGrant() {
  const access = agentContext.getStore();
  access?.assertActive();
  return access?.grant;
}

export function wholeBoard(grant: AgentGrant) {
  return grant.zoneIds === null && grant.unassigned;
}

export function allowedZone(grant: AgentGrant, zoneId: string | null) {
  return zoneId === null
    ? grant.unassigned
    : grant.zoneIds === null || grant.zoneIds.includes(zoneId);
}

export function requireContent() {
  if (activeGrant()?.content === false) denyAgent();
}

const views = new WeakMap<AgentGrant, { board: BoardState; view: BoardState }>();

export function visibleBoard(board: BoardState) {
  const grant = activeGrant();
  if (!grant) return board;
  if (board.boardId !== grant.boardId) denyAgent();
  if (wholeBoard(grant)) return board;
  const cached = views.get(grant);
  if (cached?.board === board) return cached.view;
  const view = {
    ...board,
    nodes: board.nodes.filter(({ zoneId }) => allowedZone(grant, zoneId)),
    zones: board.zones.filter(({ id }) => allowedZone(grant, id)),
    zoneGroups: board.zoneGroups?.filter(({ zoneIds }) =>
      zoneIds.every((id) => allowedZone(grant, id)),
    ),
  };
  if (board.labeling) {
    const ids = new Set(view.nodes.map((node) => node.id));
    view.labeling = {
      filters: [],
      tags: board.labeling.tags.flatMap((tag) => {
        const nodeIds = tag.nodeIds.filter((id) => ids.has(id));
        return nodeIds.length ? [{ ...tag, nodeIds }] : [];
      }),
    };
  }
  views.set(grant, { board, view });
  return view;
}

export function assertVisibleNode(board: BoardState, id: string) {
  if (activeGrant() && !visibleBoard(board).nodes.some((node) => node.id === id))
    throw new BoardError('NOT_FOUND', 'Node not found');
}

function mergeVisible<T extends { id: string }>(all: T[], visible: T[], changed: T[]) {
  const visibleIds = new Set(visible.map(({ id }) => id));
  const byId = new Map(changed.map((item) => [item.id, item]));
  const result: T[] = [];
  for (const item of all) {
    const replacement = byId.get(item.id);
    if (replacement) {
      result.push(replacement);
      byId.delete(item.id);
    } else if (!visibleIds.has(item.id)) result.push(item);
  }
  return [...result, ...byId.values()];
}

export function mergeAgentLayout(board: BoardState, view: BoardState, candidate: BoardState) {
  const grant = activeGrant();
  if (!grant || view === candidate) return view === candidate ? board : candidate;
  const originals = new Map(view.zones.map((zone) => [zone.id, zone]));
  const current = new Map(candidate.zones.map((zone) => [zone.id, zone]));
  if (!roleAllows(grant, 'manage') && view.zones.some(({ id }) => !current.has(id))) denyAgent();
  if (
    grant.role === 'organize' &&
    candidate.zones.some(
      (zone) => originals.has(zone.id) && originals.get(zone.id)?.title !== zone.title,
    )
  )
    denyAgent();
  if (view === board) return candidate;
  if (
    candidate.zones.some(({ id }) => !originals.has(id)) ||
    candidate.nodes.some(({ zoneId }) => !allowedZone(grant, zoneId))
  )
    denyAgent();
  const incompleteGroups = board.zoneGroups?.filter(({ zoneIds }) =>
    zoneIds.some((id) => !allowedZone(grant, id)),
  );
  if (
    incompleteGroups?.some(({ zoneIds }) =>
      zoneIds.some(
        (id) => originals.has(id) && !isDeepStrictEqual(originals.get(id), current.get(id)),
      ),
    )
  )
    denyAgent();
  const zones = mergeVisible(board.zones, view.zones, candidate.zones);
  const nodes = mergeVisible(board.nodes, view.nodes, candidate.nodes);
  if (nodes.length > MAX_NODES || zones.length > MAX_ZONES)
    throw new BoardError('BOARD_LIMIT_EXCEEDED', 'Board capacity exceeded');
  const zoneGroups = mergeVisible(
    board.zoneGroups ?? [],
    view.zoneGroups ?? [],
    candidate.zoneGroups ?? [],
  );
  return BoardState.parse({
    ...board,
    schemaVersion:
      board.schemaVersion < 10 && zones.some(({ color }) => color !== undefined)
        ? 10
        : board.schemaVersion,
    nodes,
    zones,
    ...(zoneGroups.length || board.zoneGroups ? { zoneGroups } : {}),
  });
}
