# Builds the solution and runs every *Tests.dll with vstest, writing TestResults\junit.xml.
# The JUnit logger comes from the JunitXml.TestLogger NuGet package in the test projects.
param(
    [string]$Solution,
    [string]$Configuration = 'Release'
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'msbuild.ps1')

if (-not $Solution) {
    $slns = @(Get-ChildItem -File -Filter *.sln)
    if ($slns.Count -ne 1) { throw "Found $($slns.Count) .sln files in the repository root. Pass -Solution <path>." }
    $Solution = $slns[0].FullName
}
Invoke-Native (Find-MSBuild) @($Solution, '/restore', '/p:RestorePackagesConfig=true', "/p:Configuration=$Configuration", '/v:minimal', '/nologo')

$dlls = @(Get-ChildItem -Recurse -File -Filter *Tests.dll |
    Where-Object { $_.FullName -match "\\bin\\$Configuration\\" -and $_.FullName -notmatch '\\obj\\' } |
    ForEach-Object { $_.FullName })
if ($dlls.Count -eq 0) { throw "No *Tests.dll under bin\$Configuration. Build a test project, or set commands.test in shipyard.config.json." }

$report = Join-Path (Get-Location) 'TestResults\junit.xml'
Invoke-Native (Find-VsTest) ($dlls + @("/Logger:junit;LogFilePath=$report"))
