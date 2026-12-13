import { z } from 'zod';
import {
  Axis,
  CreationResult,
  FileName,
  Id,
  MarkdownNode,
  NoteAppearance,
  Revision,
} from './board.js';

export const MAX_MARKDOWN_BYTES = 128 * 1024;
export const MARKDOWN_NODE_SIZE = { width: 320, height: 220 } as const;
export const NODES_PATH = '/api/v1/nodes';
export const CREATE_MARKDOWN_PATH = `${NODES_PATH}/markdown`;

export const NodeParams = z.strictObject({ id: Id });
export const RevisionRequest = z.strictObject({ expectedRevision: Revision });
const MarkdownText = z
  .string()
  .refine((value) => !/[\uD800-\uDFFF]/u.test(value), 'Invalid Unicode text');

export const UpdateMarkdownRequest = RevisionRequest.extend({
  markdown: MarkdownText,
  appearance: NoteAppearance.optional(),
});
export type UpdateMarkdownRequest = z.infer<typeof UpdateMarkdownRequest>;

export type IncrementalMarkdownRequest = {
  expectedRevision: number;
  expectedContentId: string;
  markdown: string;
  find?: string;
};

export const WriteMarkdownInput = UpdateMarkdownRequest.extend({
  nodeId: Id,
  operation: z.enum(['append', 'replace']).optional(),
  expectedContentId: Id.optional(),
  find: MarkdownText.optional(),
}).refine(
  ({ operation, expectedContentId, find, appearance }) =>
    operation === undefined
      ? expectedContentId === undefined && find === undefined
      : expectedContentId !== undefined &&
        appearance === undefined &&
        (operation === 'append' ? find === undefined : !!find),
  'Append/replace require expectedContentId, replace requires non-empty find; omit appearance for incremental edits',
);

export const CreateMarkdownRequest = UpdateMarkdownRequest.extend({
  id: Id,
  x: Axis,
  y: Axis,
  zoneId: Id.optional(),
  stageIfFull: z.literal(true).optional(),
  name: FileName.refine((name) => /\.(?:md|markdown)$/i.test(name)).optional(),
});
export type CreateMarkdownRequest = z.infer<typeof CreateMarkdownRequest>;

export const MarkdownContent = z.strictObject({ contentId: Id, markdown: MarkdownText });
export type MarkdownContent = z.infer<typeof MarkdownContent>;
export const MarkdownCardPreview = z.strictObject({
  contentId: Id,
  title: MarkdownText.nullable(),
  excerpt: MarkdownText,
});
export type MarkdownCardPreview = z.infer<typeof MarkdownCardPreview>;

export const MarkdownMutationResult = CreationResult.extend({ node: MarkdownNode });
export const ExportResult = z.strictObject({ name: z.string().min(1) });

export function markdownFileName(node: Pick<MarkdownNode, 'id' | 'name'>) {
  return node.name ?? `便签-${node.id.slice(0, 8)}.md`;
}

export function decodeMarkdown(bytes: Uint8Array) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}
export type MarkdownMutationResult = z.infer<typeof MarkdownMutationResult>;
