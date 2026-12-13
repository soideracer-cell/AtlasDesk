[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Archive,
    [switch]$Portable,
    [string]$StageDirectory,
    [string[]]$BuildRoots = @()
)

$ErrorActionPreference = 'Stop'
if (!('AtlasDeskArchiveCheck' -as [type])) {
    Add-Type -Path (Join-Path $PSScriptRoot 'ArchiveCheck.cs')
}
$archivePath = (Resolve-Path -LiteralPath $Archive).Path
$stage = if ($StageDirectory) { (Resolve-Path -LiteralPath $StageDirectory).Path } else { $null }
$roots = @($BuildRoots) + @($env:USERPROFILE, $env:TEMP, $env:HOME)
$guard = [IO.File]::Open($archivePath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    $count = [AtlasDeskArchiveCheck]::Check($archivePath, $Portable.IsPresent, $stage, $roots)
    [pscustomobject]@{ Files = $count; SHA256 = (Get-FileHash -InputStream $guard -Algorithm SHA256).Hash.ToLowerInvariant() }
} finally { $guard.Dispose() }
