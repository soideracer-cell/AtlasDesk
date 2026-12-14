[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$AppDirectory,
    [Parameter(Mandatory)][string]$ScratchDirectory,
    [string]$WebViewSdkPackage,
    [string]$Version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../../package.json') -Raw | ConvertFrom-Json).version
)

$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path -LiteralPath $compiler)) { throw 'The Windows C# compiler was not found.' }

# Pin the official NuGet archive; a build can provide the same package offline.
$sdkVersion = '1.0.3537.50'
$sdkHash = '5EA526BBD728ADDA0DA4D31219267E96460494A427E4894C4E09D9F320F4B9AA'
if (!$WebViewSdkPackage) {
    $WebViewSdkPackage = Join-Path $ScratchDirectory "Microsoft.Web.WebView2.$sdkVersion.nupkg"
    $name = "microsoft.web.webview2.$sdkVersion.nupkg"
    Invoke-WebRequest -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/$name" -OutFile $WebViewSdkPackage -TimeoutSec 60
}
if ((Get-FileHash -LiteralPath $WebViewSdkPackage -Algorithm SHA256).Hash -ne $sdkHash) {
    throw 'The Microsoft WebView2 SDK archive failed its pinned SHA-256 check.'
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$webView = Join-Path $ScratchDirectory 'webview-sdk'
[IO.Compression.ZipFile]::ExtractToDirectory($WebViewSdkPackage, $webView)
$net = Join-Path $webView 'lib\net462'
$core = Join-Path $net 'Microsoft.Web.WebView2.Core.dll'
$forms = Join-Path $net 'Microsoft.Web.WebView2.WinForms.dll'
$loader = Join-Path $webView 'runtimes\win-x64\native\WebView2Loader.dll'
$launcher = Join-Path $PSScriptRoot 'Launcher.cs'
$icon = Join-Path $PSScriptRoot 'AtlasDesk.ico'
$desktop = Join-Path $AppDirectory 'AtlasDesk.exe'
$versionMatch = [regex]::Match($Version, '^(\d+\.\d+\.\d+)(?:-[0-9a-z.-]+)?$')
if (!$versionMatch.Success) { throw 'Invalid launcher version.' }
$numeric = $versionMatch.Groups[1].Value + '.0'
$assemblyInfo = Join-Path $ScratchDirectory 'AtlasDeskVersion.cs'
@"
using System.Reflection;
[assembly: AssemblyProduct("AtlasDesk")]
[assembly: AssemblyVersion("$numeric")]
[assembly: AssemblyFileVersion("$numeric")]
[assembly: AssemblyInformationalVersion("$Version")]
"@ | Set-Content -LiteralPath $assemblyInfo -Encoding utf8
$manifest = Join-Path $ScratchDirectory 'AtlasDesk.manifest'
[xml]$desktopManifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'DesktopEntry.manifest') -Raw
$desktopManifest.assembly.assemblyIdentity.version = $numeric
$desktopManifest.Save($manifest)
$cli = Join-Path $AppDirectory 'AtlasDesk.Cli.exe'

& $compiler /nologo /target:exe /platform:x64 /main:Launcher /r:Microsoft.CSharp.dll "/out:$cli" "/win32icon:$icon" $launcher $assemblyInfo
if ($LASTEXITCODE -ne 0) { throw 'Windows command-line launcher compilation failed.' }
$desktopArgs = @('/nologo', '/target:winexe', '/platform:x64', '/main:DesktopEntry', "/out:$desktop", "/win32icon:$icon", "/win32manifest:$manifest",
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:Microsoft.CSharp.dll', "/r:$core", "/r:$forms",
    $launcher, $assemblyInfo, (Join-Path $PSScriptRoot 'DesktopEntry.cs'), (Join-Path $PSScriptRoot 'DesktopWindow.cs'))
& $compiler @desktopArgs
if ($LASTEXITCODE -ne 0) { throw 'Windows desktop launcher compilation failed.' }
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'DesktopEntry.config') -Destination ($desktop + '.config')

# Only the small SDK assemblies, loader and required notices ship, not Chromium.
Copy-Item -LiteralPath @($core, $forms, $loader) -Destination $AppDirectory
Copy-Item -LiteralPath (Join-Path $webView 'LICENSE.txt') -Destination (Join-Path $AppDirectory 'WEBVIEW2-SDK-LICENSE.txt')
Copy-Item -LiteralPath (Join-Path $webView 'NOTICE.txt') -Destination (Join-Path $AppDirectory 'WEBVIEW2-SDK-NOTICE.txt')
