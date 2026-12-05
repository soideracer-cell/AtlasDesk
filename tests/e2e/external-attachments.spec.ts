import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect } from '@playwright/test';
import { BoardState } from '../../shared/src/index.js';
import { temporaryBoard } from '../fixtures/temporary-board.js';
import { connect, startBoard, test } from './board-fixture.js';

const officeFormats = [
  { extension: 'docx', program: 'WINWORD.EXE', app: 'Word' },
  { extension: 'xlsx', program: 'EXCEL.EXE', app: 'Excel' },
  { extension: 'pptx', program: 'POWERPNT.EXE', app: 'PowerPoint' },
] as const;

const run = promisify(execFile);
async function disposeOfficeWorkspace(workspace: Awaited<ReturnType<typeof temporaryBoard>>) {
  for (let attempt = 0; ; attempt++) {
    try {
      await workspace.dispose();
      return;
    } catch (error) {
      // Office can retain profile file handles briefly after submitting its shutdown request.
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 8 || (code !== 'EBUSY' && code !== 'EPERM')) throw error;
      await delay(350);
    }
  }
}
const powershell = join(
  process.env.SystemRoot ?? 'C:/Windows',
  'System32/WindowsPowerShell/v1.0/powershell.exe',
);

async function runsWindowsPowerShell(script: string, env: NodeJS.ProcessEnv = {}) {
  return run(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    {
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 30_000,
    },
  );
}

async function installedOffice(program: string) {
  const { stdout } = await runsWindowsPowerShell(
    `
    $ErrorActionPreference = 'Stop'
    $key = Get-Item -LiteralPath ('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + $env:ATLASDESK_TEST_OFFICE_PROGRAM)
    $key.GetValue('')
  `,
    { ATLASDESK_TEST_OFFICE_PROGRAM: program },
  );
  return stdout.trim();
}

type ExerciseMode = 'save' | 'discard' | 'read';

async function useOpenOfficeDocument(app: string, path: string, mode: ExerciseMode) {
  // Operate on the exact document the browser opened. Never open a file from this helper.
  await runsWindowsPowerShell(
    `
    $ErrorActionPreference = 'Stop'
    $product = $env:ATLASDESK_TEST_OFFICE_APP
    $path = $env:ATLASDESK_TEST_OFFICE_PATH
    $document = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(22)
    while (!$document -and [DateTime]::UtcNow -lt $deadline) {
      try {
        $application = [Runtime.InteropServices.Marshal]::GetActiveObject($product + '.Application')
        $files = switch ($product) {
          'Word' { $application.Documents }
          'Excel' { $application.Workbooks }
          'PowerPoint' { $application.Presentations }
        }
        $document = $files | Where-Object { $_.FullName -eq $path } | Select-Object -First 1
      } catch { $lookupError = $_ }
      if (!$document) { Start-Sleep -Milliseconds 300 }
    }
    if (!$document) { throw "Office did not open $path ($lookupError)" }
    try {
      if ($env:ATLASDESK_TEST_OFFICE_ACTION -eq 'read') {
        if (!$document.ReadOnly) { throw 'Expected a read-only document' }
      } else {
        if ($document.ReadOnly) { throw 'Expected an editable document' }
        switch ($product) {
          'Word' { $document.Content.InsertAfter('AtlasDesk copy verification') }
          'Excel' { $document.Worksheets.Item(1).Range('A4').Value2 = 'AtlasDesk copy verification' }
          'PowerPoint' {
            $text = $document.Slides.Item(1).Shapes.AddTextbox(1, 20, 20, 300, 50)
            $text.TextFrame.TextRange.Text = 'AtlasDesk copy verification'
          }
        }
        if ($env:ATLASDESK_TEST_OFFICE_ACTION -eq 'save') { $document.Save() }
      }
    } finally {
      try {
        switch ($product) {
          'Word' { $document.Close(0) }
          'Excel' { $document.Close($false) }
          'PowerPoint' { $document.Saved = -1; $document.Close() }
        }
      } catch { Write-Warning ('Could not close Office test copy: ' + $_.Exception.Message) }
    }
  `,
    {
      ATLASDESK_TEST_OFFICE_APP: app,
      ATLASDESK_TEST_OFFICE_PATH: path,
      ATLASDESK_TEST_OFFICE_ACTION: mode,
    },
  );
}

function libreOffice(profile: string) {
  const program =
    process.env.ATLASDESK_LIBREOFFICE_PROGRAM ?? 'C:/Program Files/LibreOffice/program';
  const pipe = `atlasdesk_${randomUUID().replaceAll('-', '')}`;
  const fixture = fileURLToPath(new URL('../fixtures/exercise-libreoffice.py', import.meta.url));
  async function exercise(mode: ExerciseMode | 'terminate' | 'hold', path?: string) {
    await run(join(program, 'python.exe'), [fixture, pipe, mode, ...(path ? [path] : [])], {
      windowsHide: true,
      timeout: 50_000,
    });
  }
  return {
    tool: {
      executable: join(program, 'soffice.exe'),
      args: [
        `-env:UserInstallation=${pathToFileURL(profile).href}`,
        '--headless',
        '--norestore',
        `--accept=pipe,name=${pipe};urp;StarOffice.ServiceManager`,
        '{file}',
      ],
    },
    exercise,
  };
}

