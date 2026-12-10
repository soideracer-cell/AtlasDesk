import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { BoardState } from '@atlasdesk/shared';
import { temporaryBoard } from '../../../tests/fixtures/temporary-board.js';
import { listenForMcp } from '../../src/mcp/connection.js';
import { diagnosticsFor } from '../../src/mcp/diagnostics.js';
import { BoardStore } from '../../src/storage/board-store.js';
import {
  fixture,
  fixtureVersion,
  id,
  matchGroup,
  matchTitle,
  startRevision,
  writeFixture,
} from './fixture.js';
import { readResult, readsWholeBoard, tokenizer } from './measure.js';
import { newUrl, newZoneTitle, seedChanges, targetZone, tasks } from './tasks.js';

const { values } = parseArgs({
  options: {
    only: { type: 'string' },
    output: { type: 'string', default: 'validation-results/mcp-agent' },
  },
});
const client = execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim();
const account = spawnSync('codex', ['login', 'status'], { encoding: 'utf8' });
if (account.status !== 0 || !`${account.stdout}${account.stderr}`.includes('ChatGPT'))
  throw new Error('This manual test requires a ChatGPT CLI session.');
const launcher = fileURLToPath(new URL('../../dist/mcp/main.js', import.meta.url));
const prompts = {
  T01: '刚连接到这个画布，请告诉我当前版本号、卡片总数和分区总数。',
  T02: `请查找标题为「${matchTitle}」的网站，报告卡片 ID、所属分区 ID 和世界坐标。`,
  T03: `请把网页 ${newUrl} 收藏到这个画布一次，告诉我结果。`,
  T04: `找齐标题包含「${matchGroup}」的五张卡，建一个叫「${newZoneTitle}」的分区并移入。分区自动找空位即可，无需先浏览现有分区。保留其他卡原样。`,
  T05: `请把分区 ${targetZone} 内的卡片按网格整理。其他分区和区外卡片保持原样。`,
  T06: `请先预览整板紧凑排版，随后执行该方案。锁定分区 ${targetZone}，保留编组和区内相对位置。告诉我预览和实际移动的数量。`,
  T07: '请按对象 ID 核对画布中的全部重叠对。每一对只核对一次。若结果分多页，请接着核对后续各页，直到结束。最终只需报告冲突对的总数。',
  T08: `请从版本 ${startRevision} 起核对这张画布的最近十项修改。逐条列出完整对象 ID，并说明每项是新增、更新还是删除。`,
} as const;
type Scenario = keyof typeof prompts;
type ToolEvent = {
  type: 'mcp_tool_call';
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  result?: CallToolResult | null;
  status: string;
  error?: { message?: string } | null;
};
type Event = {
  type: string;
  item?: ToolEvent | { type: 'agent_message'; text: string };
  usage?: Record<string, number>;
};

async function agent(root: string, work: string, task: Scenario) {
  const toml = `{ command = ${JSON.stringify(process.execPath)}, args = ${JSON.stringify([launcher, '--data-dir', root])}, required = true }`;
  const fixtureWrites = {
    T03: ['import_items'],
    T04: ['create_zone', 'batch_arrange'],
    T05: ['batch_arrange'],
    T06: ['arrange_board'],
  } as Partial<Record<Scenario, string[]>>;
  // Only the writes authorized for this task against its disposable fixture are pre-approved.
  const approvals = (fixtureWrites[task] ?? []).flatMap((tool) => [
    '-c',
    `mcp_servers.atlasdesk.tools.${tool}.approval_mode="approve"`,
  ]);
  const child = spawn(
    'codex',
    [
      'exec',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      '--ephemeral',
      '--color',
      'never',
      '--json',
      '-C',
      work,
      '-c',
      `mcp_servers.atlasdesk=${toml}`,
      ...approvals,
      '-',
    ],
    { windowsHide: true, cwd: work },
  );
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill(), 180_000);
  child.stdin.end(
    '这是隔离的 AtlasDesk 合成画布。请只用已连接的 AtlasDesk MCP 服务处理任务。\n' + prompts[task],
  );
  let answer = '';
  let usage: Event['usage'];
  let model: string | undefined;
  let failedEvents = 0;
  const calls: ToolEvent[] = [];
  const errorLines: string[] = [];
  const errors = createInterface({ input: child.stderr });
  errors.on('line', (line) => {
    if (line.startsWith('model: ')) model = line.slice('model: '.length);
    if (/error|failed|denied/i.test(line) && errorLines.length < 6)
      errorLines.push(line.replaceAll(root, '<fixture>').replaceAll(work, '<work>'));
  });
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line) as Event;
      if (event.type === 'turn.completed') usage = event.usage;
      if (event.type === 'item.completed' && event.item?.type === 'agent_message')
        answer = event.item.text;
      if (event.type === 'item.completed' && event.item?.type === 'mcp_tool_call')
        calls.push(event.item);
      if (event.type === 'turn.failed' || event.type === 'error') failedEvents++;
    }
    const [exit] = await closed;
    if (exit !== 0 || !answer) {
      for (const line of errorLines) console.error(line);
    }
    return { answer, usage, model, calls, failedEvents, exit };
  } finally {
    clearTimeout(timer);
    errors.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
  }
}

