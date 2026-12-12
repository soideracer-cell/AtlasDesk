import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Labeling, tagKey, type BoardState, type TagRequest } from '@atlasdesk/shared';
import { BoardError } from './board-store.js';

function invalid(): never {
  throw new BoardError('VALIDATION_ERROR', 'Invalid tag or saved filter');
}

export function applyTags(board: BoardState, request: TagRequest): BoardState {
  const original = board.labeling ?? { tags: [], filters: [] };
  let tags = [...original.tags],
    filters = [...original.filters];
  function find(id: string) {
    return tags.find((t) => t.id === id) ?? invalid();
  }
  switch (request.action) {
    case 'add':
      for (const name of request.names) {
        const tag = tags.find((t) => tagKey(t.name) === tagKey(name));
        if (!tag)
          tags.push({
            id: randomUUID(),
            name,
            color: request.color,
            nodeIds: [...request.nodeIds],
          });
        else
          tags[tags.indexOf(tag)] = {
            ...tag,
            nodeIds: [...new Set([...tag.nodeIds, ...request.nodeIds])],
          };
      }
      break;
    case 'remove': {
      const ids = new Set(request.nodeIds);
      for (const id of request.tagIds) {
        const tag = find(id);
        tags[tags.indexOf(tag)] = { ...tag, nodeIds: tag.nodeIds.filter((n) => !ids.has(n)) };
      }
      break;
    }
    case 'merge': {
      if (request.from === request.to) invalid();
      const from = find(request.from),
        to = find(request.to);
      tags[tags.indexOf(to)] = { ...to, nodeIds: [...new Set([...to.nodeIds, ...from.nodeIds])] };
      tags = tags.filter((t) => t.id !== from.id);
      filters = filters.map((f) => (f.tagId === from.id ? { ...f, tagId: to.id } : f));
      break;
    }
    case 'color': {
      const tag = find(request.id);
      tags[tags.indexOf(tag)] = { ...tag, color: request.color };
      break;
    }
    case 'save': {
      const { scope } = request.filter;
      if (
        !['all', 'loose', 'recent', 'favorites'].includes(scope) &&
        !board.zones.some((z) => z.id === scope)
      )
        invalid();
      filters.push(request.filter);
      break;
    }
    case 'forget':
      if (!filters.some((f) => f.id === request.id)) invalid();
      filters = filters.filter((f) => f.id !== request.id);
      break;
  }
  const result = Labeling.safeParse({ tags, filters });
  if (!result.success) invalid();
  if (isDeepStrictEqual(original, result.data)) return board;
  return { ...board, schemaVersion: 12, labeling: result.data };
}

export function forgetTags(board: BoardState, id: string): BoardState {
  if (!board.labeling) return board;
  const tags = board.labeling.tags.map((tag) =>
    tag.nodeIds.includes(id)
      ? { ...tag, nodeIds: tag.nodeIds.filter((nodeId) => nodeId !== id) }
      : tag,
  );
  return { ...board, labeling: { ...board.labeling, tags } };
}
