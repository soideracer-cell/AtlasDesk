import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { diskOperations } from '../src/storage/atomic-write.js';
import { id } from './tokens/fixture.js';
import { withSharedCards } from './tokens/shared-cards.js';

const nodeId = id(9);
const before = '# original\r\n\r\nunique';
const external = '# outside editor\r\nnew content 🧪';
const methods = ['full', 'append', 'replace'] as const;

describe.each(methods)('Markdown %s', (method) => {
  it.each(['park', 'publish'] as const)('preserves an outside save at %s', async (when) => {
    let notePath: string;
    let injected = false;
    const inject = async (from: string, to: string) => {
      if (!injected && (when === 'park' ? from === notePath : to === notePath)) {
        injected = true;
        await writeFile(notePath, external);
      }
    };
    await withSharedCards(
      false,
      async ({ a, store }) => {
        notePath = await store.managedPath(nodeId);
        const board = store.read();
        const node = board.nodes.find(({ id }) => id === nodeId);
        if (node?.kind !== 'markdown') throw new Error('Expected Markdown');
        const reply = await a.client.callTool({
          name: 'write_markdown',
          arguments: {
            nodeId,
            expectedRevision: board.revision,
            markdown: 'ours',
            ...(method === 'full' ? {} : { operation: method, expectedContentId: node.contentId }),
            ...(method === 'replace' ? { find: 'unique' } : {}),
          },
        });
        expect(injected).toBe(true);
        expect({ error: reply.isError ?? false, bytes: await readFile(notePath, 'utf8') }).toEqual({
          error: true,
          bytes: external,
        });
        expect(JSON.stringify(reply.content)).toContain('REVISION_CONFLICT');
        expect(store.read()).toBe(board);
        expect((await store.listNoteVersions(nodeId)).items).toEqual([]);
      },
      {
        markdown: before,
        editable: true,
        disk: {
          ...diskOperations,
          async link(from, to) {
            await inject(from, to);
            await diskOperations.link(from, to);
          },
          async rename(from, to) {
            await inject(from, to);
            await diskOperations.rename(from, to);
          },
        },
      },
    );
  });
});

it.each(['append', 'replace'] as const)(
  'denies %s to edit grants without content access',
  async (operation) => {
    await withSharedCards(
      false,
      async ({ b, store }) => {
        const board = store.read();
        const node = board.nodes.find(({ id }) => id === nodeId);
        if (node?.kind !== 'markdown') throw new Error('Expected Markdown');
        const reply = await b.client.callTool({
          name: 'write_markdown',
          arguments: {
            nodeId,
            expectedRevision: board.revision,
            expectedContentId: node.contentId,
            operation,
            markdown: 'ours',
            ...(operation === 'replace' ? { find: 'unique' } : {}),
          },
        });
        expect(reply.isError).toBe(true);
        expect(JSON.stringify(reply.content)).toMatch(
          /write_markdown.*(?:not found|disabled)|AGENT_ACCESS_DENIED/i,
        );
        expect(store.read()).toBe(board);
        expect(await readFile(await store.managedPath(nodeId), 'utf8')).toBe(before);
      },
      { markdown: before, editWithoutContent: true },
    );
  },
);
