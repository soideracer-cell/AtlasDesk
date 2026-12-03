import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { parseCardUrl } from '@atlasdesk/shared';
import ipaddr from 'ipaddr.js';

// Conservatively exclude the special-purpose blocks and IPv4 multicast/reserved space.
const reservedV4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '192.175.48.0/24',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
].map((cidr) => ipaddr.IPv4.parseCIDR(cidr));
const globalV6 = ipaddr.IPv6.parseCIDR('2000::/3');
const reservedV6 = [
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '2620:4f:8000::/48',
  '3fff::/20',
].map((cidr) => ipaddr.IPv6.parseCIDR(cidr));

export function publicAddress(value: string): string | undefined {
  if (!isIP(value) || value.includes('%')) return undefined;
  const address = ipaddr.process(value);
  if (address instanceof ipaddr.IPv4) {
    if (!reservedV4.some((range) => address.match(range))) return address.toString();
  } else if (address.match(globalV6) && !reservedV6.some((range) => address.match(range))) {
    return address.toString();
  }
}

export type ResolveAddresses = (
  hostname: string,
  signal: AbortSignal,
) => Promise<readonly string[]>;

export const resolveAddresses: ResolveAddresses = async (hostname, signal) => {
  signal.throwIfAborted();
  const resolver = new Resolver();
  const cancel = () => resolver.cancel();
  const absent = (error: unknown) => {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === 'ENODATA' || error.code === 'ENOTFOUND')
    )
      return [];
    throw error;
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const absolute = `${hostname}.`;
    const [ipv4, ipv6] = await Promise.all([
      resolver.resolve4(absolute).catch(absent),
      resolver.resolve6(absolute).catch(absent),
    ]);
    signal.throwIfAborted();
    return [...ipv4, ...ipv6];
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
};

export interface PinnedTarget {
  url: URL;
  hostname: string;
  address: string;
}

export function previewHostname(url: URL) {
  if (!parseCardUrl(url.href)) throw new Error('Unsupported preview URL');
  const hostname = url.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase();
  const literal = isIP(hostname);
  if (
    literal
      ? !publicAddress(hostname)
      : !hostname.includes('.') ||
        /(?:^|\.)(?:localhost|local|localdomain|internal|home\.arpa|onion|invalid|test|example)$/.test(
          hostname,
        )
  ) {
    throw new Error('Preview hostname is local or reserved');
  }
  return hostname;
}

export async function pinPublicTarget(
  url: URL,
  signal: AbortSignal,
  resolve: ResolveAddresses,
): Promise<PinnedTarget> {
  signal.throwIfAborted();
  const hostname = previewHostname(url);
  const addresses = (isIP(hostname) ? [hostname] : await resolve(hostname, signal)).map(
    publicAddress,
  );
  signal.throwIfAborted();
  const address = addresses[0];
  if (!address || addresses.some((value) => !value))
    throw new Error('Preview requires public unicast addresses');
  return { url, hostname, address };
}
