import { createHash } from 'node:crypto';
import {
  access,
  lstat,
  open,
  readFile,
  readdir,
  realpath,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { MAX_ATTACHMENT_BYTES } from '@atlasdesk/shared';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { diagnosticsFor } from '../src/mcp/diagnostics.js';
import { captureInventory } from '../src/storage/backup-files.js';
import { AttachmentCopies } from '../src/mcp/attachment-copies.js';
import { launchMcp } from './mcp-client.js';
import { id } from './tokens/fixture.js';
import { withSharedCards } from './tokens/shared-cards.js';

const faults = vi.hoisted(() => ({
  hold: new Set<string>(),
  replace: new Set<string>(),
  full: false,
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const handle = await fs.open(...args);
      if (faults.full && args[1] === 'wx' && String(args[0]).endsWith('-disk-full.csv')) {
        const write = handle.write.bind(handle);
        let first = true;
        handle.write = ((buffer: Buffer, offset: number, length: number, position: number) => {
          if (!first)
            return Promise.reject(
              Object.assign(new Error('Injected full disk'), { code: 'ENOSPC' }),
            );
          first = false;
          return write(buffer, offset, Math.min(4, length), position);
        }) as typeof handle.write;
      }
      return handle;
    },
    async rename(from: Parameters<typeof fs.rename>[0], to: Parameters<typeof fs.rename>[1]) {
      if (faults.hold.has(String(from)))
        throw Object.assign(new Error('Injected Windows sharing violation'), { code: 'EBUSY' });
      if (faults.replace.delete(String(from)) && basename(String(to)).startsWith('.retired-')) {
        await fs.rename(from, String(from) + '.prior');
        await fs.writeFile(from, 'user file saved during cleanup', { flag: 'wx' });
      }
      return fs.rename(from, to);
    },
  };
});

const csv = Buffer.from('name,amount\npaper,11\nink,19\n');
const doc = (name: string) =>
  readFile(new URL('../../tests/fixtures/original-files/' + name, import.meta.url));
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function tool(client: Client, name: string, args: Record<string, unknown>) {
  const reply = await client.callTool({ name, arguments: args });
  const entry = reply.content as { type: string; text?: string }[];
  const text = entry[0]?.text ?? '';
  let data;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    data = text;
  }
  return { isError: !!reply.isError, data, entry };
}

type CopyItem = { nodeId: string; name: string; path: string; bytes: number; status: string };
type CopyResponse = { revision: number; expiresAt: string; items: CopyItem[] };
async function prepare(client: Client, args: Record<string, unknown>) {
  const result = await tool(client, 'prepare_files', args);
  expect(result.isError, JSON.stringify(result.data)).toBe(false);
  expect(result.entry).toHaveLength(1);
  expect(result.entry[0]?.type).toBe('text');
  return result.data as CopyResponse;
}

const expectGone = (path: string) =>
  vi.waitFor(
    async () => {
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    },
    { timeout: 4500, interval: 100 },
  );