const report: object[] = [];
const failures: string[] = [];
const selection = values.only === undefined ? Object.keys(prompts) : values.only.split(',');
for (const requested of selection) {
  assert(Object.hasOwn(prompts, requested), `Unknown Agent scenario: ${requested}`);
  const task = requested as Scenario;
  const { root, dispose } = await temporaryBoard(false);
  try {
    const work = join(root, 'work');
    await mkdir(work);
    await writeFixture(root, fixture('M', { cluster: task === 'T07' ? 9 : undefined }));
    const store = await BoardStore.open(root);
    try {
      if (task === 'T08') await seedChanges(store);
      const before = store.read();
      const stop = await listenForMcp(root, store);
      try {
        const result = await agent(root, work, task);
        const diagnostic = diagnosticsFor(store).report();
        const measured = result.calls.flatMap(({ tool, arguments: args, result }) =>
          result && Array.isArray(result.content) ? [readResult(tool, args, result, false)] : [],
        );
        const verification: string[] = [];
        try {
          assert.equal(result.exit, 0);
          assert(result.answer.trim(), 'No final answer');
          assert(result.calls.length > 0, 'No AtlasDesk call');
          assert(
            result.calls.every(({ server }) => server === 'atlasdesk'),
            'Unexpected MCP server',
          );
          assert(
            !result.calls.some(({ tool }) => tool === 'snapshot'),
            'Unexpected whole-board snapshot',
          );
          assert(
            result.calls.length === measured.length,
            'Client did not receive results for every AtlasDesk call',
          );
          const listedIds = new Set(
            measured.flatMap(({ data, usage }) => {
              if (usage.name === 'search' || usage.name === 'list')
                return (data?.items ?? []).flatMap(({ id }) => (id ? [id] : []));
              return usage.name === 'get' && typeof data?.id === 'string' ? [data.id] : [];
            }),
          );
          assert(!readsWholeBoard(0, listedIds, before), 'Unexpected whole-board index');
          const after = BoardState.parse(
            JSON.parse(await readFile(join(root, 'board.json'), 'utf8')),
          );
          assert.deepEqual(after, store.read());
          if (tasks[task]?.verify) tasks[task].verify!(before, after);
          else assert.deepEqual(after, before);
          switch (task) {
            case 'T01':
              for (const count of [500, 40, startRevision])
                assert(new RegExp(`\\b${count}\\b`).test(result.answer));
              break;
            case 'T02': {
              const node = before.nodes.find(({ id: nodeId }) => nodeId === id(8))!;
              for (const expected of [node.id, node.zoneId, node.x, node.y])
                assert(result.answer.includes(String(expected)));
              break;
            }
            case 'T03':
              assert.equal(result.calls.filter(({ tool }) => tool === 'import_items').length, 1);
              break;
            case 'T06': {
              const layout = result.calls.filter(({ tool }) => tool === 'arrange_board');
              assert.equal(layout.length, 2);
              assert.equal(layout[0]!.arguments.dryRun, true);
              assert(!layout[1]!.arguments.dryRun);
              const [preview, applied] = measured.filter(
                ({ usage }) => usage.name === 'arrange_board',
              );
              assert.equal(preview?.data?.zoneCount, applied?.data?.zoneCount);
              assert.equal(preview?.data?.nodeCount, applied?.data?.nodeCount);
              assert.equal(preview?.data?.revision, before.revision);
              assert.equal(applied?.data?.revision, before.revision + 1);
              break;
            }
            case 'T07': {
              const pairs = measured
                .flatMap(({ data }) => data?.items ?? [])
                .filter(({ a, b }) => a && b);
              assert.equal(pairs.length, 36);
              assert.equal(new Set(pairs.map(({ a, b }) => [a, b].sort().join(':'))).size, 36);
              assert(/\b36\b/.test(result.answer));
              break;
            }
            case 'T08': {
              const changes = measured
                .flatMap(({ data }) => data?.items ?? [])
                .filter(({ op }) => op);
              assert.equal(changes.length, 10);
              assert.deepEqual(changes.map(({ op }) => op).sort(), [
                'added',
                'deleted',
                'deleted',
                ...Array<string>(7).fill('updated'),
              ]);
              for (const { id: changeId } of changes)
                assert(
                  changeId && result.answer.includes(changeId),
                  'Final answer omitted a changed ID',
                );
              break;
            }
          }
          assert(
            measured.every(({ issues }) => issues.length === 0),
            'Unexpected MCP data or page size',
          );
        } catch (error) {
          failures.push(task);
          verification.push(
            error instanceof Error ? error.message.split('\n', 1)[0]! : 'Verification failed',
          );
        }
        report.push({
          task,
          success: verification.length === 0,
          verification,
          model: result.model,
          clientUsage: result.usage ?? '不可观测',
          exit: result.exit,
          failedEvents: result.failedEvents,
          toolSequence: result.calls.map(({ tool, status, error }) => ({
            tool,
            status,
            ...(status === 'failed' && {
              failure: /read.only|sandbox|approv|policy|denied/i.test(error?.message ?? '')
                ? 'client-policy'
                : /timeout|timed.out/i.test(error?.message ?? '')
                  ? 'timeout'
                  : 'other',
            }),
          })),
          measured: measured.map(({ usage }) => usage),
          diagnostic,
        });
        console.log(
          `${task}: ${verification.length ? '待验收' : '通过'} · ${result.calls.map(({ tool }) => tool).join(', ')}`,
        );
      } finally {
        await stop();
      }
    } finally {
      await store.close();
    }
  } finally {
    await dispose();
  }
}
await mkdir(resolve(values.output), { recursive: true });
await writeFile(
  join(values.output, 'report.json'),
  JSON.stringify(
    {
      client,
      fixtureVersion,
      tokenizer,
      mode: 'cold',
      report,
      failures,
    },
    null,
    2,
  ) + '\n',
);
if (failures.length) process.exitCode = 1;
