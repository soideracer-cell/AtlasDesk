param([Parameter(Mandatory)][string]$AppDirectory,[Parameter(Mandatory)][string]$FixedRuntime,[ValidatePattern('^AtlasDesk(?:\.[a-z0-9-]+)?\.exe$')][string]$ExecutableName='AtlasDesk.exe')
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path -LiteralPath $AppDirectory).Path
if (!(Test-Path -LiteralPath (Join-Path $app 'portable.flag'))) { throw 'Use an isolated portable package.' }
$exe = Join-Path $app $ExecutableName
$fixed = (Resolve-Path -LiteralPath $FixedRuntime).Path
if (!(Test-Path -LiteralPath (Join-Path $fixed 'msedgewebview2.exe'))) { throw 'Fixed Runtime not found.' }

function Get-FreePort {
    $server = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
    try { $server.Start(); $server.LocalEndpoint.Port } finally { $server.Stop() }
}
function Test-Url($uri) {
    try { (Invoke-WebRequest -Uri $uri -TimeoutSec 1).StatusCode -eq 200 } catch { $false }
}
function Wait-Until([scriptblock]$Check, [string]$Failure, [int]$Seconds = 25) {
    for($i=0;$i -lt $Seconds*5;$i++) {
        if (& $Check) { return }
        Start-Sleep -Milliseconds 200
    }
    throw $Failure
}
function Q([string]$v) { '"' + $v + '"' }

