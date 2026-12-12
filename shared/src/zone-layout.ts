import type { CanvasNode, NodeMove, Zone } from './board.js';
import { GRID_SIZE, MAX_AXIS, intersects, type Point, type Rect } from './geometry.js';

const gap = GRID_SIZE / 2;
export const ZONE_CONTENT_INSET = GRID_SIZE / 2;
const inset = ZONE_CONTENT_INSET;
const titleSpace = GRID_SIZE + inset;
type CardSize = Pick<Rect, 'width' | 'height'>;
type Row = { top: number; cards: CanvasNode[] };

function readingRows(cards: readonly CanvasNode[]) {
  const sorted = [...cards].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Row[] = [];
  for (const card of sorted) {
    const row = rows.at(-1);
    if (row && card.y - row.top <= gap) row.cards.push(card);
    else rows.push({ top: card.y, cards: [card] });
  }
  for (const row of rows) row.cards.sort((a, b) => a.x - b.x);
  return rows;
}

function contentBounds(zone: Zone): Rect {
  const x = zone.x + inset;
  const y = zone.y + titleSpace;
  return {
    x,
    y,
    width: Math.min(MAX_AXIS, zone.x + zone.width - inset) - x,
    height: Math.min(MAX_AXIS, zone.y + zone.height - inset) - y,
  };
}

function fits(bounds: Rect, card: Rect) {
  return (
    card.x >= bounds.x &&
    card.y >= bounds.y &&
    card.x + card.width <= bounds.x + bounds.width &&
    card.y + card.height <= bounds.y + bounds.height
  );
}

export function fitsZoneContent(zone: Zone, card: Rect) {
  return fits(contentBounds(zone), card);
}

export function appendPositionInZone(
  zone: Zone,
  nodes: readonly CanvasNode[],
  size: CardSize,
): Point | undefined {
  const bounds = contentBounds(zone);
  const members = nodes.filter((node) => node.zoneId === zone.id);
  const lastRow = readingRows(members).at(-1);
  const blockers = nodes.filter((node) => intersects(zone, node)).sort((a, b) => a.x - b.x);

  function firstRoom(start: number, y: number) {
    let x = Math.max(start, bounds.x);
    if (!fits(bounds, { ...size, x, y })) return undefined;
    for (const blocker of blockers) {
      if (blocker.y > y + size.height || blocker.y + blocker.height < y) continue;
      if (blocker.x > x + size.width) break;
      if (blocker.x + blocker.width >= x) x = blocker.x + blocker.width + gap;
    }
    return fits(bounds, { ...size, x, y }) ? { x, y } : undefined;
  }

  if (lastRow) {
    const rowEnd = Math.max(...lastRow.cards.map(({ x, width }) => x + width));
    const room = firstRoom(rowEnd + gap, Math.max(bounds.y, lastRow.top));
    if (room) return room;
  }
  // Keep gaps left by moved cards until the user explicitly compacts the zone.
  const y = Math.max(bounds.y, ...members.map((card) => card.y + card.height + gap));
  const room = firstRoom(bounds.x, y);
  if (room) return room;
  const availableRows = new Set(
    blockers
      .map((blocker) => blocker.y + blocker.height + gap)
      .filter((top) => top > y && top + size.height <= bounds.y + bounds.height),
  );
  for (const top of [...availableRows].sort((a, b) => a - b)) {
    const roomBelow = firstRoom(bounds.x, top);
    if (roomBelow) return roomBelow;
  }
  return undefined;
}

type Compaction = { kind: 'ready'; moves: NodeMove[] } | { kind: 'too-small' | 'blocked' };

export function compactZone(zone: Zone, nodes: readonly CanvasNode[]): Compaction {
  const bounds = contentBounds(zone);
  const members = nodes.filter((node) => node.zoneId === zone.id);
  const external = nodes.filter((node) => node.zoneId !== zone.id && intersects(zone, node));
  const moves: NodeMove[] = [];
  let x = bounds.x;
  let y = bounds.y;
  let rowHeight = 0;
  for (const card of readingRows(members).flatMap((row) => row.cards)) {
    if (x !== bounds.x && x + card.width > bounds.x + bounds.width) {
      x = bounds.x;
      y += rowHeight + gap;
      rowHeight = 0;
    }
    const target = { x, y, width: card.width, height: card.height };
    if (!fits(bounds, target)) return { kind: 'too-small' };
    if (card.x !== x || card.y !== y) {
      if (external.some((obstacle) => intersects(target, obstacle))) return { kind: 'blocked' };
      moves.push({ nodeId: card.id, x, y });
    }
    x += card.width + gap;
    rowHeight = Math.max(rowHeight, card.height);
  }
  return { kind: 'ready', moves };
}
