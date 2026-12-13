$ErrorActionPreference = 'Stop'
$verify = Join-Path $PSScriptRoot 'verify-archive.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ("atlasdesk-zip-test-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$required = @(
    'AtlasDesk.exe','AtlasDesk.Cli.exe','AtlasDesk.exe.config','Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll','WebView2Loader.dll','WEBVIEW2-SDK-LICENSE.txt',
    'WEBVIEW2-SDK-NOTICE.txt','runtime/node.exe','runtime/LICENSE.txt','LICENSE','MARKDOWN-THEME-LICENSE.txt',
    'README.txt','BUILD-INFO.json','RELEASE_v1.0.0-rc.1.md','frontend/package.json','frontend/dist/index.html',
    'frontend/dist/assets/entry.js','server/package.json','server/dist/main.js','server/dist/mcp/main.js',
    'node_modules/@atlasdesk/shared/package.json','node_modules/@atlasdesk/shared/dist/index.js',
    'node_modules/positive-example/NOTICE','portable.flag'
)
function New-TestArchive([hashtable]$Extra, [string]$Omit) {
    $path = Join-Path $root ([Guid]::NewGuid().ToString('N') + '.zip')
    $zip = [IO.Compression.ZipFile]::Open($path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $required) {
            if ($name -eq $Omit) { continue }
            $stream = $zip.CreateEntry($name).Open()
            try { if ($name -ne 'portable.flag') { $stream.WriteByte([byte]65) } }
            finally { $stream.Dispose() }
        }
        foreach ($name in $Extra.Keys) {
            $stream = $zip.CreateEntry($name).Open()
            try { $stream.Write([byte[]]$Extra[$name]) }
            finally { $stream.Dispose() }
        }
    } finally { $zip.Dispose() }
    $path
}
function Reject([hashtable]$Extras, [string]$Omit, [string]$Message) {
    $path = New-TestArchive $Extras $Omit
    $failure = $null
    try { & $verify -Archive $path -Portable -BuildRoots @('Q:\fictional-build') | Out-Null }
    catch { $failure = $_.Exception.Message }
    if (!$failure -or $failure -notlike "*$Message*") {
        throw "Expected rejection containing '$Message', got '$failure'."
    }
}
try {
    $ok = & $verify -Archive (New-TestArchive @{} '') -Portable
    if ($ok.Files -ne $required.Count) { throw 'Clean archive enumeration failed.' }
    Reject @{'node_modules/.modules.yaml' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'node_modules/example/node_modules/.bin/katex' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'node_modules/example/no-extension' = [Text.Encoding]::UTF8.GetBytes('load Q:/fictional-build/store/index')} '' 'Possible private content'
    Reject @{'node_modules/example/binary.dat' = [Text.Encoding]::Unicode.GetBytes('Z:\Users\fictional person\work')} '' 'Possible private content'
    Reject @{'node_modules/example/opaque' = [Text.Encoding]::UTF8.GetBytes("Z:\\Users\\fictional-person\\work")} '' 'Possible private content'
    Reject @{'server/dist/AtlasDesk-Data/Board/board.json' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'server/dist/agent-attachments/copy.csv' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'server/dist/credentials.pfx' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'server/dist/production.log' = [byte[]]@(5)} '' 'Disallowed ZIP member'
    Reject @{'server/dist/../outside' = [byte[]]@(5)} '' 'Unsafe or duplicate ZIP member'
    Reject @{'atlasdesk.exe' = [byte[]]@(5)} '' 'Unsafe or duplicate ZIP member'
    Reject @{} 'AtlasDesk.exe.config' 'Missing ZIP member'
    Reject @{'node_modules/@napi-rs/canvas-win32-x64-msvc/skia.win32-x64-msvc.node' = [Text.Encoding]::UTF8.GetBytes('Z:\Users\fictional person\work')} '' 'non-matching vendor binary'
    Reject @{} 'portable.flag' 'Missing portable flag'
    Reject @{} 'RELEASE_v1.0.0-rc.1.md' 'Missing versioned package notes'
    $damaged = New-TestArchive @{} ''
    $contents = [IO.File]::ReadAllBytes($damaged)
    for ($i = 0; $i -lt $contents.Length - 46; $i++) {
        if ($contents[$i] -eq 0x50 -and $contents[$i + 1] -eq 0x4B -and
            $contents[$i + 2] -eq 1 -and $contents[$i + 3] -eq 2) {
            $contents[$i + 16] = $contents[$i + 16] -bxor 0x01
            break
        }
    }
    [IO.File]::WriteAllBytes($damaged, $contents)
    $failure = $null
    try { & $verify -Archive $damaged -Portable | Out-Null }
    catch { $failure = $_.Exception.Message }
    if ($failure -notlike '*CRC*') { throw "Expected CRC rejection, got '$failure'." }
    Write-Output 'ZIP guard: 17 focused tests passed.'
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved -eq $root -and (Split-Path -Leaf $root) -match '^atlasdesk-zip-test-[a-f0-9]+$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
