import { once } from 'node:events';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect as tcpConnect, isIP } from 'node:net';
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
) => Promise<PreviewResponse>;

export const requestPinned: PreviewTransport = async (
  { url, address, hostname },
  accept,
  signal,
) => {
  signal.throwIfAborted();
  const secure = url.protocol === 'https:';
  const socket = secure
    ? tlsConnect({
        host: address,
        port: 443,
        servername: isIP(hostname) ? undefined : hostname,
        rejectUnauthorized: true,
        checkServerIdentity: (_name, cert) => checkServerIdentity(hostname, cert),
      })
    : tcpConnect({ host: address, port: 80, signal });
  // The socket can be aborted before the HTTP client takes ownership.
  socket.on('error', () => undefined);
  try {
    await once(socket, secure ? 'secureConnect' : 'connect', { signal });
    signal.throwIfAborted();
    if (!socket.remoteAddress || publicAddress(socket.remoteAddress) !== address)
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
};
