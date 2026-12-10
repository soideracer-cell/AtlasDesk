import { promises as dns } from 'node:dns';
import { Socket } from 'node:net';

function unavailable() {
  return Object.assign(new Error('The release test disables outbound networking'), {
    code: 'ENETUNREACH',
  });
}

// Incoming loopback requests still use the real production server and filesystem.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const [target] = Array.isArray(args[0]) ? args[0] : args;
  if (target && typeof target === 'object' && typeof target.path === 'string')
    return connect.apply(this, args);
  throw unavailable();
};
dns.Resolver.prototype.resolve4 = dns.Resolver.prototype.resolve6 = async function () {
  throw unavailable();
};
