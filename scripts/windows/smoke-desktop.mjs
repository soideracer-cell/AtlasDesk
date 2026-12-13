/* global URL, window, document, DataTransfer, File, ClipboardEvent, fetch, AbortController */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { join, basename } from 'node:path';
import process from 'node:process';
import console from 'node:console';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { launchMcp } from '../../server/test/mcp-client.ts';

const [fixture, app, port, mode] = process.argv.slice(2);
const noteHeading = 'Candidate save after restart';
assert(
  fixture && app && /^\d+$/.test(port ?? '') && /^atlasdesk-desktop-check-/.test(basename(fixture)),
);
await access(join(fixture, 'desktop-smoke-fixture'));
const boardRoot = join(fixture, 'data');
const boardUrl = 'http://127.0.0.1:' + process.env.ATLASDESK_PORT;
const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 12_000 });
const context = browser.contexts()[0];
assert(context, 'Expected an isolated browser context');
const page = context.pages()[0] ?? (await context.waitForEvent('page', { timeout: 5000 }));
assert(page, 'Expected the packaged WebView');
let external, peer;
try {
  await page.getByRole('region', { name: '画布', exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(new URL(page.url()).origin, boardUrl);
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.evaluate(() => window.atlasDeskCloseStatus?.()), 'ready');
  if (mode === 'reopen') {
    await page.getByRole('heading', { name: noteHeading, exact: true }).waitFor();
    await page.getByText('fixture.csv', { exact: true }).first().waitFor();
    await writeFile(
      join(fixture, 'evidence', 'saved-after-restart'),
      'Saved note and CSV visible after restart.\n',
    );
    console.log('Saved note and CSV visible in the reopened desktop window.');
    process.exit(0);
  }

  const csv = 'category,amount\npaper,12\nink,8\n';
  const source = join(fixture, 'fixture.csv');
  await writeFile(source, csv);
  const toolbar = page.getByRole('group', { name: '画布工具栏' });
  const { version } = JSON.parse(await readFile(join(app, 'frontend', 'package.json'), 'utf8'));
  const boardMenu = page.getByRole('button', { name: '画布菜单' });
  await boardMenu.click();
  await page.getByText('AtlasDesk v' + version, { exact: true }).waitFor();
  await boardMenu.click();
  await toolbar.getByRole('button', { name: '新建便签' }).click();
  const editor = page.getByRole('dialog');
  await editor.getByRole('button', { name: '源码', exact: true }).click();
  await editor.getByRole('textbox', { name: 'Markdown 原文' }).fill('# Candidate initial note');
  await editor.getByRole('button', { name: '保存便签' }).click();
  const note = page.locator('article.canvas-node-markdown').filter({
    has: page.getByRole('heading', { name: 'Candidate initial note', exact: true }),
  });
  await note.getByRole('button', { name: '编辑', exact: true }).click();
  await editor.getByRole('button', { name: '源码', exact: true }).click();
  await editor.getByRole('textbox', { name: 'Markdown 原文' }).fill('# ' + noteHeading);
  await editor.getByRole('button', { name: '保存便签' }).click();
  await page.getByRole('heading', { name: noteHeading, exact: true }).waitFor();
  await toolbar.getByRole('button', { name: '导入', exact: true }).click();
  const chooser = page.waitForEvent('filechooser');
  await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
  await (await chooser).setFiles(source);
  await page.getByText('fixture.csv', { exact: true }).first().waitFor();

  await page.evaluate(async () => {
    const pane = document.querySelector('[role=region][aria-label="画布"]');
    const canvas = document.createElement('canvas');
    canvas.width = 96;
    canvas.height = 48;
    const context = canvas.getContext('2d');
    context.fillStyle = '#2683bb';
    context.fillRect(0, 0, 96, 48);
    context.fillStyle = 'white';
    context.font = '15px sans-serif';
    context.fillText('AtlasDesk', 12, 32);
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    const transfer = new DataTransfer();
    transfer.items.add(new File([image], 'desktop-fixture.png', { type: 'image/png' }));
    pane.dispatchEvent(
      new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }),
    );
  });
  await page.getByText('desktop-fixture.png', { exact: true }).first().waitFor();

  let received = false;
  external = createServer((request, response) => {
    if (request.url === '/atlasdesk-desktop-fiction') received = true;
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end('AtlasDesk native browser handoff demonstration');
  });
  external.listen(0, '127.0.0.1');
  await once(external, 'listening');
  const target = 'http://127.0.0.1:' + external.address().port + '/atlasdesk-desktop-fiction';
  await page.evaluate((href) => {
    const a = document.createElement('a');
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Desktop smoke external link';
    a.style.cssText = 'position:fixed;top:75px;left:16px;z-index:99999;background:#fff;color:#111';
    document.body.append(a);
  }, target);
  await page.getByRole('link', { name: 'Desktop smoke external link', exact: true }).click();
  for (let tries = 0; !received && tries < 20; tries++) await delay(200);
  assert.equal(new URL(page.url()).origin, boardUrl);
  await page
    .getByRole('link', { name: 'Desktop smoke external link', exact: true })
    .evaluate((a) => a.remove());
  console.log('External default browser made local fixture request:', received);

  const uiFetch = (url, method = 'GET', body) =>
    page.evaluate(
      async ({ url, method, body }) => {
        const response = await fetch(url, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
        });
        if (!response.ok) throw new Error(method + ' ' + url + ': ' + response.status);
        return response.status === 204 ? null : response.json();
      },
      { url, method, body },
    );
  const accessPath = '/api/v1/agent-access';
  const issued = await uiFetch(accessPath, 'POST', {
    role: 'edit',
    label: 'Desktop fixture',
    zoneIds: null,
    unassigned: true,
    content: true,
    files: false,
    targets: [],
    minutes: 10,
    attachments: true,
  });
  const peerHandle = await launchMcp({
    command: join(app, 'runtime', 'node.exe'),
    args: [
      join(app, 'server', 'dist', 'mcp', 'main.js'),
      '--data-dir',
      boardRoot,
      '--grant-token',
      issued.token,
    ],
  });
  peer = peerHandle;
  const board = await uiFetch('/api/v1/board');
  const file = board.nodes.find((n) => n.name === 'fixture.csv');
  assert(file, 'Expected imported file');
  const status = await uiFetch(accessPath);
  const connection = status.connections.find((x) => x.grantId === issued.grant.id);
  assert(connection);
  const shareId = randomUUID();
  const sharePath = accessPath + '/selection/' + connection.id + '/' + shareId;
  await page.evaluate(
    async ({ url, id, rev }) => {
      const controller = new AbortController();
      window.atlasDeskSmokeShare = controller;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeIds: [id], expectedRevision: rev }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error('Share creation failed: ' + response.status);
      window.atlasDeskSmokeSharedStream = response.body;
    },
    { url: sharePath, id: file.id, rev: board.revision },
  );
  const resolve = async (name, args) => {
    const reply = await peer.client.callTool({ name, arguments: args });
    assert(!reply.isError, 'MCP ' + name + ' failed');
    return JSON.parse(reply.content[0].text);
  };
  const shared = await resolve('get', { shareId });
  assert.equal(shared.items[0].id, file.id);
  const { items } = await resolve('prepare_files', { shareId, expectedRevision: board.revision });
  assert.equal(items[0].status, 'ready');
  assert.equal(await readFile(items[0].path, 'utf8'), csv);
  const original = join(boardRoot, 'files', file.id, file.name);
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const before = sha(await readFile(original));
  await writeFile(items[0].path, 'changes only in the agent copy');
  assert.equal(sha(await readFile(original)), before);

  await mkdir(join(fixture, 'evidence'), { recursive: true });
  await page.screenshot({ path: join(fixture, 'evidence', 'AtlasDesk-desktop-content.png') });
  assert.equal(await page.evaluate(() => window.atlasDeskCloseStatus?.()), 'ready');
  await writeFile(
    join(fixture, 'evidence', 'native-ready'),
    JSON.stringify({
      fixture: true,
      browserHandoff: received,
      title: await page.title(),
      nativeBoard: true,
      png: true,
      agentOriginalUnchanged: true,
      copy: items[0].path,
    }),
  );
  // The separate Windows test driver closes the actual top-level window.
  for (let i = 0; i < 140; i++) {
    if (
      !(await fetch(boardUrl + '/api/v1/health').then(
        () => true,
        () => false,
      ))
    )
      break;
    await delay(200);
  }
  assert.equal(
    await fetch(boardUrl + '/api/v1/health').then(
      () => true,
      () => false,
    ),
    false,
  );
  await assert.rejects(access(items[0].path), { code: 'ENOENT' });
  await writeFile(
    join(fixture, 'evidence', 'native-complete'),
    'Service stopped and attachment copy removed.\n',
  );
  console.log(
    'Real WebView: automatic login, native import, synthetic image paste, STDIO share/copy and exit cleanup verified.',
  );
} finally {
  if (external) external.closeAllConnections();
  await Promise.race([
    Promise.allSettled([peer?.close(), browser.close()]),
    delay(2500, undefined, { ref: false }),
  ]);
}
