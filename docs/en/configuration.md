# Configuration

A project has two settings files. The project profile lives in `~/.shipyard/projects/<id>/` and says where the code is and where it is tested. `shipyard.config.json` lives in your repository and says how to build, test and package it.

## Project profile

`discover` writes a draft; you edit it and approve it with `request approve-profile` and `approve <code>`. Any change to an approved profile needs a new approval.

| Field | Meaning |
|---|---|
| `platform.kind` | `github`, `gitlab` or `azure-devops`. `discover` sets it from the repository address. |
| `platform.repo_url`, `platform.branch` | The repository and the branch PRs merge into. |
| `platform.merge_patterns` | Optional. Your own merge message patterns; see [Platforms](platforms.md). |
| `environments[]` | Test environments: `name`, `base_url`, `production` (always `false`), `data_class` (`synthetic`, `deidentified` or `production-copy`). |
| `testing.environment_name` | Which environment the tests use. |
| `testing.require_browser_smoke` | Default `true`. A gate needs a visible browser smoke test. |
| `targets[]` | Only for delivery: `target_id`, `os` (`windows`, `linux`, `macos`), optional `label`. |

## shipyard.config.json

The file is read as committed at the tested commit, so an uncommitted edit has no effect. A value here overrides the preset; a list here replaces the preset's list.

```json
{
  "preset": "node",
  "commands": {
    "build": null,
    "start_site": "node serve.js",
    "stage_start": "node serve.js"
  }
}
```

| Key | Meaning |
|---|---|
| `commands.install`, `build`, `test` | Commands run in the clone. `test` is required (directly or from the preset). |
| `commands.test_report` | JUnit XML file the test command writes, for example `reports/junit.xml`. |
| `commands.package`, `package_output` | Builds the package. `{{out}}` is replaced by the output folder. |
| `commands.start_site`, `stage_start` | Start the test site from the source and from the package copy. The port comes in `PORT`. |
| `commands.health_url` | Optional local address checked before the site counts as started. |
| `change_kinds[]` | `{ kind, regex }` rules that sort changed files into `migration`, `config`, `dependency`, `test` and so on. |
| `config_read_patterns[]` | Regular expressions that find config keys the code reads, for example `process\.env\.([A-Z0-9_]+)`. |
| `migrations.schedule_dirs` | Folders whose SQL is deployed with a scheduler and never run. |
| `migrations.rule_packs` | `["sqlserver-2014"]` warns about SQL that SQL Server 2014 cannot run. |
| `package.required`, `forbidden_paths` | Files that must be, or must never be, in the package. |
| `knowledge.exclude_regex` | Paths that do not count as build knowledge, for example a per-PR deploy note. |
| `smoke.login_url_regex`, `allow_origins` | How the browser recognises a login page, and other origins it may open. |

## Presets

`discover` picks a preset from the files in the repository.

| Preset | Picked when | Notes |
|---|---|---|
| `node` | `package.json` at the root | `npm ci`, `npm test`, `npm pack`. |
| `python` | `pyproject.toml`, `requirements.txt` or `setup.py` at the root | `pytest --junitxml`; the package is the source distribution. |
| `dotnet` | a `.sln`, `.csproj`, `.vbproj` or `.fsproj` | The test project needs the `JunitXml.TestLogger` package. |
| `dotnet-webforms` | a `.csproj` or `.vbproj` plus `.aspx` pages | Windows only. Copy the scripts from `presets/examples/dotnet-webforms/` into `tools/shipyard/`. |

## Secrets

Never write a password or token in any of these files. Commands that need one read it from an environment variable or the credential store. The secret scan blocks some forms, such as `password=...`, and misses others, so do not rely on it.
