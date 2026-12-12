import { z } from 'zod';
import { Id, Revision } from './board.js';
import { MAX_IMAGE_BYTES } from './media.js';

export const PAGE_COPY_SUFFIX = '/page-copy';
export const MAX_PAGE_BYTES = 256 * 1024;
export const MAX_SCREENSHOT_BASE64 = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
const imageData = z.string().min(4).max(MAX_SCREENSHOT_BASE64).base64();
const copy = z.strictObject({ savedAt: z.iso.datetime(), url: z.string().max(8192) });
export const PageCopy = z.strictObject({
  version: Id.nullable(),
  source: z.string().max(2048),
  article: copy.extend({ text: z.string().min(1).max(MAX_PAGE_BYTES) }).optional(),
  screenshot: copy.extend({ ext: z.enum(['png', 'jpg', 'webp']), data: imageData }).optional(),
});
export type PageCopy = z.infer<typeof PageCopy>;
const change = z.strictObject({ expectedRevision: Revision, version: Id.nullable() });
export const PageCopyRequest = z.discriminatedUnion('action', [
  change.extend({ action: z.literal('capture') }),
  change.extend({ action: z.literal('upload'), data: imageData }),
  change.extend({ action: z.literal('remove'), part: z.enum(['article', 'screenshot']) }),
]);
export type PageCopyRequest = z.infer<typeof PageCopyRequest>;
