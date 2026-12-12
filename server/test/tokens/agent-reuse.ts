import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { temporaryBoard } from '../../../tests/fixtures/temporary-board.js';
import { listenForMcp } from '../../src/mcp/connection.js';
import { diagnosticsFor } from '../../src/mcp/diagnostics.js';
import { BoardStore } from '../../src/storage/board-store.js';
import { fixture, fixtureVersion, id, matchTitle, writeFixture } from './fixture.js';

type Item = { type: string; text?: string; server?: string; tool?: string; status?: string };
type Frame = {
  id?: number;
  method?: string;
  result?: unknown;
  error?: { code: number };
  params?: {
    item?: Item;
    turn?: { status: string };
    tokenUsage?: { total: Record<string, number> };
  };
};

const login = spawnSync('codex', ['login', 'status'], { encoding: 'utf8' });
assert(login.status === 0 && `${login.stdout}${login.stderr}`.includes('ChatGPT'));
const configured = JSON.parse(
  execFileSync('codex', ['mcp', 'list', '--json'], { encoding: 'utf8' }),
) as { name: string }[];
const disabled = configured
  .filter(({ name }) => name !== 'atlasdesk')
  .flatMap(({ name }) => [
    '-c',
    `mcp_servers.${JSON.stringify(name)}={ enabled = false, command = ${JSON.stringify(process.execPath)} }`,
  ]);

async function checkSession(root: string, cwd: string) {
  const launcher = fileURLToPath(new URL('../../dist/mcp/main.js', import.meta.url));
  const toml = `{ command = ${JSON.stringify(process.execPath)}, args = ${JSON.stringify([launcher, '--data-dir', root])}, required = true }`;
  const child = spawn(
    'codex',
    [
      'app-server',
      '--disable',
      'plugins',
      '--disable',
      'apps',
      ...disabled,
      '-c',
      `mcp_servers.atlasdesk=${toml}`,
    ],
    { cwd, windowsHide: true },
  );
  const closed = once(child, 'close');
  const timer = setTimeout(() => child.kill(), 180_000);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const lines = createInterface({ input: child.stdout });
  const stdout = lines[Symbol.asyncIterator]();
  const queued: Frame[] = [];
  let requestId = 0;
  async function read() {
    const chunk = await stdout.next();
    if (chunk.done)
      throw new Error(
        'Codex app-server stopped before replying: ' + stderr.replaceAll(root, '<fixture>'),
      );
    return JSON.parse(chunk.value) as Frame;
  }
  function send(frame: object) {
    child.stdin.write(JSON.stringify(frame) + '\n');
  }
  async function call<T>(method: string, params: object) {
    const id = ++requestId;
    send({ id, method, params });
    for (;;) {
      const response = await read();
      if (response.id !== id || response.method) {
        queued.push(response);
        continue;
      }
      if (response.error) throw new Error(`${method} returned RPC error ${response.error.code}`);
      return response.result as T;
    }
  }
  try {
    await call('initialize', { clientInfo: { name: 'atlasdesk-validation', version: '1' } });
    send({ method: 'initialized' });
    const { thread, model } = await call<{ thread: { id: string }; model: string }>(
      'thread/start',
      {
        cwd,
        ephemeral: true,
        sandbox: 'read-only',
        approvalPolicy: 'never',
      },
    );
    const threadId = thread.id;
    const status = await call<{ data: { name: string; tools: Record<string, unknown> }[] }>(
      'mcpServerStatus/list',
      { threadId, serverName: 'atlasdesk' },
    );
    const tools = Object.keys(
      status.data.find(({ name }) => name === 'atlasdesk')?.tools ?? {},
    ).sort();
    assert.equal(tools.length, 18);
    const turns = [];
    let previousUsage: Record<string, number> = {};
    for (const [task, text] of [
      [
        'T01',
        '请使用服务名为 atlasdesk 的本次隔离连接。刚连接到画布，请报告当前版本号、卡片总数和分区总数。',
      ],
      [
        'T02',
        `请在这个画布中查到标题为「${matchTitle}」的网站，报告卡片 ID、所属分区 ID 和世界坐标。`,
      ],
    ]) {
      await call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] });
      const calls = [];
      let answer = '';
      let usage: Record<string, number> | undefined;
      for (;;) {
        const frame = queued.shift() ?? (await read());
        if (frame.method === 'thread/tokenUsage/updated') usage = frame.params?.tokenUsage?.total;
        if (frame.method === 'item/completed') {
          const item = frame.params?.item;
          if (item?.type === 'agentMessage') answer = item.text ?? '';
          if (item?.type === 'mcpToolCall') {
            assert.equal(item.server, 'atlasdesk');
            assert.notEqual(item.tool, 'snapshot');
            calls.push({ tool: item.tool, status: item.status });
          }
        }
        if (frame.method === 'turn/completed') {
          assert.equal(frame.params?.turn?.status, 'completed');
          break;
        }
      }
      assert(calls.length > 0);
      assert(calls.every(({ status }) => status === 'completed'));
      const expected = task === 'T01' ? ['10', '500', '40'] : [id(8), id(5001), '2955', '4550'];
      for (const value of expected)
        assert(answer.includes(value), `${task} final answer omitted a required field`);
      const clientUsage = usage
        ? Object.fromEntries(
            Object.entries(usage).map(([key, value]) => [key, value - (previousUsage[key] ?? 0)]),
          )
        : '不可观测';
      if (usage) previousUsage = usage;
      turns.push({ task, calls, clientUsage });
    }
    return { model, tools, turns };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    const shutdown = setTimeout(() => child.kill(), 2000);
    try {
      await closed;
    } finally {
      clearTimeout(shutdown);
      lines.close();
    }
  }
}

const { root, dispose } = await temporaryBoard(false);
try {
  const cwd = join(root, 'work');
  await mkdir(cwd);
  await writeFixture(root, fixture('M'));
  const store = await BoardStore.open(root);
  const initial = store.read();
  try {
    const stop = await listenForMcp(root, store);
    try {
      const evidence = await checkSession(root, cwd);
      const diagnostic = diagnosticsFor(store).report();
      assert.deepEqual(store.read(), initial);
      assert(
        diagnostic.connections.some(
          ({ operations }) =>
            operations.some(({ operation }) => operation === 'revision') &&
            operations.some(({ operation }) => operation === 'search'),
        ),
        'Both turns must use the same AtlasDesk STDIO connection',
      );
      const output = 'validation-results/mcp-agent-reuse';
      await mkdir(output, { recursive: true });
      await writeFile(
        join(output, 'report.json'),
        JSON.stringify(
          {
            client: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(),
            fixtureVersion,
            success: true,
            ...evidence,
            diagnostic,
          },
          null,
          2,
        ) + '\n',
      );
      console.log(
        `T01 and T02 passed on one ${evidence.model} session with ${evidence.tools.length} AtlasDesk tools.`,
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
