import { z } from 'zod';
import { Axis, FileName, Id, ImageNode, LinkNode, MutationResult } from './board.js';
import { NODES_PATH, RevisionRequest } from './markdown.js';

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_NODE_SIZE = { width: 360, height: 240 } as const;
export const LINK_NODE_SIZE = { width: 336, height: 152 } as const;
export const FILE_NODE_SIZE = { width: 320, height: 112 } as const;
export const CREATE_IMAGE_PATH = `${NODES_PATH}/image`;
export const CREATE_LINK_PATH = `${NODES_PATH}/link`;
export const ASSETS_PATH = '/api/v1/assets';

export const ImageMeta = RevisionRequest.extend({
  id: Id,
  x: Axis,
  y: Axis,
  name: FileName.optional(),
});
export type ImageMeta = z.infer<typeof ImageMeta>;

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
  url: z
    .string()
    .max(2048)
    .transform((url, ctx) => {
      const normalized = parseCardUrl(url);
      if (normalized !== undefined) return normalized;
      ctx.addIssue({ code: 'custom', message: 'Invalid HTTP(S) URL' });
      return z.NEVER;
    }),
});
export type CreateLinkRequest = z.infer<typeof CreateLinkRequest>;

export const AssetParams = z.strictObject({ assetId: Id });
export const ImageMutationResult = MutationResult.extend({ node: ImageNode });
export const LinkMutationResult = MutationResult.extend({ node: LinkNode });
export const RefreshLinkRequest = RevisionRequest.extend({ requested: z.literal(true).optional() });
export const PreviewOutcome = z.enum(['disabled', 'unavailable', 'unchanged', 'updated']);
export type PreviewOutcome = z.infer<typeof PreviewOutcome>;
export const LinkPreviewResult = LinkMutationResult.extend({ outcome: PreviewOutcome });

export function importFileKind(name: string): 'markdown' | 'image' | 'file' {
  if (/\.(?:md|markdown)$/i.test(name)) return 'markdown';
  if (/\.(?:png|jpe?g|webp)$/i.test(name)) return 'image';
  return 'file';
}

export function imageFileName(node: Pick<ImageNode, 'id' | 'name' | 'asset'>) {
  const stem = node.name?.replace(/\.[^.]+$/, '') || `图片-${node.id.slice(0, 8)}`;
  return `${stem}.${node.asset.ext}`;
}
