param(
    [string]$OutputDirectory,
    [switch]$Portable,
    [string]$WebViewSdkPackage,
    [switch]$OfflineDependencies
)

$ErrorActionPreference = 'Stop'
$project = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (!$OutputDirectory) { $OutputDirectory = Join-Path $project 'releases' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
$node = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
$nodeSignature = Get-AuthenticodeSignature -LiteralPath $node
if ($nodeSignature.Status -ne 'Valid' -or $nodeSignature.SignerCertificate.Subject -notmatch '\bOpenJS Foundation\b') {
    throw 'Packaging requires a valid OpenJS Foundation signature on Node.js.'
}
$nodeHash = (Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash
$nodeVersion = & $node --version
$nodePlatform = & $node -p "process.platform + '-' + process.arch"
if ($nodePlatform -ne 'win32-x64' -or $nodeVersion -notmatch '^v24\.\d+\.\d+$') {
    throw 'Packaging requires Windows x64 Node.js 24.'
}
$version = (Get-Content -LiteralPath (Join-Path $project 'package.json') -Raw | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$') { throw 'Invalid package version.' }
foreach ($component in @('server','shared','frontend')) {
    $componentVersion = (Get-Content -LiteralPath (Join-Path $project "$component/package.json") -Raw | ConvertFrom-Json).version
    if ($componentVersion -cne $version) { throw "Package version mismatch: $component" }
}
$commit = git -C $project rev-parse --verify HEAD
if ($LASTEXITCODE -ne 0 -or $commit -notmatch '^[0-9a-f]{40}$') { throw 'Cannot record a source commit.' }
git -C $project diff --quiet HEAD --
if ($LASTEXITCODE -ne 0) { throw 'Commit tracked changes before building a candidate.' }
$name = "AtlasDesk-$version-windows-x64"
if ($Portable) { $name += '-portable' }
$zip = Join-Path $output "$name.zip"
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath "$zip.sha256")) {
    throw "Archive or checksum already exists: $zip"
}

$stage = Join-Path ([IO.Path]::GetTempPath()) ("atlasdesk-package-" + [Guid]::NewGuid())
$source = Join-Path $stage 'source'
$work = Join-Path $stage 'workspace'
$app = Join-Path $stage $name
New-Item -ItemType Directory -Path $work,$app,$output -Force | Out-Null
try {
    # Only tracked inputs from the recorded commit feed tsc, Vite and the launcher.
    $trackedSource = Join-Path $stage 'tracked-source.zip'
    git -C $project archive --format=zip "--output=$trackedSource" $commit
    if ($LASTEXITCODE -ne 0) { throw 'Cannot isolate tracked source for the build.' }
    [IO.Compression.ZipFile]::ExtractToDirectory($trackedSource, $source)
    $buildInstall = @('--config.package-import-method=copy','install','--frozen-lockfile')
    if ($OfflineDependencies) { $buildInstall += '--offline' }
    pnpm --dir $source @buildInstall
    if ($LASTEXITCODE -ne 0) { throw 'Isolated build dependency install failed.' }
    pnpm --dir $source build
    if ($LASTEXITCODE -ne 0) { throw 'AtlasDesk build failed.' }

    foreach ($nameInRoot in @('package.json','pnpm-lock.yaml','pnpm-workspace.yaml')) {
        Copy-Item -LiteralPath (Join-Path $source $nameInRoot) -Destination $work
    }
    foreach ($component in @('server','shared','frontend')) {
        $installComponent = Join-Path $work $component
        New-Item -ItemType Directory -Path $installComponent | Out-Null
        Copy-Item -LiteralPath (Join-Path $source "$component/package.json") -Destination $installComponent
    }
    $install = @('install','--prod','--frozen-lockfile')
    if ($OfflineDependencies) { $install += '--offline' }
    pnpm --dir $work --config.node-linker=hoisted --config.package-import-method=copy --filter '@atlasdesk/server...' @install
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
    $packagedModules = Join-Path $app 'node_modules'
    & $node (Join-Path $source 'scripts/windows/stage-runtime-dependencies.mjs') $work $packagedModules
    if ($LASTEXITCODE -ne 0) { throw 'Cannot stage the production dependency closure.' }
    # Hoisted pnpm installs generate launch shims and metadata for the build
    # workspace. The packaged launchers resolve modules directly with Node.
    $stagedRoot = (Resolve-Path -LiteralPath $packagedModules).Path
    $installArtifacts = Get-ChildItem -LiteralPath $stagedRoot -Recurse -Force | Where-Object {
        ((Split-Path -Leaf (Split-Path -Parent $_.FullName)) -eq 'node_modules') -and
        (($_.PSIsContainer -and $_.Name -eq '.bin') -or
         (!$_.PSIsContainer -and ($_.Name -eq '.modules.yaml' -or $_.Name -match '^\.pnpm-workspace-state-v\d+\.json$')))
    }
    foreach ($entry in $installArtifacts) {
        $resolved = (Resolve-Path -LiteralPath $entry.FullName).Path
        if (!$resolved.StartsWith("$stagedRoot\", [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Refusing to clean outside packaged dependencies.'
        }
        Remove-Item -LiteralPath $resolved -Recurse:$entry.PSIsContainer -Force
    }
    foreach ($component in @('server','shared','frontend')) {
        $destination = if ($component -eq 'shared') {
            Join-Path $app 'node_modules/@atlasdesk/shared'
        } else {
            Join-Path $app $component
        }
        New-Item -ItemType Directory -Path $destination -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $source "$component/dist") -Destination $destination -Recurse
        Copy-Item -LiteralPath (Join-Path $source "$component/package.json") -Destination $destination
    }

    $runtime = Join-Path $app 'runtime'
    New-Item -ItemType Directory -Path $runtime | Out-Null
    $bundledNode = Join-Path $runtime 'node.exe'
    Copy-Item -LiteralPath $node -Destination $bundledNode
    $bundledSignature = Get-AuthenticodeSignature -LiteralPath $bundledNode
    if ($bundledSignature.Status -ne 'Valid' -or
        $bundledSignature.SignerCertificate.Thumbprint -ne $nodeSignature.SignerCertificate.Thumbprint -or
        (Get-FileHash -LiteralPath $bundledNode -Algorithm SHA256).Hash -ne $nodeHash) {
        throw 'The packaged Node.js binary failed identity verification.'
    }
    Invoke-WebRequest -Uri "https://raw.githubusercontent.com/nodejs/node/$nodeVersion/LICENSE" `
        -OutFile (Join-Path $runtime 'LICENSE.txt') -TimeoutSec 30
    Copy-Item -LiteralPath (Join-Path $source 'LICENSE') -Destination $app
    Copy-Item -LiteralPath (Join-Path $source 'frontend/src/notes/themes/LICENSE') `
        -Destination (Join-Path $app 'MARKDOWN-THEME-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $source 'scripts/windows/README.txt') -Destination $app
    $releaseNotes = Join-Path $source "docs/RELEASE_v$version.md"
    if (!(Test-Path -LiteralPath $releaseNotes -PathType Leaf)) { throw 'Versioned package notes are missing.' }
    Copy-Item -LiteralPath $releaseNotes -Destination $app
    & (Join-Path $source 'scripts/windows/build-launcher.ps1') -AppDirectory $app -ScratchDirectory $stage -WebViewSdkPackage $WebViewSdkPackage
    if ($Portable) {
        New-Item -ItemType File -Path (Join-Path $app 'portable.flag') | Out-Null
    }

    [ordered]@{ version = $version; sourceCommit = $commit; node = $nodeVersion; portable = $Portable.IsPresent } |
        ConvertTo-Json | Set-Content -LiteralPath (Join-Path $app 'BUILD-INFO.json') -Encoding utf8
    & (Join-Path $runtime 'node.exe') (Join-Path $source 'scripts/windows/check-runtime.mjs') $app
    if ($LASTEXITCODE -ne 0) { throw 'Bundled runtime cannot resolve the packaged production dependencies.' }
    git -C $project diff --quiet HEAD --
    if ($LASTEXITCODE -ne 0 -or (git -C $project rev-parse HEAD) -ne $commit) {
        throw 'The source changed during packaging.'
    }

    $stagedZip = Join-Path $stage "$name.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($app, $stagedZip, [IO.Compression.CompressionLevel]::Optimal, $false)
    $audit = & (Join-Path $source 'scripts/windows/verify-archive.ps1') -Archive $stagedZip -StageDirectory $app -Portable:$Portable -BuildRoots @($project,$stage,$output)
    $partial = Join-Path $output (".atlasdesk-publish-" + [Guid]::NewGuid().ToString('N'))
    $published = $false
    try {
        Copy-Item -LiteralPath $stagedZip -Destination $partial
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $audit.SHA256) {
            throw 'The audited ZIP changed while copying to the output directory.'
        }
        "$($audit.SHA256)  $name.zip" | Set-Content -LiteralPath "$partial.sha256" -Encoding ascii
        [IO.File]::Move($partial, $zip)
        $published = $true
        [IO.File]::Move("$partial.sha256", "$zip.sha256")
    } catch {
        if ($published) { Remove-Item -LiteralPath $zip -Force }
        throw
    } finally {
        foreach ($file in @($partial, "$partial.sha256")) {
            if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
        }
    }
    Write-Host "Audited $($audit.Files) ZIP files; SHA-256 $($audit.SHA256)."
    Write-Output $zip
}
finally {
    try {
        $resolvedStage = (Resolve-Path -LiteralPath $stage).Path
        if ($resolvedStage -eq $stage -and (Split-Path -Leaf $stage) -match '^atlasdesk-package-[a-f0-9-]+$') {
            Remove-Item -LiteralPath $resolvedStage -Recurse -Force
        }
    } catch {
        Write-Warning "Could not completely remove the isolated package scratch directory: $stage"
    }
}
