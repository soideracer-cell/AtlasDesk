import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { AttachmentPreviews } from '../src/media/attachment-previews.js';

it('deduplicates current preview work and caches success and fallback by version', async () => {
  const preview = new AttachmentPreviews();
  try {
    const fixture = new URL(
      '../../tests/fixtures/original-files/card-preview.mobi',
      import.meta.url,
    );
    const read = vi.fn(() => readFile(fixture));
    const original = preview.get('board:asset:mobi', 'mobi', read);
    expect(preview.get('board:asset:mobi', 'mobi', read)).toBe(original);
    const png = await original;
    expect(png?.subarray(1, 4).toString('ascii')).toBe('PNG');
    expect(await preview.get('board:asset:mobi', 'mobi', read)).toEqual(png);
    expect(read).toHaveBeenCalledTimes(1);

    const unreadable = vi.fn(async () => Buffer.from('invalid MOBI bytes'));
    expect(await preview.get('board:other-asset:mobi', 'mobi', unreadable)).toBeNull();
    expect(await preview.get('board:other-asset:mobi', 'mobi', unreadable)).toBeNull();
    expect(unreadable).toHaveBeenCalledTimes(1);
  } finally {
    await preview.close();
  }
});
