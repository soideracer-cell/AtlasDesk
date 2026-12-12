import { z } from 'zod';
import {
  Axis,
  CanvasNode,
  CreationResult,
  FileName,
  FileNode,
  Id,
  ImageNode,
  LinkNode,
  LinkTitle,
  PersonalDescription,
  MAX_ATTACHMENT_BYTES,
  MAX_NODES,
} from './board.js';
import { MAX_MARKDOWN_BYTES, NODES_PATH, RevisionRequest } from './markdown.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_NODE_SIZE = { width: 360, height: 240 } as const;
export const LINK_NODE_SIZE = { width: 336, height: 152 } as const;
export const FILE_NODE_SIZE = { width: 320, height: 112 } as const;
export const CREATE_IMAGE_PATH = `${NODES_PATH}/image`;
export const CREATE_ATTACHMENT_PATH = `${NODES_PATH}/file`;
export const CREATE_MANAGED_FILE_PATH = `${NODES_PATH}/managed-file`;
export const CREATE_LINK_PATH = `${NODES_PATH}/link`;
export const ASSETS_PATH = '/api/v1/assets';
export const EXTERNAL_EDITS_PATH = '/api/v1/external-edits';

const editableFormats = ['doc', 'docx', 'xls', 'xlsx', 'csv', 'ppt', 'pptx', 'txt'] as const;
export const externalAttachmentFormats = [
  ...editableFormats,
  'pdf',
  'epub',
  'mobi',
  'gif',
  'bmp',
  'tif',
  'tiff',
] as const;
export type ExternalAttachmentFormat = (typeof externalAttachmentFormats)[number];
export const ExternalAttachmentMode = z.enum(['read', 'edit']);
export type ExternalAttachmentMode = z.infer<typeof ExternalAttachmentMode>;
export const ExternalAttachmentRequest = z.strictObject({
  mode: ExternalAttachmentMode,
  assetId: Id,
});
export type ExternalAttachmentRequest = z.infer<typeof ExternalAttachmentRequest>;
export const ExternalAttachmentResult = z.strictObject({
  path: z.string().min(1),
  opened: z.boolean(),
  sessionId: Id.optional(),
});
export type ExternalAttachmentResult = z.infer<typeof ExternalAttachmentResult>;

export const AttachmentDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const ExternalEditSession = z.strictObject({
  id: Id,
  nodeId: Id,
  name: FileName,
  createdAt: z.iso.datetime(),
  path: z.string().min(1),
  applied: z.boolean(),
});
export type ExternalEditSession = z.infer<typeof ExternalEditSession>;
export const ExternalEditSessions = z.array(ExternalEditSession);
export const ExternalEditCheck = z.union([
  z.strictObject({
    outcome: z.enum(['unchanged', 'busy', 'unavailable', 'too-large', 'stale-check', 'applied']),
  }),
  z.strictObject({
    outcome: z.enum(['changed', 'conflict', 'deleted']),
    digest: AttachmentDigest,
    bytes: z.int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  }),
]);
export type ExternalEditCheck = z.infer<typeof ExternalEditCheck>;
export const ExternalEditApply = z.strictObject({
  digest: AttachmentDigest,
  action: z.enum(['replace', 'new-card']),
});
export type ExternalEditApply = z.infer<typeof ExternalEditApply>;
export const ExternalEditApplyResult = z.union([
  ExternalEditCheck,
  CreationResult.extend({ outcome: z.literal('saved'), node: FileNode }),
]);
export type ExternalEditApplyResult = z.infer<typeof ExternalEditApplyResult>;

export function externalAttachmentFormat(filename: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  return externalAttachmentFormats.find((format) => format === extension);
}

export function supportsExternalEdit(format: ExternalAttachmentFormat) {
  return editableFormats.some((editable) => editable === format);
}

export function attachmentPreviewKind(filename: string): 'pdf' | 'epub' | 'mobi' | undefined {
  const extension = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
  if (
    filename.includes('.') &&
    (extension === 'pdf' || extension === 'epub' || extension === 'mobi')
  )
    return extension;
}

