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
$roots = @($BuildRoots) + @($env:USERPROFILE, $env:TEMP)
$count = [AtlasDeskArchiveCheck]::Check($archivePath, $Portable.IsPresent, $stage, $roots)
[pscustomobject]@{ Files = $count; SHA256 = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant() }
