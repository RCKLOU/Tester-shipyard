# Publishes the web project, checks the page markup with aspnet_compiler, and copies the site to -Out
# without Web.config and *.pdb. Any failure exits non-zero, so Shipyard's package step fails.
param(
    [Parameter(Mandatory = $true)][string]$Out,
    [string]$Project,
    [string]$Configuration = 'Release',
    # Site-relative paths of pages that are known not to compile (for example 'Old/Report.aspx').
    [string[]]$SkipPages = @()
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'msbuild.ps1')

$proj = Find-WebProject $Project
$msbuild = Find-MSBuild
$work = Join-Path ([IO.Path]::GetTempPath()) ('shipyard-publish-' + [Guid]::NewGuid().ToString('N'))
$publish = Join-Path $work 'site'
$compiled = Join-Path $work 'compiled'
$aside = Join-Path $work 'skipped'
try {
    Invoke-Native $msbuild @($proj, '/restore', '/p:RestorePackagesConfig=true', "/p:Configuration=$Configuration",
        '/p:DeployOnBuild=true', '/p:DeployDefaultTarget=WebPublish', '/p:WebPublishMethod=FileSystem',
        "/p:publishUrl=$publish", '/v:minimal', '/nologo')
    # Without DeployDefaultTarget=WebPublish MSBuild makes a Web Deploy package and still exits 0, so check the folder.
    if (-not (Test-Path (Join-Path $publish 'bin'))) { throw "MSBuild published nothing to $publish" }

    # MSBuild does not compile page markup; aspnet_compiler does. Skipped pages are moved aside, then put back.
    foreach ($page in $SkipPages) {
        $from = Join-Path $publish $page
        if (Test-Path $from) {
            $to = Join-Path $aside $page
            New-Item -ItemType Directory -Force (Split-Path $to) | Out-Null
            Move-Item $from $to
        }
    }
    $compiler = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319\aspnet_compiler.exe'
    if (-not (Test-Path $compiler)) { throw "aspnet_compiler.exe not found at $compiler (.NET Framework 4.x)" }
    Invoke-Native $compiler @('-nologo', '-v', '/', '-p', $publish, $compiled)
    foreach ($page in $SkipPages) {
        $from = Join-Path $aside $page
        if (Test-Path $from) { Move-Item $from (Join-Path $publish $page) }
    }

    New-Item -ItemType Directory -Force $Out | Out-Null
    Copy-Item -Path (Join-Path $publish '*') -Destination $Out -Recurse -Force
    Get-ChildItem $Out -Recurse -File | Where-Object { $_.Name -eq 'Web.config' -and $_.DirectoryName -eq (Resolve-Path $Out).Path } | Remove-Item -Force
    Get-ChildItem $Out -Recurse -File -Filter *.pdb | Remove-Item -Force
}
finally {
    if (Test-Path $work) { Remove-Item -Recurse -Force $work }
}
