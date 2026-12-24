# Dot-sourced by package.ps1, test.ps1 and site.ps1: finds MSBuild, vstest and the web project.
$ErrorActionPreference = 'Stop'

function Find-VsTool([string]$Pattern) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (-not (Test-Path $vswhere)) { throw "vswhere.exe not found at $vswhere. Install Visual Studio or the Visual Studio Build Tools." }
    $found = & $vswhere -latest -products * -requires Microsoft.Component.MSBuild -find $Pattern | Select-Object -First 1
    if (-not $found) { throw "vswhere found no $Pattern. Install the matching Visual Studio component." }
    return $found
}

function Find-MSBuild { return Find-VsTool 'MSBuild\**\Bin\MSBuild.exe' }

function Find-VsTest { return Find-VsTool 'Common7\IDE\Extensions\TestPlatform\vstest.console.exe' }

# The one .csproj or .vbproj that has a Web.config beside it, outside bin, obj and packages folders.
function Find-WebProject([string]$Project) {
    if ($Project) {
        if (-not (Test-Path $Project)) { throw "Project not found: $Project" }
        return (Resolve-Path $Project).Path
    }
    $candidates = @(Get-ChildItem -Recurse -File -Include *.csproj, *.vbproj |
        Where-Object { $_.FullName -notmatch '\\(bin|obj|packages|node_modules)\\' } |
        Where-Object { Test-Path (Join-Path $_.DirectoryName 'Web.config') })
    if ($candidates.Count -ne 1) { throw "Found $($candidates.Count) web projects (a .csproj or .vbproj next to a Web.config). Pass -Project <path>." }
    return $candidates[0].FullName
}

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($Exe)) exited $LASTEXITCODE" }
}
