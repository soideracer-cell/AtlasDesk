import { z } from 'zod';
import { Id, Revision, MAX_NODES } from './board.js';

export const REFERENCES_PATH = '/api/v1/board/references';
export const MAX_REFERENCES = 4000;
export function referenceHref(boardId: string, id: string) {
  return '#atlasdesk/' + boardId + '/' + id;
}
export function referenceTarget(url: string) {
  const [prefix, boardId, id, extra] = url.split('/');
  if (
    prefix === '#atlasdesk' &&
    extra === undefined &&
    boardId &&
    id &&
    Id.safeParse(boardId).success &&
    Id.safeParse(id).success
  )
    return { boardId, id };
}
export const ReferenceIndex = z.strictObject({
  boardId: Id,
  revision: Revision,
  partial: z.boolean(),
  cards: z.array(z.strictObject({ id: Id, label: z.string(), zone: z.string() })).max(MAX_NODES),
  links: z
    .array(z.strictObject({ source: Id, boardId: Id, id: Id, description: z.string().max(120) }))
    .max(MAX_REFERENCES),
});
export type ReferenceIndex = z.infer<typeof ReferenceIndex>;
