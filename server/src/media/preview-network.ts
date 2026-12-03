import { once } from 'node:events';
import { request, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as tcpConnect, isIP, type Socket } from 'node:net';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { publicAddress, type PinnedTarget } from './public-target.js';

export interface PreviewResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Uint8Array>;
  close: () => void;
}

export type PreviewTransport = (
  target: PinnedTarget,
  accept: string,
  signal: AbortSignal,
  proxy?: URL,
) => Promise<PreviewResponse>;

function connectTunnel(proxy: URL, authority: string, signal: AbortSignal): Promise<Socket> {
  const send = proxy.protocol === 'https:' ? httpsRequest : request;
  return new Promise((resolve, reject) => {
    const outgoing = send(proxy, {
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      maxHeaderSize: 16 * 1024,
      agent: false,
      signal,
    });
    outgoing.once('error', reject);
    outgoing.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200 || head.length > 0 || signal.aborted) {
        socket.destroy();
        reject(new Error('Preview proxy could not open a tunnel'));
        return;
      }
      socket.on('error', () => undefined);
      resolve(socket);
    });
    outgoing.end();
  });
}

async function requestPreview(
  url: URL,
  hostname: string,
  address: string,
  accept: string,
  signal: AbortSignal,
  proxy?: URL,
): Promise<PreviewResponse> {
  signal.throwIfAborted();
  const secure = url.protocol === 'https:';
  const port = secure ? 443 : 80;
  const authority = `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
  const tunnel = proxy ? await connectTunnel(proxy, authority, signal) : undefined;
  const socket = secure
    ? tlsConnect({
        ...(tunnel ? { socket: tunnel } : { host: address, port }),
        servername: isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: true,
        checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
      })
    : (tunnel ?? tcpConnect({ host: address, port, signal }));
  // The socket can be aborted before the HTTP client takes ownership.
  socket.on('error', () => undefined);
  try {
    if (secure || !tunnel) await once(socket, secure ? 'secureConnect' : 'connect', { signal });
    signal.throwIfAborted();
    if (!proxy && (!socket.remoteAddress || publicAddress(socket.remoteAddress) !== address))
      throw new Error('Preview peer changed');
    return await new Promise<PreviewResponse>((resolve, reject) => {
      // HTTP framing is written to this already-verified socket, with TLS if required.
      const outgoing = request(
        {
          hostname,
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          signal,
          maxHeaderSize: 16 * 1024,
          createConnection: () => socket,
          headers: {
            Host: url.host,
            Connection: 'close',
            Accept: accept,
            'Accept-Encoding': 'identity',
            // Some public sites serve a browser-upgrade page to clients without a User-Agent.
            'User-Agent':
              'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 AtlasDesk/0.1',
          },
        },
        (response) =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: response,
            close: () => {
              response.destroy();
              socket.destroy();
            },
          }),
      );
      outgoing.once('error', reject);
      outgoing.end();
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export const requestPinned: PreviewTransport = (
  { url, address, hostname },
  accept,
  signal,
  proxy,
) => requestPreview(url, hostname, address, accept, signal, proxy);

export async function resolveProxiedAddresses(proxy: URL, hostname: string, signal: AbortSignal) {
  async function resolveType(type: 'A' | 'AAAA') {
    const url = new URL('https://dns.google/resolve');
    url.searchParams.set('name', `${hostname}.`);
    url.searchParams.set('type', type);
    // Only this fixed HTTPS resolver uses a hostname in CONNECT. All card tunnels use vetted IPs.
    const response = await requestPreview(
      url,
      url.hostname,
      url.hostname,
      'application/dns-json',
      signal,
      proxy,
    );
    try {
      if (
        response.status !== 200 ||
        (response.headers['content-encoding'] &&
          response.headers['content-encoding'] !== 'identity')
      )
        throw new Error('Preview proxy DNS could not resolve hostname');
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        signal.throwIfAborted();
        bytes += chunk.length;
        if (bytes > 32 * 1024) throw new Error('Preview proxy DNS response exceeds byte limit');
        parts.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(parts, bytes).toString('utf8')) as {
        Status?: number;
        Answer?: { type?: number; data?: unknown }[];
      };
      if (data.Status !== 0) throw new Error('Preview proxy DNS returned an error');
      return (data.Answer ?? [])
        .filter((answer) => answer.type === (type === 'A' ? 1 : 28))
        .map(({ data: address }) => (typeof address === 'string' ? address : ''));
    } finally {
      response.close();
    }
  }
  const [ipv4, ipv6] = await Promise.all([resolveType('A'), resolveType('AAAA')]);
  return [...ipv4, ...ipv6];
}
