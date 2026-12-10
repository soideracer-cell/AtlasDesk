import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { BoardState } from '@atlasdesk/shared';
import { ErrorCode, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { temporaryBoard } from '../../../tests/fixtures/temporary-board.js';
import { allowFileImports } from '../../src/storage/import-directory.js';
import { launchMcp } from '../mcp-client.js';
import {
  attachment,
  fixture,
  fixtureVersion,
  id,
  noteText,
  type Size,
  writeFixture,
} from './fixture.js';
import { discovery, tokenizer, Trace } from './measure.js';
import { blocksRelease, compareTokens, type Blocker } from './regression.js';
import { control, fullBoardControl, newUrl, seedChanges, tasks } from './tasks.js';

const { values } = parseArgs({
  options: {
    output: { type: 'string', default: 'validation-results/mcp-tokens' },
    'release-root': { type: 'string' },
    baseline: { type: 'string' },
  },
});
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const baselineCommit = '26572a088d55aa31562f37d9534b2f6300efdce6';
const release = values['release-root'] !== undefined;
const output = resolve(values.output);
const dist = values['release-root']
  ? resolve(values['release-root'], 'server', 'dist')
  : join(repo, 'server', 'dist');

const serverUrl = (file: string) => pathToFileURL(join(dist, file)).href;
const { BoardStore } = (await import(
  serverUrl('storage/board-store.js')
)) as typeof import('../../src/storage/board-store.js');
const { listenForMcp } = (await import(
  serverUrl('mcp/connection.js')
)) as typeof import('../../src/mcp/connection.js');
const launcher = join(dist, 'mcp', 'main.js');
const offlinePreload = new URL('../../../tests/fixtures/block-server-egress.mjs', import.meta.url)
  .href;

// Change only UUIDs generated in this isolated benchmark process. IPC credentials use randomBytes.
const randomUUID = crypto.randomUUID;
let nextId = 9_000;
crypto.randomUUID = () => id(nextId++);
syncBuiltinESMExports();

type ToolSet = 'full' | 'organize';
type Row = ReturnType<Trace['report']> & {
  scenario: string;
  size: Size;
  toolSet: ToolSet;
  success: boolean;
};

const rows: Row[] = [];
const discoveries: Partial<Record<ToolSet, Awaited<ReturnType<typeof discovery>>>> = {};
const caseBudget: Record<string, number> = {
  T01: 100,
  T02: 800,
  T03: 500,
  T04: 1500,
  T05: 500,
  T06: 500,
  T07: 100,
  'T07-ten': 700,
  'T07-pages': 2600,
  T08: 1000,
};
const singleBudget: Record<string, number> = {
  revision: 50,
  get: 500,
  list: 600,
  search: 50,
  create_zone: 150,
  move_zone: 100,
  arrange_board: 100,
  changes_since: 600,
};
const fixed = new Set(['T01', 'T02', 'T03', 'T04', 'T05', 'T07', 'T07-ten', 'T07-pages', 'T08']);
const unavailable: string[] = [];
const sizes: Size[] = ['S', 'M', 'L'];

async function run(scenario: string, size: Size, toolSet: ToolSet) {
  const task = tasks[scenario];
  if (release && !task?.released) {
    unavailable.push(`${size}/${scenario}`);
    return;
  }
  const { root, dispose } = await temporaryBoard(false);
  const inbox = scenario === 'lost-reply' ? await temporaryBoard(false) : undefined;
  try {
    await writeFixture(root, fixture(size, { spare: task?.spare, cluster: task?.cluster }));
    if (inbox) await writeFile(join(inbox.root, 'sample.txt'), attachment);
    nextId = 9_000;
    const store = await BoardStore.open(root);
    try {
      if (scenario === 'T08') await seedChanges(store);
      const before = store.read();
      const imports = inbox ? await allowFileImports(inbox.root, root) : undefined;
      const close = await listenForMcp(root, store, imports);
      try {
        let suppressReply: ((result: CallToolResult) => void) | undefined;
        const start = {
          command: process.execPath,
          args: [
            '--import',
            offlinePreload,
            launcher,
            '--data-dir',
            root,
            ...(toolSet === 'organize' ? ['--tool-set', toolSet] : []),
          ],
        };
        const session = await launchMcp(
          start,
          inbox
            ? (message) => {
                if (!suppressReply || !('result' in message)) return false;
                const receive = suppressReply;
                suppressReply = undefined;
                receive(message.result as CallToolResult);
                return true;
              }
            : undefined,
        );
        try {
          if (!discoveries[toolSet]) {
            discoveries[toolSet] = await discovery(session.client);
            assert.equal(
              discoveries[toolSet].tools.length,
              release ? 12 : toolSet === 'full' ? 18 : 12,
            );
          }
          const trace = new Trace(session.client, before, !release && Boolean(task));
          let success = true;
          try {
            if (task) {
              await task.run(trace, before, release);
              const after = BoardState.parse(
                JSON.parse(await readFile(join(root, 'board.json'), 'utf8')),
              );
              assert.deepEqual(after, store.read());
              if (task.verify) task.verify(before, after);
              else assert.deepEqual(after, before);
              assert((await readFile(join(root, 'assets', `${id(6201)}.bin`))).equals(attachment));
              assert.equal(
                await readFile(join(root, 'files', id(9), '合成便签.md'), 'utf8'),
                noteText,
              );
            } else if (scenario === 'full-board-capacity') {
              await fullBoardControl(trace, before);
              assert.deepEqual(store.read(), before);
            } else if (inbox) {
              const listed = await trace.call(
                'list_import_files',
                { compact: true },
                { compact: true },
              );
              assert.deepEqual(listed?.entries, [
                { kind: 'file', path: 'sample.txt', bytes: attachment.length },
              ]);
              assert(!Object.hasOwn(listed!, 'importDirectory'));
              const params = {
                expectedRevision: before.revision,
                compact: true,
                items: [{ kind: 'link', url: newUrl }],
              };
              const delivered = new Promise<CallToolResult>((resolve) => {
                suppressReply = resolve;
              });
              await assert.rejects(
                session.client.callTool({ name: 'import_items', arguments: params }, undefined, {
                  timeout: 500,
                }),
                (error: unknown) =>
                  error instanceof McpError && error.code === ErrorCode.RequestTimeout,
              );
              const response = await Promise.race([
                delivered,
                new Promise<never>((_resolve, reject) => {
                  const timer = setTimeout(
                    () => reject(new Error('Server never returned the suppressed reply')),
                    5000,
                  );
                  timer.unref();
                }),
              ]);
              trace.record('import_items', params, response, { compact: true, timedOut: true });
              const found = await trace.call(
                'search',
                { compact: true, query: newUrl },
                { compact: true },
              );
              assert.equal(found?.total, 1);
              tasks.T03!.verify!(before, store.read());
            } else {
              await control(trace, store);
            }
          } catch (error) {
            success = false;
            trace.issues.add('incorrect-result');
            console.error(
              `${toolSet}/${size}/${scenario}: ${error instanceof Error ? error.message : 'verification failed'}`,
            );
          }
          rows.push({ scenario, size, toolSet, success, ...trace.report() });
        } finally {
          await session.close();
        }
      } finally {
        await close();
      }
    } finally {
      await store.close();
    }
  } finally {
    try {
      await inbox?.dispose();
    } finally {
      await dispose();
    }
  }
}

try {
  for (const size of sizes) {
    for (const scenario of Object.keys(tasks)) await run(scenario, size, 'full');
  }
  if (!release) {
    await run('T01', 'reference', 'full');
    await run('single-and-controls', 'M', 'full');
    await run('full-board-capacity', 'L', 'full');
    await run('lost-reply', 'S', 'full');
    for (const scenario of Object.keys(tasks)) await run(scenario, 'M', 'organize');
  }
} finally {
  crypto.randomUUID = randomUUID;
  syncBuiltinESMExports();
}

const key = ({ toolSet, size, scenario }: Pick<Row, 'toolSet' | 'size' | 'scenario'>) =>
  `${toolSet}/${size}/${scenario}`;
type Comparable = {
  fixtureVersion: number;
  tokenizer: typeof tokenizer;
  commit: string;
  discoveries: typeof discoveries;
  rows: Pick<Row, 'toolSet' | 'size' | 'scenario' | 'body' | 'request' | 'response' | 'success'>[];
};
const baselinePath =
  values.baseline ??
  (!release ? join(repo, 'docs', 'benchmarks', 'mcp-v0.4.5-mcp.2.json') : undefined);
const baseline = baselinePath
  ? (JSON.parse(await readFile(baselinePath, 'utf8')) as Comparable)
  : undefined;
if (baseline) {
  assert.equal(baseline.fixtureVersion, fixtureVersion, 'Benchmarks must use the same fixture');
  assert.deepEqual(baseline.tokenizer, tokenizer);
  assert(baseline.rows.every(({ success }) => success));
}
const before = new Map(baseline?.rows.map((row) => [key(row), row]));
const comparisons = [];
const dimensions = ['request', 'body', 'response'] as const;
for (const row of rows) {
  if (release || !tasks[row.scenario]) continue;
  const previous = before.get(key(row));
  for (const metric of dimensions) {
    comparisons.push({
      scenario: key(row),
      metric,
      ...compareTokens(
        previous?.[metric].tokens,
        row[metric].tokens,
        metric === 'body' ? caseBudget[row.scenario] : undefined,
      ),
    });
    if (row.size === 'L' && fixed.has(row.scenario)) {
      const small = rows.find((item) => item.size === 'S' && item.scenario === row.scenario)!;
      comparisons.push({
        scenario: `scale/${row.scenario}`,
        metric,
        ...compareTokens(small[metric].tokens, row[metric].tokens),
      });
    }
  }
}
const controls = rows.find(({ scenario }) => scenario === 'single-and-controls');
for (const [name, max] of Object.entries(singleBudget)) {
  const event =
    controls?.tools.find((tool) => tool.name === name && !tool.error) ??
    rows
      .find(
        ({ size, scenario }) =>
          size === 'M' && scenario === (name === 'arrange_board' ? 'T06' : 'T08'),
      )
      ?.tools.find((tool) => tool.name === name);
  if (event && !release)
    comparisons.push({
      scenario: `single/${name}`,
      metric: 'body',
      ...compareTokens(undefined, event.body.tokens, max),
    });
}
if (controls) {
  const count = controls.tools.find((tool) => tool.name === 'list' && !tool.error);
  const firstPage = controls.tools.filter((tool) => tool.name === 'list' && !tool.error)[1];
  comparisons.push(
    {
      scenario: 'single/count',
      metric: 'body',
      ...compareTokens(undefined, count?.body.tokens ?? Infinity, 50),
    },
    {
      scenario: 'single/compact-page',
      metric: 'body',
      ...compareTokens(undefined, firstPage?.body.tokens ?? Infinity, 600),
    },
  );
}
for (const toolSet of ['full', 'organize'] as const) {
  const current = discoveries[toolSet];
  if (!current || release) continue;
  const previous = baseline?.discoveries[toolSet];
  const sameTools = previous?.tools.join(',') === current.tools.join(',');
  const catalogBudget = toolSet === 'full' ? 5500 : 4000;
  for (const metric of ['list', 'names', 'descriptions', 'schemas'] as const) {
    comparisons.push({
      scenario: `discovery/${toolSet}`,
      metric,
      ...compareTokens(
        sameTools ? previous?.[metric].tokens : undefined,
        current[metric].tokens,
        metric === 'list' ? catalogBudget : undefined,
      ),
    });
    if (
      previous &&
      !sameTools &&
      previous.common.tools.join(',') === current.common.tools.join(',')
    )
      comparisons.push({
        scenario: `discovery/${toolSet}/shared-tools`,
        metric,
        ...compareTokens(previous.common[metric].tokens, current.common[metric].tokens),
      });
  }
  comparisons.push({
    scenario: `discovery/${toolSet}`,
    metric: 'instructions',
    ...compareTokens(previous?.instructions.tokens, current.instructions.tokens, 60),
  });
}
if (discoveries.full && discoveries.organize) {
  assert(discoveries.organize.list.bytes < discoveries.full.list.bytes * 0.8);
}

const failures: Blocker[] = rows.flatMap(({ blockers }) => blockers);
const blocked = blocksRelease(comparisons, failures);
const report = {
  version: release
    ? '0.4.5-mcp.2'
    : (JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')) as { version: string })
        .version,
  commit: release
    ? baselineCommit
    : execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  dirty:
    !release && execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() !== '',
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  sdk: '1.32.2',
  fixtureVersion,
  tokenizer,
  baseline: baseline?.commit,
  blocked,
  discoveries,
  unavailable,
  rows,
  comparisons,
};
const table = rows.map(
  (row) =>
    `| ${key(row)} | ${row.success ? '通过' : '失败'} | ${row.calls} | ${row.snapshots} | ${row.request.tokens} | ${row.body.tokens} | ${row.response.tokens} | ${row.blockers.join(', ')} |`,
);
const deviations = comparisons.filter(({ verdict }) => verdict !== 'pass');
await mkdir(output, { recursive: true });
await Promise.all([
  writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n'),
  writeFile(
    join(output, 'summary.md'),
    [
      '# MCP Token 自动化报告',
      '',
      `${report.version} · ${report.commit}${report.dirty ? ' + 工作区' : ''} · ${report.platform}/${report.arch} · Node ${report.node} · MCP SDK ${report.sdk}`,
      '',
      `夹具 v${fixtureVersion}，${tokenizer.package} / ${tokenizer.encoding}，对照 ${baseline?.commit ?? '未载入'}。`,
      '',
      '| 场景 | 正确性 | 调用 | 快照 | 请求 Token | 正文 Token | 完整响应 Token | 阻断 |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |',
      ...table,
      '',
      '## 工具发现',
      '',
      ...Object.entries(discoveries).map(
        ([mode, data]) =>
          `- ${mode} · ${data.tools.length} 项 · 初始化 ${data.instructions.bytes} B / ${data.instructions.tokens} Token · 工具清单 ${data.list.bytes} B / ${data.list.tokens} Token`,
      ),
      '',
      '## 预算与回归',
      '',
      ...deviations.map(
        ({ scenario, metric, previous, current, budget, verdict }) =>
          `- ${scenario} / ${metric} · ${verdict} · ${previous ?? '无对照'} → ${current} Token${budget === undefined ? '' : `（预算 ${budget}）`}`,
      ),
      ...(unavailable.length ? ['', `无发布版可比路径：${unavailable.join('、')}。`] : []),
      '',
      `结果：${blocked ? '阻断' : '通过'}。字节、逐调用与比较明细见 report.json。`,
      '',
    ].join('\n'),
  ),
]);
console.log(
  `${rows.filter(({ success }) => success).length}/${rows.length} MCP token scenarios; ${deviations.length} deviations. ${join(output, 'summary.md')}`,
);
if (blocked) process.exitCode = 1;
