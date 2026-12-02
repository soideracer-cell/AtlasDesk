import { expect, it } from 'vitest';
import { parseCardUrl } from './media.js';

it('canonicalizes a single HTTP(S) URL including default ports and IDNs', () => {
  expect(parseCardUrl('HTTPS://例子.com:443/a#frag')).toBe('https://xn--fsqu00a.com/a#frag');
  expect(parseCardUrl('http://[::1]:80/')).toBe('http://[::1]/');
});

it.each([
  'file:///tmp/a',
  'mailto:person@example.com',
  'https://someone:password@example.com',
  'https://example.com:8443/',
  'https://example.com https://example.org',
  'https://example.com\\thing',
])('rejects invalid card URLs (%s)', (value) => {
  expect(parseCardUrl(value)).toBeUndefined();
});
