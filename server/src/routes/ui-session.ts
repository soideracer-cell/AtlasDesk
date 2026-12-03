import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

const path = '/api/v1/ui-session';
const claim = z.strictObject({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });

export function registerUiSession(app: FastifyInstance, origins: Set<string>, desktopKey?: string) {
  const origin = origins.values().next().value;
  const name = `atlasdesk_ui_${origin ? new URL(origin).port : ''}`;
  const cookie = (value: string) =>
    `${name}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/api/v1`;
  const tickets = new Map<string, number>();
  const sessions = new Set<string>();
  const issue = () => randomBytes(32).toString('base64url');
  const current = (request: FastifyRequest) =>
    request.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))
      ?.slice(name.length + 1);
  const checkOrigin = (request: FastifyRequest) =>
    typeof request.headers.origin === 'string' &&
    origins.has(request.headers.origin) &&
    request.headers['sec-fetch-site'] !== 'cross-site';
  const hasSession = (request: FastifyRequest) => {
    const session = current(request);
    return (
      session !== undefined &&
      sessions.has(session) &&
      (request.method === 'GET' || request.method === 'HEAD' || checkOrigin(request))
    );
  };
  if (desktopKey) {
    const key = Buffer.from(`Bearer ${desktopKey}`);
    app.post(`${path}/issue`, (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = Buffer.from(request.headers.authorization ?? '');
      if (request.headers.origin || input.length !== key.length || !timingSafeEqual(input, key))
        return reply.code(401).send();
      const now = Date.now();
      for (const [ticket, expires] of tickets) if (expires <= now) tickets.delete(ticket);
      if (tickets.size >= 16) return reply.code(429).send();
      const ticket = issue();
      tickets.set(ticket, now + 60_000);
      return reply.type('text/plain').send(ticket);
    });
    app.post(`${path}/redeem`, (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const input = claim.safeParse(request.body);
      if (!checkOrigin(request) || !input.success) return reply.code(403).send();
      const { ticket } = input.data;
      const expires = tickets.get(ticket);
      if (!expires || expires <= Date.now()) return reply.code(401).send();
      tickets.delete(ticket);
      const previous = current(request);
      if (previous) sessions.delete(previous);
      if (sessions.size >= 32) {
        const first = sessions.values().next().value;
        if (first) sessions.delete(first);
      }
      const session = issue();
      sessions.add(session);
      return reply.header('Set-Cookie', cookie(session)).code(204).send();
    });
  }
  app.get(path, (request, reply) =>
    reply
      .header('Cache-Control', 'no-store')
      .code(hasSession(request) ? 204 : 401)
      .send(),
  );
  app.delete(path, (request, reply) => {
    const session = current(request);
    if (!checkOrigin(request) || !session) return reply.code(403).send();
    sessions.delete(session);
    return reply
      .header('Set-Cookie', `${cookie('')}; Max-Age=0`)
      .code(204)
      .send();
  });
  return hasSession;
}
