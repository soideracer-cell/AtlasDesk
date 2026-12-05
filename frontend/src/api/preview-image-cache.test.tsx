import { expect, it, vi } from 'vitest';
import { PreviewImageCache } from './preview-image-cache.js';

it('reuses an in-flight preview when a card remounts and clears it with the board', async () => {
  const cache = new PreviewImageCache();
  const previous = new AbortController();
  const next = new AbortController();
  const preview = new Blob(['preview']);
  let complete!: (value: Blob) => void;
  const load = vi.fn(() => new Promise<Blob>((resolve) => (complete = resolve)));

  const first = cache.read('asset', previous.signal, load);
  const canceled = expect(first).rejects.toMatchObject({ name: 'AbortError' });
  previous.abort();
  await canceled;
  const remounted = cache.read('asset', next.signal, load);
  complete(preview);
  await expect(remounted).resolves.toBe(preview);
  await expect(cache.read('asset', next.signal, load)).resolves.toBe(preview);
  expect(load).toHaveBeenCalledTimes(1);

  cache.clear();
  const fresh = vi.fn(async () => new Blob(['different board']));
  await expect(cache.read('asset', next.signal, fresh)).resolves.not.toBe(preview);
  expect(fresh).toHaveBeenCalledTimes(1);
});