const FilePlacement = RevisionRequest.extend({
  id: Id,
  x: Axis,
  y: Axis,
  zoneId: Id.optional(),
  stageIfFull: z.literal(true).optional(),
});
export const ImageMeta = FilePlacement.extend({ name: FileName.optional() });
export type ImageMeta = z.infer<typeof ImageMeta>;
export const AttachmentMeta = FilePlacement.extend({ name: FileName });
export type AttachmentMeta = z.infer<typeof AttachmentMeta>;
export const RenameManagedFileRequest = RevisionRequest.extend({ name: FileName });
export type RenameManagedFileRequest = z.infer<typeof RenameManagedFileRequest>;

export function parseCardUrl(input: string): string | undefined {
  if (!/^https?:\/\/[^\s\\]+$/i.test(input) || input.length > 2048) return undefined;
  try {
    const url = new URL(input);
    // WHATWG canonicalization removes a matching default port and normalizes IDNs.
    if (!url.username && !url.password && !url.port && url.href.length <= 2048) return url.href;
  } catch {
    return undefined;
  }
}

export const CreateLinkRequest = ImageMeta.extend({
  title: LinkTitle.optional(),
  url: z
    .string()
    .max(2048)
    .refine((url) => !!parseCardUrl(url), 'Invalid HTTP(S) URL'),
});
export type CreateLinkRequest = z.infer<typeof CreateLinkRequest>;
export const MAX_LINK_BATCH = MAX_NODES;
export const LinkBatch = RevisionRequest.extend({
  links: z
    .array(CreateLinkRequest.pick({ url: true, title: true }))
    .min(1)
    .max(MAX_LINK_BATCH),
});
export type LinkBatch = z.infer<typeof LinkBatch>;

export const UpdateLinkTitleRequest = RevisionRequest.extend({
  title: LinkTitle.nullable().optional(),
  personalDescription: PersonalDescription.nullable().optional(),
}).refine((v) => v.title !== undefined || v.personalDescription !== undefined);
export type UpdateLinkTitleRequest = z.infer<typeof UpdateLinkTitleRequest>;
export const UpdateFileDisplayNameRequest = RevisionRequest.extend({
  displayName: FileNode.shape.displayName.unwrap().nullable(),
});
export type UpdateFileDisplayNameRequest = z.infer<typeof UpdateFileDisplayNameRequest>;

export const AssetParams = z.strictObject({ assetId: Id });
export const ImageMutationResult = CreationResult.extend({ node: z.union([ImageNode, FileNode]) });
export const AttachmentMutationResult = CreationResult.extend({ node: FileNode });
export const ManagedFileMutationResult = CreationResult.extend({ node: CanvasNode });
export const LinkMutationResult = CreationResult.extend({ node: LinkNode });
export const RefreshLinkRequest = RevisionRequest.extend({ requested: z.literal(true).optional() });
export const PreviewOutcome = z.enum(['disabled', 'unavailable', 'unchanged', 'updated']);
export type PreviewOutcome = z.infer<typeof PreviewOutcome>;
export const LinkPreviewResult = LinkMutationResult.extend({ outcome: PreviewOutcome });

export function importFileKind(name: string): 'markdown' | 'image' | 'file' {
  if (/\.(?:md|markdown)$/i.test(name)) return 'markdown';
  if (/\.(?:png|jpe?g|webp)$/i.test(name)) return 'image';
  return 'file';
}

export const IMPORT_FILE_LIMITS = {
  markdown: MAX_MARKDOWN_BYTES,
  image: MAX_IMAGE_BYTES,
  file: MAX_ATTACHMENT_BYTES,
} as const;

export function imageFileName(node: Pick<ImageNode, 'id' | 'name' | 'asset' | 'originalAsset'>) {
  if (node.originalAsset && node.name) return node.name;
  const stem = node.name?.replace(/\.[^.]+$/, '') || `图片-${node.id.slice(0, 8)}`;
  return `${stem}.${node.asset.ext}`;
}

export function fileDisplayName(node: FileNode | ImageNode) {
  return (
    node.displayName ?? (node.kind === 'file' ? node.name : (node.name ?? imageFileName(node)))
  );
}