test('resolves configured relative tool paths after moving the offline data directory', async ({
  page,
}) => {
  test.skip(process.platform !== 'win32', 'external tool integration is implemented for Windows');
  test.setTimeout(60_000);
  const workspace = await temporaryBoard(false);
  const beforeMove = join(workspace.root, '便携 原目录');
  const afterMove = join(workspace.root, '便携 新目录');
  const toolDirectory = join(beforeMove, '工具 目录');
  const file = '原始资料.txt';
  let server: Awaited<ReturnType<typeof startBoard>> | undefined;
  try {
    await mkdir(toolDirectory, { recursive: true });
    await copyFile(process.execPath, join(toolDirectory, 'editor.exe'));
    await writeFile(
      join(beforeMove, 'external-tools.json'),
      JSON.stringify({
        txt: {
          executable: '工具 目录/editor.exe',
          args: [
            '-e',
            'require("node:fs").appendFileSync(process.argv[1], " external edit")',
            '--',
            '{file}',
          ],
        },
      }),
    );
    server = await startBoard(join(beforeMove, 'Board'), {
      init: true,
      offline: true,
      toolsRoot: beforeMove,
    });
    await page.goto(server.origin);
    await connect(page, server.token);
    const toolbar = page.getByRole('group', { name: '画布工具栏' });
    await toolbar.getByRole('button', { name: '导入', exact: true }).click();
    const chooser = page.waitForEvent('filechooser');
    await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
    await (
      await chooser
    ).setFiles({ name: file, mimeType: 'text/plain', buffer: Buffer.from('original text') });
    const card = page.getByRole('article', { name: file });
    await expect(card).toBeVisible();
    await server.stop();
    await rename(beforeMove, afterMove);

    server = await startBoard(join(afterMove, 'Board'), { offline: true, toolsRoot: afterMove });
    await page.goto(server.origin);
    await connect(page, server.token);
    const manifest = BoardState.parse(
      JSON.parse(await readFile(join(afterMove, 'Board', 'board.json'), 'utf8')),
    );
    const node = manifest.nodes.find((entry) => entry.kind === 'file' && entry.name === file)!;
    const path = join(afterMove, 'Board', 'files', node.id, file);
    await card.getByRole('button', { name: '打开', exact: true }).click();
    await expect
      .poll(() => readFile(path, 'utf8'), { timeout: 15_000 })
      .toBe('original text external edit');
  } finally {
    await server?.stop();
    await workspace.dispose();
  }
});

const officeRuns = [
  { office: 'LibreOffice', formats: officeFormats },
  ...officeFormats.map((format) => ({ office: `Microsoft ${format.app}`, formats: [format] })),
];

for (const { office, formats } of officeRuns) {
  test(
    office + ' edits each managed Office file directly and the edits survive restart',
    async ({ page }) => {
      const isLibreOffice = office === 'LibreOffice';
      test.skip(
        process.platform !== 'win32' ||
          (isLibreOffice
            ? process.env.ATLASDESK_LIBREOFFICE_E2E
            : process.env.ATLASDESK_OFFICE_E2E) !== '1',
        'Requires Windows Office software',
      );
      test.setTimeout(180_000);
      const workspace = await temporaryBoard(false);
      const data = join(workspace.root, '画布 验收');
      let server: Awaited<ReturnType<typeof startBoard>> | undefined;
      let libre: ReturnType<typeof libreOffice> | undefined;
      const parser = async () =>
        BoardState.parse(JSON.parse(await readFile(join(data, 'board.json'), 'utf8')));
      try {
        const fixtures = await Promise.all(
          formats.map(async ({ extension, app, program }) => ({
            extension,
            app,
            program,
            name: 'AtlasDesk 编辑验收.' + extension,
            bytes: await readFile(
              new URL('../fixtures/original-files/example.' + extension, import.meta.url),
            ),
          })),
        );
        server = await startBoard(data, { init: true, offline: true, toolsRoot: workspace.root });
        await page.goto(server.origin);
        await connect(page, server.token);
        const toolbar = page.getByRole('group', { name: '画布工具栏' });
        await toolbar.getByRole('button', { name: '导入', exact: true }).click();
        const chooser = page.waitForEvent('filechooser');
        await toolbar.getByRole('button', { name: '导入文件', exact: true }).click();
        await (
          await chooser
        ).setFiles(
          fixtures.map(({ name, bytes }) => ({
            name,
            mimeType: 'application/octet-stream',
            buffer: bytes,
          })),
        );
        for (const file of fixtures)
          await expect(page.getByRole('article', { name: file.name })).toBeVisible();
        const before = await parser();
        const saved: { path: string; bytes: Buffer }[] = [];
        for (const file of fixtures) {
          if (isLibreOffice) {
            await libre?.exercise('terminate').catch(() => undefined);
            libre = libreOffice(join(workspace.root, 'office-' + randomUUID().slice(0, 8)));
          }
          const tool = libre?.tool ?? {
            executable: await installedOffice(file.program),
            args: ['{file}'],
          };
          await writeFile(
            join(workspace.root, 'external-tools.json'),
            JSON.stringify({ [file.extension]: tool }),
          );
          const node = before.nodes.find(
            (entry) => entry.kind === 'file' && entry.name === file.name,
          )!;
          const directory = join(data, 'files', node.id);
          const path = join(directory, file.name);
          expect(await readFile(path)).toEqual(file.bytes);
          await page
            .getByRole('article', { name: file.name })
            .getByRole('button', { name: '打开', exact: true })
            .click();
          if (libre) await libre.exercise('save', path);
          else await useOpenOfficeDocument(file.app, path, 'save');
          const updated = await readFile(path);
          expect(updated).not.toEqual(file.bytes);
          expect(await readdir(directory)).toEqual([file.name]);
          saved.push({ path, bytes: updated });
        }
        await server.stop();
        server = await startBoard(data, { offline: true, toolsRoot: workspace.root });
        await page.goto(server.origin);
        await connect(page, server.token);
        for (const { path, bytes } of saved) expect(await readFile(path)).toEqual(bytes);
      } finally {
        await libre?.exercise('terminate').catch(() => undefined);
        await server?.stop();
        await disposeOfficeWorkspace(workspace);
      }
    },
  );
}
