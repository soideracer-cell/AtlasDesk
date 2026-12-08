param([string]$OutputDirectory, [switch]$Portable)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (!$OutputDirectory) { $OutputDirectory = Join-Path $project 'releases' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
$node = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$nodeVersion = & $node --version
$nodePlatform = & $node -p "process.platform + '-' + process.arch"
if ($nodePlatform -ne 'win32-x64' -or $nodeVersion -notmatch '^v24\.\d+\.\d+$') {
    throw 'Packaging requires Windows x64 Node.js 24.'
}
if ((Get-AuthenticodeSignature -LiteralPath $node).Status -ne 'Valid') {
    throw 'The Node.js binary must have a valid Windows signature for redistribution.'
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'The Windows C# compiler was not found.' }
$version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
$name = "AtlasDesk-$version-windows-x64"
if ($Portable) { $name += '-portable' }
$zip = Join-Path $output "$name.zip"
if (Test-Path -LiteralPath $zip) { throw "Archive already exists: $zip" }

$stage = Join-Path ([IO.Path]::GetTempPath()) ("atlasdesk-package-" + [Guid]::NewGuid())
$work = Join-Path $stage 'workspace'
$app = Join-Path $stage $name
New-Item -ItemType Directory -Path $work,$app,$output -Force | Out-Null
try {
    pnpm --dir $project build
    if ($LASTEXITCODE -ne 0) { throw 'AtlasDesk build failed.' }

    foreach ($nameInRoot in @('package.json','pnpm-lock.yaml','pnpm-workspace.yaml')) {
        Copy-Item -LiteralPath (Join-Path $project $nameInRoot) -Destination $work
    }
    foreach ($component in @('server','shared','frontend')) {
        $installComponent = Join-Path $work $component
        New-Item -ItemType Directory -Path $installComponent | Out-Null
        Copy-Item -LiteralPath (Join-Path $project "$component/package.json") -Destination $installComponent
    }
    pnpm --dir $work --config.node-linker=hoisted --config.package-import-method=copy --filter '@atlasdesk/server...' install --prod --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw 'Production dependency install failed.' }

    $serverModules = Join-Path $work 'server/node_modules'
    if (Test-Path -LiteralPath $serverModules) {
        $nested = Get-ChildItem -LiteralPath $serverModules -Force
        if (@($nested | Where-Object Name -ne '@atlasdesk').Count -ne 0) {
            throw 'Packaging needs to include additional server-local dependencies.'
        }
    }
    $dependencies = Join-Path $work 'node_modules'
    if (Get-ChildItem -LiteralPath $dependencies -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1) {
        throw 'The portable archive requires physical production dependencies.'
    }
    Copy-Item -LiteralPath $dependencies -Destination (Join-Path $app 'node_modules') -Recurse
    foreach ($component in @('server','shared','frontend')) {
        $destination = if ($component -eq 'shared') {
            Join-Path $app 'node_modules/@atlasdesk/shared'
        } else {
            Join-Path $app $component
        }
        New-Item -ItemType Directory -Path $destination -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $project "$component/dist") -Destination $destination -Recurse
        Copy-Item -LiteralPath (Join-Path $project "$component/package.json") -Destination $destination
    }

    $runtime = Join-Path $app 'runtime'
    New-Item -ItemType Directory -Path $runtime | Out-Null
    Copy-Item -LiteralPath $node -Destination (Join-Path $runtime 'node.exe')
    Invoke-WebRequest -Uri "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" `
        -OutFile (Join-Path $runtime 'LICENSE.txt') -TimeoutSec 30
    Copy-Item -LiteralPath (Join-Path $project 'LICENSE') -Destination $app
    Copy-Item -LiteralPath (Join-Path $project 'frontend/src/notes/themes/LICENSE') `
        -Destination (Join-Path $app 'MARKDOWN-THEME-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows/README.txt') -Destination $app
    $releaseNotes = Join-Path $project "docs/RELEASE_v$version.md"
    if (Test-Path -LiteralPath $releaseNotes -PathType Leaf) {
        Copy-Item -LiteralPath $releaseNotes -Destination $app
    }
    $launcher = Join-Path $app 'AtlasDesk.exe'
    & $compiler /nologo /target:exe /platform:x64 "/out:$launcher" (Join-Path $PSScriptRoot 'windows/Launcher.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Windows launcher compilation failed.' }
    if ($Portable) {
        New-Item -ItemType File -Path (Join-Path $app 'portable.flag') | Out-Null
    }

    $stagedZip = Join-Path $stage "$name.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($app, $stagedZip, [IO.Compression.CompressionLevel]::Optimal, $false)
    Copy-Item -LiteralPath $stagedZip -Destination $zip
    (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant() + "  $name.zip" |
        Set-Content -LiteralPath "$zip.sha256" -Encoding ascii
    Write-Output $zip
}
finally {
    $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
    if ($resolvedStage -eq $stage -and (Split-Path -Leaf $stage) -match '^atlasdesk-package-[a-f0-9-]+$') {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