describe('authorized local attachment copies via STDIO', () => {
  it('returns mixed real fixture types and same names independently; refreshes external content', async () => {
    const attachments = [
      { name: 'example.pdf', bytes: await doc('example.pdf') },
      { name: 'example.docx', bytes: await doc('example.docx') },
      { name: 'same.txt', bytes: Buffer.from('first text') },
      { name: 'same.txt', bytes: Buffer.from('second text') },
      { name: 'amounts.csv', bytes: csv },
    ];
    await withSharedCards(
      false,
      async ({ a, b, registry, store, root, shareId, grantId }) => {
        const expectedRevision = store.read().revision;
        expect((await a.client.listTools()).tools.map((item) => item.name)).toContain(
          'prepare_files',
        );
        expect((await b.client.listTools()).tools.map((item) => item.name)).not.toContain(
          'prepare_files',
        );
        expect((await tool(b.client, 'prepare_files', { expectedRevision, shareId })).isError).toBe(
          true,
        );
        expect(
          (await tool(a.client, 'prepare_files', { expectedRevision, shareId, path: 'no' }))
            .isError,
        ).toBe(true);
        expect(
          (await tool(a.client, 'prepare_files', { expectedRevision, shareId, nodeIds: [id(10)] }))
            .isError,
        ).toBe(true);
        expect(
          (await tool(a.client, 'prepare_files', { expectedRevision, nodeIds: [id(10), id(5000)] }))
            .data,
        ).toMatchObject({ code: 'AGENT_ACCESS_DENIED' });
        expect(
          (
            await tool(a.client, 'prepare_files', {
              expectedRevision: expectedRevision - 1,
              shareId,
            })
          ).data,
        ).toMatchObject({ code: 'REVISION_CONFLICT' });
        const { items, expiresAt } = await prepare(a.client, { expectedRevision, shareId });
        expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
        expect(items.slice(0, 10).every((item) => item.status === 'not_attachment')).toBe(true);
        const ready = items.filter(({ status }) => status === 'ready');
        expect(JSON.stringify(diagnosticsFor(store).report())).not.toContain(
          basename(dirname(ready[0]!.path)),
        );
        const inventory = await captureInventory({ board: root, settings: root });
        expect(inventory.map(({ absolute }) => absolute)).not.toContain(ready[0]!.path);
        expect(ready.map(({ name }) => name)).toEqual(attachments.map(({ name }) => name));
        expect(new Set(ready.map(({ path }) => path)).size).toBe(5);
        for (const [index, item] of ready.entries()) {
          expect(relative(root, item.path).startsWith('..' + sep)).toBe(true);
          expect((await lstat(item.path)).nlink).toBe(1);
          const original = await store.managedPath(item.nodeId);
          const hash = sha(await readFile(original));
          expect(sha(await readFile(item.path))).toBe(hash);
          expect(item.bytes).toBe(attachments[index]!.bytes.length);
          await writeFile(item.path, 'changed only in the copy');
          expect(sha(await readFile(original))).toBe(hash);
          await unlink(item.path);
          expect(sha(await readFile(original))).toBe(hash);
        }
        const original = await store.managedPath(id(14));
        await writeFile(original, 'name,amount\nchanged,55\n');
        const direct = await prepare(a.client, { expectedRevision, nodeIds: [id(14), id(14)] });
        expect(direct.items).toHaveLength(1);
        expect(await readFile(direct.items[0]!.path, 'utf8')).toContain('changed,55');
        await registry.revoke(grantId);
        await expectGone(direct.items[0]!.path);
      },
      { attachments, attachmentsOnly: true, peerCanImport: true },
    );
  }, 25_000);

  it('cleans the correct request when a share stops, on expiry, and on disconnect', async () => {
    await withSharedCards(
      false,
      async ({ a, registry, store, grantId }) => {
        const board = store.read();
        const expectedRevision = board.revision;
        const { id: shareId } = await registry.createPersistentShare(
          grantId,
          board,
          {
            expectedRevision,
            nodeIds: [id(10)],
          },
          '持久附件',
        );
        const copy = (items: CopyItem[]) => items.find(({ status }) => status === 'ready')!.path;
        const shared = copy((await prepare(a.client, { expectedRevision, shareId })).items);
        const direct = copy(
          (await prepare(a.client, { expectedRevision, nodeIds: [id(10)] })).items,
        );
        await registry.stopPersistentShare(shareId);
        expect((await tool(a.client, 'prepare_files', { expectedRevision, shareId })).isError).toBe(
          true,
        );
        await expectGone(shared);
        await access(direct);
        await expectGone(direct);
        // Existing grant remains usable after stopping only one share.
        const connected = copy(
          (await prepare(a.client, { expectedRevision, nodeIds: [id(10)] })).items,
        );
        await a.close();
        await expectGone(connected);
      },
      { attachments: [{ name: 'numbers.csv', bytes: csv }], handoffRetentionMs: 2600 },
    );
  }, 25_000);

  it('returns partial results for missing and oversized files without touching original bytes', async () => {
    await withSharedCards(
      false,
      async ({ a, store, root }) => {
        const expectedRevision = store.read().revision;
        const huge = await store.managedPath(id(10));
        const handle = await import('node:fs/promises').then((fs) => fs.open(huge, 'r+'));
        try {
          await handle.truncate(MAX_ATTACHMENT_BYTES + 1);
        } finally {
          await handle.close();
        }
        await unlink(join(root, 'files', id(11), 'missing.txt'));
        const { items } = await prepare(a.client, {
          expectedRevision,
          nodeIds: [id(10), id(11), id(12)],
        });
        expect(items.map(({ status }) => status)).toEqual(['limit', 'unavailable', 'ready']);
        expect((await lstat(huge)).size).toBe(MAX_ATTACHMENT_BYTES + 1);
        expect(await readFile(items[2]!.path)).toEqual(csv);
      },
      {
        attachments: [
          { name: 'big.csv', bytes: csv },
          { name: 'missing.txt', bytes: Buffer.from('missing') },
          { name: 'small.csv', bytes: csv },
        ],
      },
    );
  }, 25_000);
});

