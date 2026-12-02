import { ImageMeta, MAX_IMAGE_BYTES } from '@atlasdesk/shared';
import type { FastifyRequest } from 'fastify';
import { BoardError } from '../storage/board-store.js';

export async function readImageUpload(request: FastifyRequest) {
  if (!request.isMultipart())
    throw new BoardError('UNSUPPORTED_MEDIA', 'Expected a multipart image upload');
  let json: string | undefined;
  let bytes: Buffer | undefined;
  let count = 0;
  let malformed = false;
  for await (const part of request.parts({
    limits: {
      parts: 3,
      fields: 2,
      files: 2,
      fieldSize: 2048,
      fileSize: MAX_IMAGE_BYTES + 1,
    },
  })) {
    count++;
    if (
      count === 1 &&
      part.type === 'field' &&
      part.fieldname === 'meta' &&
      typeof part.value === 'string' &&
      !part.valueTruncated
    ) {
      json = part.value;
    } else if (count === 2 && part.type === 'file' && part.fieldname === 'file') {
      bytes = await part.toBuffer();
    } else {
      malformed = true;
      if (part.type === 'file') part.file.resume();
    }
  }
  if (malformed || count !== 2 || json === undefined || !bytes)
    throw new BoardError('BAD_REQUEST', 'Expected meta followed by one file');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (cause) {
    throw new BoardError('BAD_REQUEST', 'Invalid image metadata JSON', undefined, { cause });
  }
  const meta = ImageMeta.safeParse(raw);
  if (!meta.success) throw new BoardError('VALIDATION_ERROR', 'Invalid image metadata');
  return { meta: meta.data, bytes };
}
