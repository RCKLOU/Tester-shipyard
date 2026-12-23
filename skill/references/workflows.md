# Workflows

Every command prints one JSON object with `command` and `status`. Read `status`, `reasons` and `needs` before you decide what to do next.

## Exit codes

| Exit | Status | What you do |
|---|---|---|
| 0 | PASS, OK, DONE | Go to the next phase. |
| 2 | NEED_USER | Read `needs`. Ask the person. Hand back with the handback block. |
| 3 | BLOCKED, FAIL | Read `reasons`. Fix what you may fix. Otherwise hand back. |
| 1 | ERROR | Read `code` and `error`. Report them. Do not retry blindly. |

## Start

1. `shipyard-oss doctor` checks node, git, `git-merge-tree` (needed for GitLab), the runtime folder and the Claude Code setup, plus the Codex items when Codex is detected. WARN lines are advice. FAIL blocks.
2. `shipyard-oss discover --project-id <id>` explores a new project. Then `init`. Then `readiness`.
   - `discover` also writes `knowledge.json`: the build, CI, deploy-doc, config and migration files it found. Show the list to the person. After they agree: `knowledge-confirm --project-id <id> --approved-by <name>`.
   - Without a confirmed knowledge file, `readiness` warns `KNOWLEDGE_MISSING` or `KNOWLEDGE_NOT_CONFIRMED`, and `package` does not check build files.
3. `shipyard-oss new --project-id <id> --mode <mode> --goal <state>` creates a run and prints a one-line `summary`.

## Prepare

1. `preflight --run-id <id>`
2. `acquire --run-id <id>` with a scope option. It prints `pr_list`. Show it unchanged.
3. After the person confirms: `confirm-scope --run-id <id>`.
4. `fetch-pr-details --run-id <id>`. If the platform CLI is missing or not logged in, ask the person to paste the PR JSON and run `import-pr-details`.
5. `analyze --run-id <id>`. Show `01_change-summary.md` to the person. After they confirm: `confirm-analysis`.

## Test

1. Write the smoke cases as JSON. Run `smoke-plan --run-id <id> --path <cases.json>`. It writes `02_smoke-steps.md`.
2. The person reads the steps. After they confirm: `confirm-test-plan`.
3. `prepare-env --run-id <id>`. If the test site needs an update first, `env-update-check` tells you.
4. Run only the confirmed cases: `run-tests`, then `browser` for the visible browser smoke test. The person logs in by hand.
5. `import-evidence` adds test evidence from outside tools. `gate --run-id <id> --gate G3` decides.

## Package

1. `package --run-id <id>`, then `verify-package`.
   - `package` stops with NEED_USER `KNOWLEDGE_DRIFT` when build files changed since the confirmed knowledge. `acquire` already warned about it.
   - Show the person the `changes` in `<run>/scope/knowledge.json`. After they agree: `knowledge-confirm --project-id <id> --run-id <id> --approved-by <name>`. Then run `package` again.
   - Changes in other categories (CI, deploy docs, config, migrations) only add a warning to `package`.
2. `stage-site`, then the browser smoke test on the package.
3. `gate --run-id <id> --gate G4` decides.
4. `stop-site` stops the test site when you are done.

## Control

- `status --run-id <id>` shows the state. `history` lists earlier runs of a project.
- `pause` and `cancel` stop a run. `resume-check --run-id <id> --apply` continues one.
- `retention` removes old working files. It never removes evidence or approvals.

## Presets

`discover` picks a preset from the repository files. A `shipyard.config.json` in the repository overrides any preset value; a list in it replaces the preset's list.

- `node`: a `package.json` at the root.
- `python`: `pyproject.toml`, `requirements.txt` or `setup.py` at the root. Tests run with `pytest --junitxml`; the package is the source distribution.
- `dotnet`: a `.sln` or a `.csproj`, `.vbproj` or `.fsproj` file. The test project needs the `JunitXml.TestLogger` package, in the project file, `Directory.Packages.props` or `Directory.Build.props`/`.targets`; without it `discover` asks and `readiness` warns `JUNIT_REPORT_NOT_CONFIGURED`. The default package command runs `dotnet publish` in the root, which on a `.sln` also publishes the test projects; to publish one project, set `commands.package`, for example `"dotnet publish src/App/App.csproj -c Release -o {{out}}"`.
- `dotnet-webforms` (Windows only): a `.csproj` or `.vbproj` file and `.aspx` pages. Shipyard does not check the operating system; on Linux or macOS the scripts fail when they look for MSBuild. It runs scripts the user copies from `presets/examples/dotnet-webforms/` into `tools/shipyard/`; until they are there `readiness` warns `PRESET_SCRIPTS_MISSING`. The same folder holds an example runbook (`sqlcmd`, UTF-8 or Big5).

A `.csproj` or `.vbproj` counts as changed knowledge only when its build settings change, not when a page is added to it.

`"migrations": { "rule_packs": ["sqlserver-2014"] }` in `shipyard.config.json` makes `analyze` look for SQL that SQL Server 2014 cannot run. It checks changed `.sql` files, migration files, and SQL strings in `.cs`, `.vb`, `.aspx`, `.ascx`, `.master`, `.asmx`, `.ashx` and `.cshtml` files. It only warns: document 01 lists each file, `human_actions` gets one `SQL_RULE_PACK` line, and `deploy-prep` adds one `sql2014-<n>` item per file to the verify checklist. It is a pattern check, not a SQL parser: SQL built from several string pieces can be missed. Files over 5 MB are listed as not scanned.

## Not in this version

The read-only production check (`prod-verify`, `confirm-prod-verify`, `prod-evidence`) is in `SKILL.md`, section 2.