it.each(['stop', 'revoke'])(
  'rejects persistent copy if its access changes during copying (%s)',
  async (action) => {
    await withSharedCards(
      false,
      async ({ a, registry, grantId, store, root }) => {
        const board = store.read();
        const { id: shareId } = await registry.createPersistentShare(
          grantId,
          board,
          {
            expectedRevision: board.revision,
            nodeIds: [id(10)],
          },
          '中途失效',
        );
        const resolveOriginal = store.attachmentSource.bind(store);
        let reached!: () => void;
        const started = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let release!: () => void;
        const continuing = new Promise<void>((resolve) => {
          release = resolve;
        });
        const spy = vi.spyOn(store, 'attachmentSource').mockImplementation(async (...args) => {
          const original = await resolveOriginal(...args);
          if (!original) return;
          const inspect = original.inspect;
          let calls = 0;
          return {
            ...original,
            async inspect() {
              if (++calls === 2) {
                reached();
                await continuing;
              }
              return inspect();
            },
          };
        });
        try {
          const pending = tool(a.client, 'prepare_files', {
            expectedRevision: store.read().revision,
            shareId,
          });
          await started;
          if (action === 'stop') await registry.stopPersistentShare(shareId);
          else await registry.revoke(grantId);
          release();
          const response = await pending;
          expect(response.isError).toBe(true);
          expect(response.data).toMatchObject({ code: 'AGENT_ACCESS_DENIED' });
          expect(JSON.stringify(response.data)).not.toContain('.csv');
          const runtime = join(
            await realpath(tmpdir()),
            'atlasdesk-agent-' +
              createHash('sha256')
                .update(await realpath(root))
                .digest('hex')
                .slice(0, 24),
          );
          expect(await readdir(runtime)).toEqual([]);
          expect(await readFile(await store.managedPath(id(10)))).toEqual(csv);
        } finally {
          release();
          spy.mockRestore();
        }
      },
      { attachments: [{ name: 'private.csv', bytes: csv }] },
    );
  },
  15_000,
);

it('never hands off a partial body after a disk-full error or a source edited mid-copy', async () => {
  await withSharedCards(
    false,
    async ({ a, store }) => {
      const resolveOriginal = store.attachmentSource.bind(store);
      const spy = vi.spyOn(store, 'attachmentSource').mockImplementation(async (board, nodeId) => {
        const original = await resolveOriginal(board, nodeId);
        if (!original || nodeId !== id(11)) return original;
        let calls = 0;
        return {
          ...original,
          async inspect() {
            if (++calls === 3) await writeFile(original.path, 'name,amount\nnew,1000\n');
            return original.inspect();
          },
        };
      });
      faults.full = true;
      try {
        const { items } = await prepare(a.client, {
          expectedRevision: store.read().revision,
          nodeIds: [id(10), id(11), id(12)],
        });
        expect(items.map((item) => item.status)).toEqual([
          'storage_full',
          'source_changed',
          'ready',
        ]);
        expect(await readdir(dirname(items[2]!.path))).toEqual(
          expect.arrayContaining(['.lease-2.json', basename(items[2]!.path)]),
        );
        expect(await readdir(dirname(items[2]!.path))).toHaveLength(2);
        expect(await readFile(await store.managedPath(id(10)))).toEqual(csv);
      } finally {
        faults.full = false;
        spy.mockRestore();
      }
    },
    {
      attachments: [
        { name: 'disk-full.csv', bytes: csv },
        { name: 'source-race.csv', bytes: csv },
        { name: 'ok.csv', bytes: csv },
      ],
    },
  );
}, 15_000);