$fixture = Join-Path ([IO.Path]::GetTempPath()) ("atlasdesk-desktop-check-" + [Guid]::NewGuid().ToString('N') + '-' + [char]0x4e2d + [char]0x6587 + ' path')
$evidence = Join-Path $fixture 'evidence'
New-Item -ItemType Directory -Path $evidence | Out-Null
'isolated test board' | Set-Content -LiteralPath (Join-Path $fixture 'desktop-smoke-fixture')
Write-Output "Isolated fixture: $fixture"
$env:ATLASDESK_WEBVIEW_RUNTIME = $fixed
$env:ATLASDESK_WEBVIEW_DATA_DIR = Join-Path $fixture 'profile'
$env:ATLASDESK_DATA_DIR = Join-Path $fixture 'data'
$env:ATLASDESK_IMPORT_DIR = Join-Path $fixture 'inbox'
$env:ATLASDESK_PORT = [string](Get-FreePort)
Remove-Item Env:ATLASDESK_NO_BROWSER -ErrorAction SilentlyContinue
$debugPort = Get-FreePort
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$debugPort --remote-debugging-address=127.0.0.1"
$health = "http://127.0.0.1:$env:ATLASDESK_PORT/api/v1/health"
$lock = Join-Path $env:ATLASDESK_DATA_DIR '.atlasdesk.lock'
$log = Join-Path $evidence 'smoke.log'
$errors = Join-Path $evidence 'smoke-error.log'
$started = @()
try {
    $gui = Start-Process -FilePath $exe -PassThru
    $started += $gui
    Wait-Until { Test-Url $health } 'Desktop service did not start.'
    Wait-Until { Test-Url "http://127.0.0.1:$debugPort/json/list" } 'Private WebView test endpoint did not start.'
    $dup = Start-Process -FilePath $exe -PassThru
    $started += $dup
    if (!$dup.WaitForExit(6000) -or $dup.ExitCode -ne 0 -or !(Test-Url $health)) { throw 'Duplicate startup failed.' }

    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $args = @('--import','tsx',(Q (Join-Path $PSScriptRoot 'smoke-desktop.mjs')),(Q $fixture),(Q $app),$debugPort)
    $smoke = Start-Process -FilePath $node -ArgumentList $args -WorkingDirectory (Join-Path $PSScriptRoot '..\..') -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError $errors -PassThru
    $started += $smoke
    $ready = Join-Path $evidence 'native-ready'
    Wait-Until { (Test-Path -LiteralPath $ready) -or $smoke.HasExited } 'Native smoke did not reach close.'
    if (!(Test-Path -LiteralPath $ready)) { throw 'Native smoke failed before close.' }
    $gui.Refresh()
    if ($gui.MainWindowTitle -ne 'AtlasDesk' -or $gui.MainWindowHandle -eq [IntPtr]::Zero) { throw 'AtlasDesk native HWND missing.' }

    # Capture only this newly launched HWND, not the wider desktop.
    Add-Type -AssemblyName System.Drawing.Common
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AtlasDeskEvidenceWindow {
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
}
'@
    $awareness = [AtlasDeskEvidenceWindow]::GetWindowDpiAwarenessContext($gui.MainWindowHandle)
    if (![AtlasDeskEvidenceWindow]::AreDpiAwarenessContextsEqual($awareness, [IntPtr](-4))) { throw 'AtlasDesk window is not PerMonitorV2 DPI aware.' }
    Write-Output ("Native DPI: " + [AtlasDeskEvidenceWindow]::GetDpiForWindow($gui.MainWindowHandle))
    $rect = [AtlasDeskEvidenceWindow+Rect]::new()
    if ([AtlasDeskEvidenceWindow]::GetWindowRect($gui.MainWindowHandle, [ref]$rect)) {
        $bitmap = [Drawing.Bitmap]::new($rect.Right - $rect.Left, $rect.Bottom - $rect.Top)
        try {
            $graphics = [Drawing.Graphics]::FromImage($bitmap)
            try {
                $dc = $graphics.GetHdc()
                try { $printed = [AtlasDeskEvidenceWindow]::PrintWindow($gui.MainWindowHandle, $dc, 2) }
                finally { $graphics.ReleaseHdc($dc) }
            } finally { $graphics.Dispose() }
            if ($printed) { $bitmap.Save((Join-Path $evidence 'AtlasDesk-desktop-native.png')) }
        } finally { $bitmap.Dispose() }
    }
    if (!$gui.CloseMainWindow() -or !$gui.WaitForExit(15000)) { throw 'Normal native close did not finish.' }
    Wait-Until { Test-Path -LiteralPath (Join-Path $evidence 'native-complete') } 'The native smoke did not prove post-close attachment cleanup.' 12
    Wait-Until { !(Test-Path -LiteralPath $lock) -and !(Test-Url $health) } 'Normal close left its service or lock alive.' 8

    $restarted = Start-Process -FilePath $exe -PassThru
    $started += $restarted
    Wait-Until { Test-Url $health } 'The desktop host could not reopen the saved board.'
    Wait-Until { Test-Url "http://127.0.0.1:$debugPort/json/list" } 'The reopened WebView did not start.'
    $recheck = Start-Process -FilePath $node -ArgumentList ($args + 'reopen') -WorkingDirectory (Join-Path $PSScriptRoot '..\..') -WindowStyle Hidden -RedirectStandardOutput (Join-Path $evidence 'restart.log') -RedirectStandardError (Join-Path $evidence 'restart-error.log') -PassThru
    $started += $recheck
    if (!$recheck.WaitForExit(20000) -or $recheck.ExitCode -ne 0 -or !(Test-Path -LiteralPath (Join-Path $evidence 'saved-after-restart'))) {
        throw 'The actual reopened window did not confirm the saved data.'
    }
    $restarted.Kill()
    $restarted.WaitForExit()
    Wait-Until { !(Test-Path -LiteralPath $lock) -and !(Test-Url $health) } 'The abrupt close left its service or lock alive.'
    & (Join-Path $app 'AtlasDesk.Cli.exe') --data-health | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Legacy CLI health command failed.' }
    'Native HWND, duplicate startup, normal close, restart, abrupt exit, CLI and lock cleanup verified.' |
        Set-Content -LiteralPath (Join-Path $evidence 'exit-proof.txt')
    Write-Output "Desktop test passed. Evidence: $evidence"
} finally {
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log }
    if (Test-Path -LiteralPath $errors) { Get-Content -LiteralPath $errors }
    foreach ($child in $started) {
        if (!$child.HasExited) { $child.Kill() }
    }
}
