import { z } from 'zod';
import { Id, Revision } from './board.js';

export const MAX_SEARCH_QUERY_LENGTH = 160;
export const MAX_SEARCH_RESULTS = 100;
export const BoardSearchQuery = z.strictObject({
  q: z.string().trim().min(1).max(MAX_SEARCH_QUERY_LENGTH),
});

const SearchSnippet = z.strictObject({
  before: z.string(),
  match: z.string(),
  after: z.string(),
});
export type SearchSnippet = z.infer<typeof SearchSnippet>;

const SearchHit = z.strictObject({
  id: Id,
  kind: z.enum(['zone', 'link', 'file', 'image', 'markdown']),
  title: z.string(),
  zoneTitle: z.string().nullable(),
  snippet: SearchSnippet,
});
export type SearchHit = z.infer<typeof SearchHit>;

export const BoardSearchResult = z.strictObject({
  boardId: Id,
  revision: Revision,
  hits: z.array(SearchHit).max(MAX_SEARCH_RESULTS),
  truncated: z.boolean(),
  incomplete: z.boolean(),
});
export type BoardSearchResult = z.infer<typeof BoardSearchResult>;
