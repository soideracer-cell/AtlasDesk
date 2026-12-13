import assert from 'node:assert/strict';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { id, noteText } from './fixture.js';
import { withSharedCards } from './shared-cards.js';
import { readResult, discovery } from './measure.js';

for (const long of [false, true]) {
  await withSharedCards(
    long,
    async ({ a, b, registry, connection, grantId, ids, shareId, store }) => {
      const events: ReturnType<typeof readResult>['usage'][] = [];
      async function call(args: Record<string, unknown>, name = 'get') {
        const reply = (await a.client.callTool({ name, arguments: args })) as CallToolResult;
        assert(!reply.isError, JSON.stringify(reply.content).slice(0, 120));
        const { data, usage } = readResult(name, args, reply, true);
        assert(data && !usage.duplicateRepresentation);
        assert(usage.response.bytes <= 64 * 1024);
        events.push(usage);
        return data;
      }
      function report(label: string) {
        const costs = ['request', 'body', 'response'].map((k) => {
          const metric = k as 'request' | 'body' | 'response';
          return [
            k,
            events.reduce((n, e) => n + e[metric].bytes, 0),
            events.reduce((n, e) => n + e[metric].tokens, 0),
          ];
        });
        console.log(label, events.length, costs);
        events.length = 0;
      }
      async function denied(peer: typeof a, args: Record<string, unknown>) {
        const reply = await peer.client.callTool({ name: 'get', arguments: args });
        assert(reply.isError);
        const message = JSON.stringify(reply.content);
        assert(!message.includes(noteText.slice(0, 10)) && !message.includes('atlasdesk-board-'));
        return message;
      }
      const batch = { shareId, body: true, compact: false };
      if (long) {
        let page = await call(batch);
        const first = page.nextCursor;
        assert(first);
        const items = [...page.items];
        while (page.nextCursor) {
          assert(events.length < 10);
          page = await call({ ...batch, cursor: page.nextCursor });
          items.push(...page.items);
        }
        assert.deepEqual([...new Set(items.map((n) => n.id))], ids);
        assert.equal(items.map((n) => n.markdown).join(''), noteText);
        report('long');
        await denied(a, { ...batch, cursor: first, body: false });
        await denied(a, { ...batch, shareId: id(7001), cursor: first });
        await denied(a, { ...batch, cursor: first + 'x' });
        registry.stopShare(connection, shareId);
        await denied(a, { ...batch, cursor: first });
        registry.share(
          connection,
          shareId,
          store.read(),
          { expectedRevision: store.read().revision, nodeIds: ids },
          () => {},
        );
        await denied(a, { ...batch, cursor: first });
        await registry.revoke(grantId);
        await denied(a, batch);
        return;
      }
      console.log('scoped', (await discovery(a.client)).list);
      const selected = await call({ selection: shareId }, 'revision');
      assert.deepEqual(selected.nodeIds, ids);
      const old = [];
      for (const nodeId of ids)
        old.push(await call({ nodeId, compact: true, ...(nodeId === id(9) && { body: true }) }));
      const selection = events.shift()!;
      const singles = events.slice();
      report('old-explicit');
      events.push(selection, ...singles);
      report('old');
      const known = await call(batch);
      assert.deepEqual(known.items, old);
      assert.equal(known.nextCursor, null);
      report('known');
      const shares = await call({ selection: 'list' }, 'revision');
      assert.deepEqual(
        (shares.shares as { name: string }[]).map((s) => s.name),
        ['资料', '资料'],
      );
      assert.deepEqual(await call(batch), known);
      report('choose');
      assert.deepEqual(await call({ nodeIds: ids, body: true, compact: false }), known);
      report('explicit');
      const summary = await call({ shareId });
      assert.deepEqual(
        summary.items.map((i) => i.id),
        ids,
      );
      assert(!summary.items.some((i) => 'markdown' in i));
      report('summary');
      assert.deepEqual(
        (await call({ nodeIds: [id(1), id(0), id(1)] })).items.map((i) => i.id),
        [id(1), id(0)],
      );
      for (const args of [
        {},
        { shareId, nodeIds: ids },
        { nodeId: id(0), shareId },
        { nodeIds: [] },
        { nodeIds: Array(101).fill(id(0)) },
        { nodeIds: [id(0).toUpperCase()] },
        { nodeIds: [id(0).slice(0, 14) + '1' + id(0).slice(15)] },
      ])
        await denied(a, args);
      await denied(b, { shareId });
      await denied(b, { nodeIds: [id(9)], body: true });
      assert.equal(
        await denied(b, { nodeIds: [id(0), id(5)] }),
        await denied(b, { nodeIds: [id(0), id(8000)] }),
      );
    },
  );
}
