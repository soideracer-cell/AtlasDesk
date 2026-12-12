import { z } from 'zod';
import { Id, Revision, TagName, TagColor, SavedFilter, tagKey } from './board.js';
import { CardSelection } from './board-selection.js';
export const TAGS_PATH = '/api/v1/board/tags';
export const TagNames = z
  .array(TagName)
  .min(1)
  .max(8)
  .refine((names) => new Set(names.map(tagKey)).size === names.length);
const write = z.strictObject({ expectedRevision: Revision });
export const TagRequest = z.discriminatedUnion('action', [
  CardSelection.extend({ action: z.literal('add'), names: TagNames, color: TagColor }),
  CardSelection.extend({ action: z.literal('remove'), tagIds: z.array(Id).min(1).max(8) }),
  write.extend({ action: z.literal('merge'), from: Id, to: Id }),
  write.extend({ action: z.literal('color'), id: Id, color: TagColor }),
  write.extend({ action: z.literal('save'), filter: SavedFilter }),
  write.extend({ action: z.literal('forget'), id: Id }),
]);
export type TagRequest = z.infer<typeof TagRequest>;
export const TagSuggestions = z.strictObject({
  revision: Revision,
  items: z.array(z.strictObject({ nodeId: Id, names: TagNames })).max(100),
});
export type TagSuggestions = z.infer<typeof TagSuggestions>;
