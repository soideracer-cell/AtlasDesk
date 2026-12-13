import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_MARKDOWN_BYTES } from '@atlasdesk/shared';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { id, noteText } from './fixture.js';
import { discovery, readResult } from './measure.js';
import { withSharedCards } from './shared-cards.js';

const before =
  '# 标题 🧪\r\n\r\n```md\r\n唯一片段 $&\r\n```\r\naaa\r\n' + noteText + '尾部  \r\n  ';
const tail = '\r\n\r\n新增 📝  ';
const nodeId = id(9);
const elapsed = new Map<string, { tokens: number }>();
for (const method of ['full', 'append'] as const) {
  await withSharedCards(
    true,
    async ({ a, b, registry, grantId, store, root }) => {
      const trace: ReturnType<typeof readResult>['usage'][] = [];
      const invoke = (name: string, args: Record<string, unknown>, peer = a) =>
        peer.client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
      async function call(name: string, args: Record<string, unknown>) {
        const reply = await invoke(name, args);
        assert(!reply.isError, JSON.stringify(reply.content).slice(0, 300));
        const { data, usage } = readResult(name, args, reply, false);
        assert(data);
        trace.push(usage);
        return data;
      }
      const fresh = async () => {
        const data = await call('get', { nodeIds: [nodeId], compact: false });
        assert(!('markdown' in data.items[0]!));
        return {
          nodeId,
          expectedRevision: data.revision,
          expectedContentId: data.items[0]!.contentId,
        };
      };
      const deny = async (args: Record<string, unknown>, pattern?: RegExp, peer = a) => {
        const reply = await invoke('write_markdown', args, peer);
        assert(reply.isError);
        if (pattern) assert.match(JSON.stringify(reply.content), pattern);
      };
      if (method === 'append')
        console.log('discovery', JSON.stringify((await discovery(a.client)).list));
      let replay: Record<string, unknown> | undefined;
      if (method === 'full') {
        const old = await call('get', { nodeId, compact: true, body: true });
        assert.equal(old.markdown, before);
        const { revision: expectedRevision } = await call('revision', {});
        const full = await call('write_markdown', {
          nodeId,
          expectedRevision,
          markdown: before + tail,
        });
        assert.deepEqual(full, { revision: expectedRevision + 1, changed: true });
      } else {
        const base = await fresh();
        replay = { ...base, operation: 'append', markdown: tail };
        const append = await call('write_markdown', replay);
        assert.deepEqual(Object.keys(append).sort(), ['changed', 'contentId', 'revision']);
        assert.equal(append.changed, true);
        assert.notEqual(append.contentId, base.expectedContentId);
      }
      assert.equal((await store.readMarkdown(nodeId)).markdown, before + tail);
      const totals = Object.fromEntries(
        (['request', 'body', 'response'] as const).map((k) => [
          k,
          trace.reduce(
            (n, e) => ({ bytes: n.bytes + e[k].bytes, tokens: n.tokens + e[k].tokens }),
            { bytes: 0, tokens: 0 },
          ),
        ]),
      );
      const report = {
        calls: trace.length,
        retries: 0,
        wholeBoard: 0,
        ...totals,
        write: trace.at(-1),
        tokens: totals.request!.tokens + totals.response!.tokens,
      };
      elapsed.set(method, report);
      console.log(method, JSON.stringify(report));
      if (method === 'full') return;

      assert(replay);
      await deny(replay, /REVISION_CONFLICT/);
      const current = await fresh();
      await deny(
        {
          ...current,
          expectedContentId: replay.expectedContentId,
          operation: 'append',
          markdown: tail,
        },
        /REVISION_CONFLICT/,
      );
      await deny({ ...current, operation: 'append', markdown: tail, find: 'bad' });
      await deny({ ...current, operation: 'append', markdown: tail, appearance: 'paper' });
      await deny({ ...current, operation: 'append', markdown: tail, expectedContentId: undefined });
      await deny({ ...current, operation: 'replace', markdown: 'x', find: '' });
      await deny(
        { ...current, operation: 'replace', markdown: 'x', find: 'aa' },
        /VALIDATION_ERROR/,
      );
      await deny(
        { ...current, operation: 'replace', markdown: 'x', find: '不存在的片段' },
        /VALIDATION_ERROR/,
      );
      await deny(
        {
          ...current,
          operation: 'append',
          markdown: '界'.repeat(Math.floor(MAX_MARKDOWN_BYTES / 3)),
        },
        /PAYLOAD_TOO_LARGE/,
      );
      await deny({ ...current, operation: 'append', markdown: tail }, undefined, b);
      assert.equal(store.read().revision, current.expectedRevision);
      const versionCount = (await store.listNoteVersions(nodeId)).items.length;
      const unchanged = await call('write_markdown', {
        ...current,
        operation: 'replace',
        markdown: '唯一片段 $&',
        find: '唯一片段 $&',
      });
      assert.deepEqual(unchanged, {
        revision: current.expectedRevision,
        contentId: current.expectedContentId,
        changed: false,
      });
      const nothing = await call('write_markdown', {
        ...current,
        operation: 'append',
        markdown: '',
      });
      assert.deepEqual(nothing, unchanged);
      assert.equal((await store.listNoteVersions(nodeId)).items.length, versionCount);
      const results = await Promise.all(
        ['替换 🧪 $&', '另一项 $1'].map(async (markdown) => ({
          markdown,
          reply: await invoke('write_markdown', {
            ...current,
            operation: 'replace',
            markdown,
            find: '唯一片段 $&',
          }),
        })),
      );
      assert.equal(results.filter(({ reply }) => !reply.isError).length, 1);
      assert.match(
        JSON.stringify(results.find(({ reply }) => reply.isError)!.reply.content),
        /REVISION_CONFLICT/,
      );
      const winner = results.find(({ reply }) => !reply.isError)!;
      const updated = before.replace('唯一片段 $&', () => winner.markdown) + tail;
      assert.equal((await store.readMarkdown(nodeId)).markdown, updated);
      const next = await fresh();
      const node = store.read().nodes.find(({ id }) => id === nodeId);
      assert(node?.kind === 'markdown' && node.name);
      const file = join(root, 'files', nodeId, node.name);
      await writeFile(file, updated + '\n外部编辑');
      await deny({ ...next, operation: 'append', markdown: tail }, /REVISION_CONFLICT/);
      await registry.revoke(grantId);
      await deny(
        { ...next, operation: 'append', markdown: tail },
        /AGENT_ACCESS_DENIED|authorization|revoked/i,
      );
    },
    { editable: true, markdown: before },
  );
}
assert(elapsed.get('append')!.tokens < elapsed.get('full')!.tokens);
