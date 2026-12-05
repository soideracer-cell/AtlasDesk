import type { FastifyRequest } from 'fastify';
import { BoardError } from '../storage/board-store.js';

export async function readFileUpload(request: FastifyRequest, maxBytes: number) {
  if (!request.isMultipart())
    throw new BoardError('UNSUPPORTED_MEDIA', 'Expected a multipart file upload');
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
      fileSize: maxBytes + 1,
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
  if (bytes.length > maxBytes)
    throw new BoardError('PAYLOAD_TOO_LARGE', 'File exceeds the upload byte limit');
  let meta: unknown;
  try {
    meta = JSON.parse(json);
  } catch (cause) {
    throw new BoardError('BAD_REQUEST', 'Invalid file metadata JSON', undefined, { cause });
  }
  return { meta, bytes };
}
