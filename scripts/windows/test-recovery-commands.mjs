// Runs the actual Windows launcher from a newly extracted candidate.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdtemp, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const [archive, mode] = process.argv.slice(2);
assert(process.platform === 'win32' && archive && (!mode || mode === '--expect-legacy-order'));
const legacy = mode === '--expect-legacy-order';
const run = promisify(execFile);
const fixture = await mkdtemp(join(await realpath(tmpdir()), 'AtlasDesk recovery commands '));
const app = join(fixture, '解压 程序');
const root = join(fixture, 'AtlasDesk-Data');
const board = join(root, 'Board');
const repository = join(fixture, '独立 备份仓库');
const exe = join(app, 'AtlasDesk.Cli.exe');
const node = join(app, 'runtime', 'node.exe');
const env = {
  ...process.env,
  ATLASDESK_DATA_DIR: board,
  ATLASDESK_IMPORT_DIR: join(root, 'Inbox'),
};
delete env.NODE_OPTIONS;
delete env.NODE_PATH;
await run(
  'pwsh',
  [
    '-NoProfile',
    '-Command',
    '[IO.Compression.ZipFile]::ExtractToDirectory($env:ATLAS_TEST_ZIP, $env:ATLAS_TEST_APP)',
  ],
  {
    env: { ...env, ATLAS_TEST_ZIP: resolve(archive), ATLAS_TEST_APP: app },
    windowsHide: true,
    timeout: 120_000,
  },
);
await access(join(app, 'portable.flag'));

const note = randomUUID();
const attachment = randomUUID();
const noteName = '中文 便签.md';
const attachmentName = '中文 附件.csv';
const markdown = '# 合成恢复验收\r\n\r\n仅测试数据 Ω\r\n';
const csv = 'item,count\r\nsynthetic,42\r\n';
const storeUrl = pathToFileURL(join(app, 'server', 'dist', 'storage', 'board-store.js')).href;
const seed = [
  "import { Readable } from 'node:stream';",
  'const { BoardStore } = await import(' + JSON.stringify(storeUrl) + ');',
  'const store = await BoardStore.open(' + JSON.stringify(board) + ', { init: true });',
  'try {',
  '  await store.createManagedMarkdown(' +
    JSON.stringify({ id: note, name: noteName, markdown, x: 70, y: 70, expectedRevision: 0 }) +
    ');',
  '  await store.importManagedFile(' +
    JSON.stringify({ id: attachment, name: attachmentName, x: 480, y: 70, expectedRevision: 1 }) +
    ', Readable.from([Buffer.from(' +
    JSON.stringify(csv) +
    ')]));',
  '} finally { await store.close(); }',
].join('\n');
await run(node, ['--input-type=module', '-e', seed], { env, windowsHide: true, timeout: 20_000 });

const invoke = (args) => run(exe, args, { cwd: app, env, windowsHide: true, timeout: 20_000 });
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function fromGuide(line, id, destination) {
  // Substitute only the documented placeholders, preserving order and quoting.
  const command = line
    .replace('<仓库>', () => repository)
    .replace('<恢复点ID>', () => id)
    .replace('<新目录>', () => destination);
  const tokens = [...command.matchAll(/"([^"]+)"|([^\s"]+)/g)].map(
    ([, quoted, bare]) => quoted ?? bare,
  );
  assert.match(tokens.shift() ?? '', /^(?:\.\\)?AtlasDesk\.Cli\.exe$/);
  return { command, tokens };
}

for (const [flag, kind] of [
  ['--backup-now', 'full'],
  ['--backup-incremental', 'incremental'],
]) {
  const { id } = JSON.parse((await invoke([flag, '--backup-root', repository])).stdout);
  const record = JSON.parse(await readFile(join(repository, id, 'manifest.json'), 'utf8'));
  assert.equal(record.schemaVersion, kind === 'full' ? 1 : 2);
  const guide = await readFile(join(repository, id, 'RECOVERY.txt'), 'utf8');
  const lines = guide.split(/\r?\n/).filter((line) => /^(?:\.\\)?AtlasDesk\.Cli\.exe /.test(line));
  assert.equal(lines.length, 2);
  const destination = join(fixture, '新 恢复目录 ' + kind);
  const commands = lines.map((line) => fromGuide(line, id, destination));
  for (const [index, verb] of ['--verify-backup', '--restore-backup'].entries()) {
    const { command, tokens: args } = commands[index];
    assert.equal(args.filter((arg) => arg === verb).length, 1);
    if (legacy) {
      assert.equal(args[0], '--backup-root');
      await assert.rejects(invoke(args), { code: 1, stderr: /Expected a mode and its argument\./ });
      process.stdout.write(kind + ' reproduced: ' + verb + '\n');
      // Positive control: same executable, same parameters, only the action comes first.
      const commandsAt = args.indexOf(verb);
      const action = args.splice(commandsAt, 2);
      args.unshift(...action);
    }
    let stdout;
    if (legacy) {
      ({ stdout } = await invoke(args));
    } else {
      assert.equal(args[0], verb);
      const tail = index === 0 ? '' : ' --restore-to "' + destination + '"';
      assert.equal(
        command,
        '.\\AtlasDesk.Cli.exe ' + verb + ' ' + id + ' --backup-root "' + repository + '"' + tail,
      );
      assert.match(id, /^[a-f0-9-]{36}$/);
      assert(!/[\r\n"`$]/.test(repository + destination));
      // Run the copied PowerShell command, rather than re-quoting its arguments.
      ({ stdout } = await run(
        'pwsh',
        ['-NoProfile', '-Command', command + '; exit $LASTEXITCODE'],
        {
          cwd: app,
          env,
          windowsHide: true,
          timeout: 20_000,
        },
      ));
    }
    const result = JSON.parse(stdout);
    assert.equal(result.id, id);
    if (index === 1) {
      const data = join(destination, 'AtlasDesk-Data');
      assert.equal(result.data, data);
      for (const [cardId, name, expected] of [
        [note, noteName, markdown],
        [attachment, attachmentName, csv],
      ]) {
        const tail = ['files', cardId, name];
        const original = sha256(await readFile(join(board, ...tail)));
        assert.equal(original, sha256(expected));
        assert.equal(sha256(await readFile(join(data, 'Board', ...tail))), original);
      }
    }
  }
  process.stdout.write(
    kind + ': generated verify/restore, Unicode and space paths, both hashes OK\n',
  );
}
