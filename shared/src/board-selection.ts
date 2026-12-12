import { z } from 'zod';
import { Id, MAX_NODES, Revision, ZoneLayout } from './board.js';
import { MAX_AXIS, type Point } from './geometry.js';

export const SELECTION_PATH = '/api/v1/board/selection';
export const CardSelection = z.strictObject({
  expectedRevision: Revision,
  nodeIds: z
    .array(Id)
    .min(1)
    .max(MAX_NODES)
    .refine((ids) => new Set(ids).size === ids.length, 'Duplicate selected card'),
});
export type CardSelection = z.infer<typeof CardSelection>;

const Delta = z
  .number()
  .min(-2 * MAX_AXIS)
  .max(2 * MAX_AXIS);
export const SelectionMutation = z.discriminatedUnion('action', [
  CardSelection.extend({ action: z.literal('move'), dx: Delta, dy: Delta }),
  CardSelection.extend({
    action: z.literal('resize'),
    width: ZoneLayout.shape.width,
    height: ZoneLayout.shape.height,
  }),
  CardSelection.extend({ action: z.literal('join'), zoneId: Id.nullable() }),
  CardSelection.extend({ action: z.literal('copy') }),
  CardSelection.extend({ action: z.literal('delete') }),
]);
export type SelectionMutation = z.infer<typeof SelectionMutation>;

export function constrainCardTranslation(cards: readonly Point[], { x, y }: Point): Point {
  function constrain(axis: keyof Point, delta: number) {
    const coordinates = cards.map((card) => card[axis]);
    return Math.min(
      MAX_AXIS - Math.max(...coordinates),
      Math.max(-MAX_AXIS - Math.min(...coordinates), delta),
    );
  }
  return { x: constrain('x', x), y: constrain('y', y) };
}
