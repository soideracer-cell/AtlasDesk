import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { BoardStore } from '../src/storage/board-store.js';
import { demoNodeId, temporaryBoard } from '../../tests/fixtures/temporary-board.js';

const host = '127.0.0.1:47321';
const headers = { host, authorization: 'Bearer test-ui-token' };
const boardUrl = '/api/v1/board';
const arrangeUrl = '/api/v1/board/layout';
const move = { nodeId: demoNodeId, x: 270, y: -65 };

describe('local board API', () => {
  let directory: Awaited<ReturnType<typeof temporaryBoard>>;
  let app: ReturnType<typeof buildApp>;

  beforeEach(async () => {
    directory = await temporaryBoard();
    app = buildApp({
      allowedHosts: [host],
      store: await BoardStore.open(directory.root),
      uiToken: 'test-ui-token',
    });
  });

  afterEach(async () => {
    await app?.close();
    await directory?.dispose();
  });

  const getBoard = () => app.inject({ url: boardUrl, headers });

  it('authenticates every conditional read and returns a bodyless 304', async () => {
    const initial = await getBoard();
    expect(initial.statusCode).toBe(200);
    expect(initial.headers.etag).toBe('"123e4567-e89b-42d3-a456-426614174000.0"');
    const conditions = { 'if-none-match': `"old", W/${initial.headers.etag}` };
    const unauthorized = await app.inject({ url: boardUrl, headers: { host, ...conditions } });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers['www-authenticate']).toBe('Bearer');
    const cached = await app.inject({ url: boardUrl, headers: { ...headers, ...conditions } });
    expect(cached.statusCode).toBe(304);
    expect(cached.body).toBe('');
    expect(cached.headers.etag).toBe(initial.headers.etag);
  });

  it('commits a move and previous board, leaving Markdown content intact', async () => {
    const before = await getBoard();
    const note = before.json().nodes[0];
    const noteFile = join(directory.root, 'files', note.id, note.name);
    const markdown = await readFile(noteFile, 'utf8');
    const saved = await app.inject({
      method: 'POST',
      url: arrangeUrl,
      headers,
      payload: { expectedRevision: 0, zoneOps: [], moves: [move] },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual({ revision: 1, changed: true });
    const snapshot = await getBoard();
    expect(snapshot.headers.etag).not.toBe(before.headers.etag);
    expect(snapshot.json().nodes[0]).toMatchObject({ x: move.x, y: move.y });
    expect(JSON.parse(await readFile(join(directory.root, 'board.json'), 'utf8'))).toEqual(
      snapshot.json(),
    );
    expect(JSON.parse(await readFile(join(directory.root, 'board.json.bak'), 'utf8'))).toEqual(
      before.json(),
    );
    expect(await readFile(noteFile, 'utf8')).toBe(markdown);
  });

  it('commits exactly one competing write and rejects the other revision', async () => {
    const requests = [move, { ...move, x: 490 }].map((candidate) =>
      app.inject({
        method: 'POST',
        url: arrangeUrl,
        headers,
        payload: { expectedRevision: 0, zoneOps: [], moves: [candidate] },
      }),
    );
    const outcomes = await Promise.all(requests);
    expect(outcomes.map((result) => result.statusCode).sort()).toEqual([200, 409]);
    expect(outcomes.find((result) => result.statusCode === 409)?.json()).toMatchObject({
      error: { code: 'REVISION_CONFLICT', currentRevision: 1 },
    });
    const persisted = JSON.parse(await readFile(join(directory.root, 'board.json'), 'utf8'));
    expect(persisted.revision).toBe(1);
    expect(persisted.nodes[0].x).toBe(outcomes[0]?.statusCode === 200 ? 270 : 490);
  });

  it('leaves the ETag and disk unchanged if the batch references a missing node', async () => {
    const before = await getBoard();
    const failed = await app.inject({
      method: 'POST',
      url: arrangeUrl,
      headers,
      payload: {
        expectedRevision: 0,
        zoneOps: [],
        moves: [move, { ...move, nodeId: '123e4567-e89b-42d3-a456-426614174099' }],
      },
    });
    expect(failed.statusCode).toBe(422);
    expect((await getBoard()).headers.etag).toBe(before.headers.etag);
    expect(JSON.parse(await readFile(join(directory.root, 'board.json'), 'utf8'))).toEqual(
      before.json(),
    );
    await expect(readFile(join(directory.root, 'board.json.bak'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('checks authorization and rejects malformed JSON and invalid IDs', async () => {
    const noToken = await app.inject({
      method: 'POST',
      url: arrangeUrl,
      headers: { host },
      payload: {},
    });
    expect(noToken.statusCode).toBe(401);
    const malformed = await app.inject({
      method: 'POST',
      url: arrangeUrl,
      headers: { ...headers, 'content-type': 'application/json' },
      payload: '{',
    });
    expect(malformed.json()).toMatchObject({ error: { code: 'BAD_REQUEST' } });
    for (const nodeId of ['../outside', '..\\outside', 'D:\\outside', '%2e%2e%2foutside']) {
      const rejected = await app.inject({
        method: 'POST',
        url: arrangeUrl,
        headers,
        payload: { expectedRevision: 0, zoneOps: [], moves: [{ ...move, nodeId }] },
      });
      expect(rejected.statusCode).toBe(422);
    }
    await expect(readFile(join(directory.root, 'board.json.bak'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('does not allocate a backup or increment the revision for unchanged coordinates', async () => {
    const result = await app.inject({
      method: 'POST',
      url: arrangeUrl,
      headers,
      payload: { expectedRevision: 0, zoneOps: [], moves: [{ ...move, x: 160, y: 140 }] },
    });
    expect(result.json()).toEqual({ revision: 0, changed: false });
    await expect(readFile(join(directory.root, 'board.json.bak'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
