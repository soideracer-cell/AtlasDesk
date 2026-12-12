import {
  appendPositionInZone,
  constrainCardTranslation,
  enclosingRect,
  GRID_SIZE,
  type BoardState,
  type CanvasNode,
  type SelectionMutation,
} from '@atlasdesk/shared';
import { BoardError } from './board-store.js';

type LayoutSelection = Exclude<SelectionMutation, { action: 'copy' | 'delete' }>;

export function selectionMoves(
  board: BoardState,
  cards: readonly CanvasNode[],
  request: LayoutSelection,
) {
  if (request.action === 'move') {
    const { x, y } = constrainCardTranslation(cards, { x: request.dx, y: request.dy });
    return cards.map((card) => ({ nodeId: card.id, x: card.x + x, y: card.y + y }));
  }
  if (request.action === 'resize') {
    const { width, height } = request;
    return cards.map(({ id, x, y }) => ({ nodeId: id, x, y, width, height }));
  }
  if (!request.zoneId) return cards.map(({ id, x, y }) => ({ nodeId: id, x, y, zoneId: null }));
  const zone = board.zones.find(({ id }) => id === request.zoneId);
  if (!zone) throw new BoardError('NOT_FOUND', 'Target zone not found');
  const incoming = new Set(cards.filter(({ zoneId }) => zoneId !== zone.id).map(({ id }) => id));
  const placed = board.nodes.filter(({ id }) => !incoming.has(id));
  return cards.flatMap((card) => {
    if (!incoming.has(card.id)) return [];
    const point = appendPositionInZone(zone, placed, card);
    if (!point)
      throw new BoardError('ZONE_NO_SPACE', 'The selection does not fit in the target zone');
    placed.push({ ...card, ...point, zoneId: zone.id });
    return [{ nodeId: card.id, ...point, zoneId: zone.id }];
  });
}

export function copyOffset(cards: readonly CanvasNode[]) {
  const bounds = enclosingRect(cards[0]!, cards.slice(1));
  const dx = bounds.width + GRID_SIZE;
  const dy = bounds.height + GRID_SIZE;
  for (const point of [
    { x: dx, y: 0 },
    { x: 0, y: dy },
    { x: -dx, y: 0 },
    { x: 0, y: -dy },
  ]) {
    const delta = constrainCardTranslation(cards, point);
    if (delta.x === point.x && delta.y === point.y) return delta;
  }
  throw new BoardError('ZONE_NO_SPACE', 'There is no room next to the selection');
}
