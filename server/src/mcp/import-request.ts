import { LinkTitle, parseCardUrl, Revision } from '@atlasdesk/shared';
import { z } from 'zod';

export const MAX_IMPORT_ITEMS = 200;
export const MAX_IMPORT_BYTES = 100 * 1024 * 1024;

export const ImportRequest = z.strictObject({
  expectedRevision: Revision,
  retryOnConflict: z
    .boolean()
    .optional()
    .describe('Permit one retry if the board revision changed before the import started.'),
  items: z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({
          kind: z.literal('link'),
          url: z
            .string()
            .max(2048)
            .refine((url) => parseCardUrl(url) !== undefined, 'Invalid HTTP(S) URL'),
          title: LinkTitle.optional(),
        }),
        z.strictObject({
          kind: z.literal('file'),
          path: z
            .string()
            .min(1)
            .max(1024)
            .describe('Path relative to the authorized import directory, with / separators.'),
        }),
      ]),
    )
    .min(1)
    .max(MAX_IMPORT_ITEMS),
});
export type ImportRequest = z.infer<typeof ImportRequest>;

export const ListImportFilesRequest = z.strictObject({
  directory: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe('Relative directory with / separators. Omit to list the import root.'),
  after: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe('Pagination cursor returned by the previous page.'),
  limit: z.int().min(1).max(MAX_IMPORT_ITEMS).optional(),
});
export type ListImportFilesRequest = z.infer<typeof ListImportFilesRequest>;
