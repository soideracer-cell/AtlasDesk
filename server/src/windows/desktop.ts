import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../../../AtlasDesk.Cli.exe', import.meta.url));
const launcher = existsSync(cli)
  ? cli
  : fileURLToPath(new URL('../../../AtlasDesk.exe', import.meta.url));
const bundled = process.platform === 'win32' && existsSync(launcher);
const windows = process.env.SystemRoot ?? 'C:\\Windows';
const powershell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const proxyScript = Buffer.from(
  '$ErrorActionPreference="Stop"; $ProgressPreference="SilentlyContinue";' +
    '$url=[uri]$env:ATLASDESK_PROXY_TARGET; $proxy=[Net.WebRequest]::GetSystemWebProxy().GetProxy($url);' +
    'if ($null -ne $proxy -and $proxy -ne $url) { [Console]::WriteLine($proxy.AbsoluteUri) }',
  'utf16le',
).toString('base64');
const openDocumentScript = Buffer.from(
  '$ErrorActionPreference="Stop"; ' +
    '$start = New-Object Diagnostics.ProcessStartInfo; ' +
    '$start.UseShellExecute = $true; $start.FileName = $env:ATLASDESK_OPEN_COPY; ' +
    '[void][Diagnostics.Process]::Start($start)',
  'utf16le',
).toString('base64');

export async function windowsProxyFor(url: URL, signal: AbortSignal) {
  if (process.platform !== 'win32') return undefined;
  const target = new URL(url);
  target.hash = '';
  const options = { windowsHide: true, signal, maxBuffer: 8 * 1024 };
  const { stdout } = bundled
    ? await run(launcher, ['--system-proxy', target.href], options)
    : await run(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', proxyScript],
        { ...options, env: { ...process.env, ATLASDESK_PROXY_TARGET: target.href } },
      );
  if (!stdout.trim()) return undefined;
  const proxy = new URL(stdout.trim());
  if (
    !['http:', 'https:'].includes(proxy.protocol) ||
    proxy.username ||
    proxy.password ||
    proxy.pathname !== '/' ||
    proxy.search ||
    proxy.hash
  )
    throw new Error('Unsupported Windows proxy');
  return proxy;
}

export async function openWindowsDocument(path: string) {
  const options = { windowsHide: true, timeout: 8000 };
  if (bundled) await run(launcher, ['--open-file', path], options);
  else
    await run(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', openDocumentScript],
      {
        ...options,
        env: { ...process.env, ATLASDESK_OPEN_COPY: path },
      },
    );
}

export async function openSystemTarget(target: string) {
  const options = { windowsHide: true, timeout: 8000 };
  if (process.platform !== 'win32') {
    await run(process.platform === 'darwin' ? 'open' : 'xdg-open', [target], options);
  } else if (/^https?:\/\//i.test(target)) {
    await run(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', openDocumentScript],
      { ...options, env: { ...process.env, ATLASDESK_OPEN_COPY: target } },
    );
  } else {
    await openWindowsDocument(target);
  }
}

export type ExplorerReveal = { action: 'file' | 'folder'; foreground: boolean };

export async function revealWindowsFile(path: string): Promise<ExplorerReveal> {
  if (process.platform !== 'win32') throw new Error('File Explorer is unavailable');
  const options = { windowsHide: true, timeout: 5500 };
  // The bundled .NET launcher cannot normalize a full path at MAX_PATH or above.
  const action = path.length >= 260 ? 'folder' : 'file';
  const target = action === 'folder' ? dirname(path) : path;
  if (bundled) {
    const { stdout } = await run(
      launcher,
      [action === 'folder' ? '--reveal-directory' : '--reveal-file', target],
      options,
    );
    return { action, foreground: stdout.trim() === 'foreground' };
  }
  // Explorer may return 1 after handing this selection to a running shell.
  const arg = action === 'folder' ? target : '/select,' + target;
  await run(join(windows, 'explorer.exe'), [arg], options).catch((error: unknown) => {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 1)) throw error;
  });
  return { action, foreground: false };
}
