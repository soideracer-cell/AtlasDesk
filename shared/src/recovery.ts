import { z } from 'zod';
import { FileName, Id, NoteAppearance, Revision } from './board.js';
import { MarkdownContent, RevisionRequest } from './markdown.js';
import { HistorySource } from './operation-history.js';

export const TRASH_PATH = '/api/v1/board/trash';
export const NOTE_VERSIONS_SUFFIX = '/markdown/versions';
export const TRASH_PAGE_SIZE = 25;
export const MAX_NOTE_VERSIONS = 20;

export const TrashQuery = z.strictObject({
  offset: z.coerce.number().int().nonnegative().default(0),
});
export const TrashItem = z.strictObject({
  id: Id,
  deletionId: Id,
  kind: z.enum(['markdown', 'image', 'link', 'file']),
  title: z.string().min(1),
  filename: FileName.optional(),
  zoneTitle: z.string().optional(),
  deletedAt: z.iso.datetime(),
  source: HistorySource,
  missingFile: z.boolean(),
});
export type TrashItem = z.infer<typeof TrashItem>;
export const TrashResponse = z.strictObject({
  revision: Revision,
  total: z.int().nonnegative(),
  items: z.array(TrashItem).max(TRASH_PAGE_SIZE),
});
export type TrashResponse = z.infer<typeof TrashResponse>;
export const TrashActionRequest = z.discriminatedUnion('action', [
  RevisionRequest.extend({
    action: z.literal('restore'),
    deletionId: Id,
    placement: z.enum(['original', 'unassigned']).default('original'),
    filename: FileName.optional(),
  }),
  RevisionRequest.extend({
    action: z.literal('purge'),
    deletionId: Id,
    confirm: z.literal(true),
  }),
]);
export type TrashActionRequest = z.infer<typeof TrashActionRequest>;

export const NoteVersionItem = z.strictObject({
  id: Id,
  savedAt: z.iso.datetime(),
  appearance: NoteAppearance,
  bytes: z.int().nonnegative(),
});
export type NoteVersionItem = z.infer<typeof NoteVersionItem>;
export const NoteVersionsResponse = z.strictObject({
  revision: Revision,
  items: z.array(NoteVersionItem).max(MAX_NOTE_VERSIONS),
});
export type NoteVersionsResponse = z.infer<typeof NoteVersionsResponse>;
export const NoteVersion = NoteVersionItem.extend({ markdown: MarkdownContent.shape.markdown });
export type NoteVersion = z.infer<typeof NoteVersion>;
