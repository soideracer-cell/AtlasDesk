import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';
import { LOCK_NAME } from '../src/storage/directory-lock.js';

async function freePort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const info = socket.address();
  if (!info || typeof info === 'string') throw new Error('Expected loopback port');
  await new Promise<void>((resolve, reject) =>
    socket.close((error) => (error ? reject(error) : resolve())),
  );
  return info.port;
}

it.each(['before-ready', 'after-ready'] as const)(
  'releases the hosted server and lock on stdin EOF %s',
  async (when) => {
    const { root, dispose } = await temporaryBoard(false);
    const port = await freePort();
    const child = spawn(
      process.execPath,
      [
        '--import',
        new URL('../../tests/fixtures/block-server-egress.mjs', import.meta.url).href,
        'server/dist/main.js',
        '--desktop',
        '--desktop-host',
        '--init',
        '--port',
        String(port),
        '--data-dir',
        root,
      ],
      { windowsHide: true },
    );
    const finished = once(child, 'close');
    let output = '',
      errors = '';
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text;
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      errors += text;
    });
    try {
      let stream: ReadableStream<Uint8Array> | null = null;
      if (when === 'after-ready') {
        await vi.waitFor(() => expect(output).toContain('AtlasDesk listening at'), {
          timeout: 10_000,
        });
        const origin = 'http://127.0.0.1:' + port;
        const [, secret] = (await readFile(join(root, LOCK_NAME, 'desktop.txt'), 'utf8')).split(
          '\n',
        );
        const ticket = await fetch(origin + '/api/v1/ui-session/issue', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + secret },
        }).then((response) => response.text());
        const authenticated = await fetch(origin + '/api/v1/ui-session/redeem', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticket }),
        });
        expect(authenticated.status).toBe(204);
        const cookie = authenticated.headers.get('Set-Cookie')!.split(';', 1)[0]!;
        const updates = await fetch(origin + '/api/v1/agent-access/selection/' + randomUUID(), {
          method: 'POST',
          headers: { Origin: origin, Cookie: cookie },
        });
        expect(updates.status).toBe(200);
        stream = updates.body;
      }
      child.stdin.end();
      if (stream) expect((await new Response(stream).text()).trim()).toBe('');
      const [exitCode] = await finished;
      expect(exitCode, errors).toBe(0);
      expect(output).not.toContain('UI token:');
      await expect(access(join(root, LOCK_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fetch('http://127.0.0.1:' + port + '/api/v1/health')).rejects.toThrow();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await finished.catch(() => undefined);
      await dispose();
    }
  },
  20_000,
);
