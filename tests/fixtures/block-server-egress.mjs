import { promises as dns } from 'node:dns';
import { Socket } from 'node:net';

function unavailable() {
  return Object.assign(new Error('The release test disables outbound networking'), {
    code: 'ENETUNREACH',
  });
}

// Incoming loopback requests still use the real production server and filesystem.
Socket.prototype.connect = function () {
  throw unavailable();
};
dns.Resolver.prototype.resolve4 = dns.Resolver.prototype.resolve6 = async function () {
  throw unavailable();
};
