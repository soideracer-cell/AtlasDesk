import type { PreviewResponse } from '../src/media/preview-network.js';

export function previewResponse(
  status: number,
  headers: PreviewResponse['headers'],
  bytes: Buffer = Buffer.alloc(0),
): PreviewResponse {
  return {
    status,
    headers,
    body: (async function* () {
      yield bytes;
    })(),
    close: () => undefined,
  };
}
