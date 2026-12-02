import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { expect } from '@playwright/test';
import { fixturePng } from '../fixtures/raster-fixture.js';
import { connect, test } from './board-fixture.js';

test.use({ headless: false });
test.skip(
  process.platform !== 'win32' || process.env.ATLASDESK_SYSTEM_CLIPBOARD !== '1',
  'requires an interactive Windows clipboard',
);

test('pastes a real Windows clipboard bitmap using Ctrl+V', async ({ page, fixtureBoard }) => {
  const { app } = fixtureBoard;
  await page.goto(app.origin);
  await connect(page, app.token);
  const canvas = page.getByRole('region', { name: '画布' });
  await page.bringToFront();
  await canvas.focus();

  const clipboard = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-STA',
      '-NonInteractive',
      '-Command',
      `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $original = [Windows.Forms.Clipboard]::GetDataObject()
    $stream = [IO.MemoryStream]::new([Convert]::FromBase64String($env:ATLASDESK_CLIPBOARD_FIXTURE))
    $bitmap = [Drawing.Bitmap]::new($stream)
    try {
      [Windows.Forms.Clipboard]::SetImage($bitmap)
      $actual = [Windows.Forms.Clipboard]::GetImage()
      try { if ($actual.Width -ne 16 -or $actual.Height -ne 12) { throw 'Unexpected clipboard bitmap' } }
      finally { if ($actual) { $actual.Dispose() } }
      [Console]::WriteLine('ready')
      [void][Console]::ReadLine()
    } finally {
      if ($original) { [Windows.Forms.Clipboard]::SetDataObject($original, $true, 5, 50) }
      else { [Windows.Forms.Clipboard]::Clear() }
      $bitmap.Dispose()
      $stream.Dispose()
    }
  `,
    ],
    {
      windowsHide: true,
      env: { ...process.env, ATLASDESK_CLIPBOARD_FIXTURE: fixturePng.toString('base64') },
    },
  );
  const finished = once(clipboard, 'close');
  let errors = '';
  clipboard.stderr.on('data', (chunk) => {
    errors += String(chunk);
  });
  const output = createInterface({ input: clipboard.stdout });
  try {
    const ready = await Promise.race([once(output, 'line'), finished.then(() => [])]);
    expect(ready, errors).toEqual(['ready']);
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && response.url().endsWith('/nodes/image'),
    );
    await page.keyboard.press('Control+V');
    expect((await saved).status()).toBe(201);
    const image = page.getByRole('img', { name: '画布图片' });
    await expect
      .poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth))
      .toBe(16);
    await expect(image).toHaveAttribute('src', /^blob:/);
  } finally {
    clipboard.stdin.end();
    const [code] = await finished;
    output.close();
    expect(code, errors).toBe(0);
  }
});