it('retries busy cleanup after a disconnect and recovers a held copy on startup', async () => {
  let stillHeld = '';
  try {
    await withSharedCards(
      false,
      async ({ a, store, root, stopMcp }) => {
        const { items } = await prepare(a.client, {
          expectedRevision: store.read().revision,
          nodeIds: [id(10), id(11)],
        });
        const [clear, pending] = items;
        expect(clear?.status).toBe('ready');
        expect(pending?.status).toBe('ready');
        const keep = join(dirname(pending!.path), 'do-not-delete.txt');
        await writeFile(keep, 'unrelated user file');
        faults.hold.add(clear!.path);
        faults.hold.add(pending!.path);
        stillHeld = pending!.path;
        await a.close();
        await access(clear!.path);
        await access(stillHeld);
        faults.hold.delete(clear!.path);
        await expectGone(clear!.path);

        // Shut down the prior listener with a retained, busy copy. The next
        // startup must find its on-disk marker without relying on in-memory data.
        await stopMcp();
        const startup = await AttachmentCopies.open(root, []);
        try {
          await access(stillHeld);
          faults.hold.delete(stillHeld);
          await expectGone(stillHeld);
          expect(await readFile(keep, 'utf8')).toBe('unrelated user file');
        } finally {
          await unlink(keep);
          await startup.close();
        }
      },
      {
        attachments: [
          { name: 'first.csv', bytes: csv },
          { name: 'busy.csv', bytes: csv },
        ],
      },
    );
  } finally {
    faults.hold.clear();
  }
}, 20_000);

it('enforces a 64 MiB request limit with a per-file limit of 25 MiB', async () => {
  await withSharedCards(
    false,
    async ({ a, store }) => {
      for (const index of [10, 11, 12]) {
        const file = await open(await store.managedPath(id(index)), 'r+');
        try {
          await file.truncate(MAX_ATTACHMENT_BYTES);
        } finally {
          await file.close();
        }
      }
      const { items } = await prepare(a.client, {
        expectedRevision: store.read().revision,
        nodeIds: [id(10), id(11), id(12)],
      });
      expect(items.map((item) => item.status)).toEqual(['ready', 'ready', 'limit']);
      expect((await lstat(items[0]!.path)).size).toBe(MAX_ATTACHMENT_BYTES);
    },
    { attachments: Array.from({ length: 3 }, (_, i) => ({ name: i + '.csv', bytes: csv })) },
  );
}, 20_000);

it('does not delete a different file saved at the copy path during cleanup', async () => {
  await withSharedCards(
    false,
    async ({ a, store }) => {
      const {
        items: [item],
      } = await prepare(a.client, {
        expectedRevision: store.read().revision,
        nodeIds: [id(10)],
      });
      const path = item!.path;
      const directory = dirname(path);
      const other = join(directory, '.retired-0');
      faults.replace.add(path);
      try {
        await a.close();
        await expectGone(path);
        await vi.waitFor(async () =>
          expect(await readFile(other, 'utf8')).toBe('user file saved during cleanup'),
        );
      } finally {
        faults.replace.delete(path);
        await unlink(other);
        await unlink(path + '.prior');
      }
    },
    { attachments: [{ name: 'own-copy.csv', bytes: csv }] },
  );
}, 15000);

it('reuses a durable share on a new STDIO connection without keeping the previous attachment path', async () => {
  await withSharedCards(
    false,
    async ({ registry, store, root }) => {
      const board = store.read();
      const { grant, token } = await registry.issue({
        label: '短连接附件',
        role: 'read',
        content: false,
        attachments: true,
        zoneIds: null,
        unassigned: true,
        files: false,
        targets: [],
        minutes: null,
      });
      const { id: shareId } = await registry.createPersistentShare(
        grant.id,
        board,
        { expectedRevision: board.revision, nodeIds: [id(10)] },
        '同一份附件',
      );
      let previous: string | undefined;
      for (let i = 0; i < 2; i++) {
        const peer = await launchMcp({
          command: process.execPath,
          args: ['server/dist/mcp/main.js', '--data-dir', root, '--grant-token', token],
        });
        let copy!: string;
        try {
          const { items } = await prepare(peer.client, {
            expectedRevision: board.revision,
            shareId,
          });
          expect(items).toHaveLength(1);
          expect(items[0]!.status).toBe('ready');
          copy = items[0]!.path;
          expect(copy).not.toBe(previous);
          expect(
            createHash('sha256')
              .update(await readFile(copy))
              .digest('hex'),
          ).toBe(createHash('sha256').update(csv).digest('hex'));
        } finally {
          await peer.close();
        }
        await expectGone(copy);
        previous = copy;
      }
      expect(registry.persistentCards(shareId, board)).toEqual([id(10)]);
      expect(await readFile(await store.managedPath(id(10)))).toEqual(csv);
    },
    { attachments: [{ name: 'article.csv', bytes: csv }] },
  );
}, 25_000);
