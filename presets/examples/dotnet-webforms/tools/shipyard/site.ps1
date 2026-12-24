# Builds the web project and runs it in IIS Express on the port Shipyard passes in PORT.
param(
    [string]$Project,
    [string]$Configuration = 'Debug'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'msbuild.ps1')

if (-not $env:PORT) { throw 'PORT is not set; Shipyard sets it when it starts the site.' }
$proj = Find-WebProject $Project
Invoke-Native (Find-MSBuild) @($proj, '/restore', '/p:RestorePackagesConfig=true', "/p:Configuration=$Configuration", '/v:minimal', '/nologo')

$iis = Join-Path $env:ProgramFiles 'IIS Express\iisexpress.exe'
if (-not (Test-Path $iis)) { throw "IIS Express not found at $iis" }
& $iis "/path:$(Split-Path $proj)" "/port:$env:PORT"
exit $LASTEXITCODE
