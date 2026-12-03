import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';
import { LinkPreview } from '../src/media/link-preview.js';
import { requestPinned, type PreviewTransport } from '../src/media/preview-network.js';
import { RasterSlots } from '../src/media/raster.js';
import { previewResponse } from './preview-response.js';

it('passes only the verified public address to CONNECT and preserves the website Host header', async () => {
  const server = createServer();
  const connected = vi.fn();
  const received = vi.fn();
  server.on('connect', (incoming, socket) => {
    connected(incoming.url);
    socket.once('data', (data: Buffer) => {
      received(data.toString('ascii'));
      socket.end(
        'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 20\r\nConnection: close\r\n\r\n<title>Proxy</title>',
      );
    });
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected local test proxy address');
    const proxy = new URL(`http://127.0.0.1:${address.port}/`);
    const url = new URL('http://example.com/metadata');
    const response = await requestPinned(
      { url, hostname: url.hostname, address: '93.184.216.34' },
      'text/html',
      AbortSignal.timeout(1000),
      proxy,
    );
    try {
      expect(response.status).toBe(200);
      expect(connected).toHaveBeenCalledExactlyOnceWith('93.184.216.34:80');
      expect(received).toHaveBeenCalledWith(
        expect.stringMatching(/^GET \/metadata HTTP\/1\.1\r\nHost: example\.com\r\n/i),
      );
    } finally {
      response.close();
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('rechecks every redirect address and does not route a private result into the proxy', async () => {
  const proxy = new URL('http://127.0.0.1:8080/');
  const transport = vi.fn<PreviewTransport>(async () =>
    previewResponse(302, { location: 'https://other.example.org/somewhere' }),
  );
  const preview = new LinkPreview(
    {
      proxyFor: async () => proxy,
      resolve: async (name) =>
        name === 'other.example.org' ? ['93.184.216.34', '192.168.1.1'] : ['93.184.216.34'],
      transport,
    },
    new RasterSlots(),
  );
  expect(await preview.scan('https://example.org/', true)).toEqual({ outcome: 'unavailable' });
  expect(transport).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ hostname: 'example.org', address: '93.184.216.34' }),
    'text/html',
    expect.any(AbortSignal),
    proxy,
  );
});
