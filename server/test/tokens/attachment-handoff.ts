import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { id } from './fixture.js';
import { discovery, jsonMeasure, readResult } from './measure.js';
import { withSharedCards } from './shared-cards.js';

const csv = Buffer.from('category,amount\npaper,11\nink,19\n');
const mixed = process.argv.includes('--mixed');
const examples = [{ name: 'amounts.csv', bytes: csv }];
if (mixed) {
  for (const name of ['example.pdf', 'example.docx', 'example.xlsx'])
    examples.push({
      name,
      bytes: await readFile(
        new URL('../../../tests/fixtures/original-files/' + name, import.meta.url),
      ),
    });
  examples.push({
    name: 'notes.txt',
    bytes: Buffer.from('AtlasDesk synthetic text for the local client.\n'),
  });
}
const checksum = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');
await withSharedCards(
  false,
  async ({ a, store, shareId, root }) => {
    const noteId = id(9);
    const original = await store.managedPath(id(10));
    const trace: ReturnType<typeof readResult>['usage'][] = [];
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const reply = (await a.client.callTool({ name, arguments: args })) as CallToolResult;
      assert(!reply.isError, JSON.stringify(reply.content));
      const { data, usage } = readResult(name, args, reply, false);
      assert(data);
      trace.push(usage);
      return data;
    };
    const current = await discovery(a.client);
    const { tools } = await a.client.listTools();
    const standalone = tools.find(({ name }) => name === 'prepare_files');
    assert(standalone);
    const without = tools.filter(({ name }) => name !== 'prepare_files');
    const extended = without.map((item) =>
      item.name === 'get'
        ? {
            ...item,
            description:
              item.description +
              ' prepareFiles:true makes local copies; requires expectedRevision and nodeIds or shareId.',
            inputSchema: {
              ...item.inputSchema,
              properties: {
                ...item.inputSchema.properties,
                prepareFiles: { type: 'boolean' },
                expectedRevision: (standalone.inputSchema.properties as Record<string, unknown>)
                  .expectedRevision,
              },
            },
          }
        : item,
    );
    console.log(
      'catalog',
      JSON.stringify({
        actual: current.list,
        without: jsonMeasure({ tools: without }),
        modeledGetExtension: jsonMeasure({ tools: extended }),
      }),
    );
    const shared = await invoke('get', { shareId });
    const file = shared.items.find((item) => item.id === id(10));
    const note = shared.items.find((item) => item.id === noteId);
    assert(file && note);
    const lease = await invoke('prepare_files', {
      expectedRevision: shared.revision,
      nodeIds: mixed ? examples.map((_, i) => id(10 + i)) : [file.id],
    });
    const handoff = lease.items[0]!;
    assert(lease.items.every((item) => item.status === 'ready'));
    assert.equal(lease.items.length, examples.length);
    const path = String(handoff.path);
    assert.equal(checksum(await readFile(path)), checksum(csv));
    const hash = checksum(await readFile(original));
    let result: { rows: number; sum: number };
    if (process.argv.includes('--local-agent')) {
      // Wait for a separate local agent shell to analyze the tool-returned path.
      const input = join(root, 'synthetic-agent-analysis.json');
      console.log(
        'LOCAL_AGENT_READY',
        JSON.stringify({
          path,
          input,
          copies: lease.items.map(({ path, name }) => ({ path, name })),
        }),
      );
      let found: string | undefined;
      for (let wait = 0; wait < 180 && found === undefined; wait++) {
        await delay(500);
        found = await readFile(input, 'utf8').catch(() => undefined);
      }
      assert(found, 'Local agent did not submit the analysis');
      await unlink(input);
      result = JSON.parse(found) as typeof result;
    } else {
      result = JSON.parse(
        execFileSync(
          process.execPath,
          [
            '-e',
            "const d=require('fs').readFileSync(process.argv[1],'utf8').trim().split('\\n').slice(1); process.stdout.write(JSON.stringify({rows:d.length,sum:d.reduce((a,x)=>a+Number(x.split(',')[1]),0)}));",
            path,
          ],
          { encoding: 'utf8' },
        ),
      ) as typeof result;
    }
    assert.deepEqual(result, { rows: 2, sum: 30 });
    const fresh = await invoke('get', { nodeIds: [noteId], compact: false });
    const summary =
      '\n\nCSV reconciliation: ' + result.rows + ' records, total ' + result.sum + '.';
    await invoke('write_markdown', {
      nodeId: noteId,
      expectedRevision: fresh.revision,
      expectedContentId: fresh.items[0]!.contentId,
      operation: 'append',
      markdown: summary,
    });
    assert((await store.readMarkdown(noteId)).markdown.endsWith(summary));
    await writeFile(path, 'agent can modify its own copy only');
    assert.equal(checksum(await readFile(original)), hash);
    const counts = trace.map(({ name, request, response }) => ({
      name,
      request,
      response,
      tokens: request.tokens + response.tokens,
    }));
    console.log(
      'handoff',
      JSON.stringify({
        analysis: result,
        counts,
        roundTripTokens: counts.reduce((sum, x) => sum + x.tokens, 0),
      }),
    );
    await a.close();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (
        !(await access(path).then(
          () => true,
          () => false,
        ))
      )
        break;
      await delay(100);
    }
    await assert.rejects(access(path), { code: 'ENOENT' });
    console.log('copy cleaned; source SHA-256 unchanged; appended result verified');
  },
  { attachments: examples, editable: true },
);
