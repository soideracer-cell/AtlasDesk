import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { BoardStore } from '../src/storage/board-store.js';
import { temporaryBoard } from '../../tests/fixtures/temporary-board.js';

const url = '/api/v1/health';
const apiHost = '127.0.0.1:47321';
const devHost = '127.0.0.1:5173';

describe('GET /api/v1/health', () => {
  let app: ReturnType<typeof buildApp>;
  let directory: Awaited<ReturnType<typeof temporaryBoard>>;
  beforeAll(async () => {
    directory = await temporaryBoard(false);
    const store = await BoardStore.open(directory.root, { init: true });
    app = buildApp({
      allowedHosts: [apiHost, devHost],
      store,
      uiToken: 'test-ui-token',
      agentToken: 'test-agent-token',
    });
  });
  afterAll(async () => {
    await app?.close();
    await directory?.dispose();
  });

  it('returns readiness on the configured API host', async () => {
    const response = await app.inject({ url, headers: { host: apiHost } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('accepts the configured development proxy host and origin', async () => {
    const response = await app.inject({
      url,
      headers: { host: devHost, origin: `http://${devHost}` },
    });
    expect(response.statusCode).toBe(200);
  });

  it.each([
    { host: 'example.test', 'x-forwarded-host': apiHost },
    { host: '127.0.0.1:12345' },
    { host: apiHost, origin: 'http://example.test' },
    { host: apiHost, origin: 'null' },
  ])('rejects unconfigured host or origin %j', async (headers) => {
    const response = await app.inject({ url, headers });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
