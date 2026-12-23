# dotnet-webforms example scripts

The `dotnet-webforms` preset runs three PowerShell scripts from your repository. Shipyard does not ship them into your repository for you: copy them, read them, and commit them.

**Windows only.** The scripts need Visual Studio or the Visual Studio Build Tools (MSBuild, vstest), .NET Framework 4.x (`aspnet_compiler`) and IIS Express.

## Set up

1. Copy `tools/shipyard/` from this folder into your repository as `tools/shipyard/`.
2. Read the four scripts. The preset runs them with `powershell -ExecutionPolicy Bypass`, so they run even where scripts are blocked by policy. That is why you must review them.
3. Set `prod_verify.web_root` in `shipyard.config.json` to the web project folder, for example `"Web"`.
4. Commit. `shipyard-oss readiness` warns `PRESET_SCRIPTS_MISSING` until the scripts are in the repository.

## What each script does

| Script | Preset command | What it does |
|---|---|---|
| `package.ps1 -Out <dir>` | `commands.package` | MSBuild publish (`DeployDefaultTarget=WebPublish`), then `aspnet_compiler` on the published site, then copies the site to `<dir>` without `Web.config` and `*.pdb`. |
| `test.ps1` | `commands.test` | Builds the solution, runs every `*Tests.dll` under `bin\Release` with vstest, writes `TestResults\junit.xml`. |
| `site.ps1` | `commands.start_site` | Builds the web project, runs it in IIS Express on `$env:PORT`. |
| `msbuild.ps1` | (dot-sourced) | Finds MSBuild and vstest with `vswhere`, and the web project (the one `.csproj`/`.vbproj` next to a `Web.config`). |

## Options

- More than one web project, or none found: pass `-Project <path>`. Change the command in `shipyard.config.json`, for example `"package": "powershell -NoProfile -ExecutionPolicy Bypass -File tools/shipyard/package.ps1 -Out {{out}} -Project Web/Web.csproj"`.
- Old pages that never compiled: list them with `-SkipPages 'Old/Report.aspx','Old/List.aspx'`. They are still in the package, but `aspnet_compiler` does not check them. Remove a page from the list once it is fixed.
- More than one `.sln` in the root: pass `-Solution <path>` to `test.ps1`.

## Test results

`test.ps1` needs the `JunitXml.TestLogger` NuGet package in each test project, so that vstest can write JUnit XML. Without a JUnit report, Shipyard's test gate is BLOCKED.

`test.ps1` does not pass `/TestAdapterPath` to vstest, so vstest looks for the logger next to the test DLLs. A test project with `PackageReference` copies it there. A test project with `packages.config` has not been checked. If vstest reports that it cannot find the `junit` logger, add `/TestAdapterPath:<folder>` to the vstest call in your copy of `test.ps1`, where `<folder>` is the folder under `packages\JunitXml.TestLogger.<version>\` that holds `JunitXml.TestLogger.dll`.

## Database scripts

See `runbook.example.json` in this folder: one `sqlcmd` call per migration file, reading UTF-8 (`-f 65001`). A script saved in Big5 needs `-f 950` instead.

If production runs SQL Server 2014, add `"rule_packs": ["sqlserver-2014"]` under `migrations` in `shipyard.config.json`. `analyze` then warns about SQL that SQL Server 2014 cannot run.

## Not verified by Shipyard

Shipyard's own tests only check that these scripts parse and hold no secret. They have not been run against a real WebForms project. Run `package.ps1` once by hand before your first Shipyard run.
