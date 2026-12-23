# Getting started

This guide installs shipyard-oss, registers one project and runs a first check on one pull request. Allow about 20 minutes.

## Before you start

| You need | Check with |
|---|---|
| Node 20.10 or newer | `node --version` |
| git (2.38 or newer for GitLab) | `git --version` |
| The CLI of your platform, signed in: `gh`, `glab` or `az` with the azure-devops extension | `gh auth status`, `glab auth status`, `az account show` |
| A clone of the repository works with your normal git login | `git ls-remote <repo-url>` |

shipyard-oss asks for no account, password or token. It uses your existing git and platform logins.

## Install

1. Run `npm install -g @chiyuan-lo/shipyard-oss`.
2. Run `npx playwright install chromium`. The browser smoke test needs it.
3. Run `shipyard-oss doctor`. Fix every FAIL line.
4. Optional: run `shipyard-oss install --host claude` or `--host codex` so your AI assistant can drive the tool. For Codex, the command prints lines for `AGENTS.md` and `config.toml`; add them yourself.

## Register a project

1. Run `shipyard-oss discover --project-id myapp --repo-url <repo-url> --branch main`. It clones the repository, picks a preset and writes a profile draft. The output names the draft file.
2. Open the draft. Set `environments[0].base_url` to the address of your local test site, for example `http://localhost:3000/`.
3. Run `shipyard-oss init --project-id myapp --draft <draft file>`. It answers NEED_USER: the profile needs approval.
4. Run `shipyard-oss request approve-profile --project-id myapp`. It prints a code.
5. In your own terminal, run `shipyard-oss approve <code>`. Only a person at an interactive terminal can approve.
6. `discover` also listed the build, CI and config files it found. Read the list, then run `shipyard-oss knowledge-confirm --project-id myapp --approved-by <your name>`.
7. Run `shipyard-oss readiness --project-id myapp`. It lists anything still missing.

## Run the first check

1. Run `shipyard-oss new --project-id myapp --mode test`. Note the `run_id`.
2. Run `shipyard-oss preflight --run-id <run_id>`.
3. Run `shipyard-oss acquire --run-id <run_id> --pull-request <number>` to test one PR before merge.
4. Read `pr_list`, then run `shipyard-oss confirm-scope --run-id <run_id> --approved-by <your name>`.
5. Run `shipyard-oss fetch-pr-details --run-id <run_id>`, then `shipyard-oss analyze --run-id <run_id>`.
6. Read `01_change-summary.md` in the run folder. Continue with [the example walkthrough](example-walkthrough.md) from its step "Confirm the analysis".

## Where things are stored

Runtime data lives in `~/.shipyard`. Set `SHIPYARD_HOME` to use another folder. Evidence, approvals, deliveries and deployment records are never deleted; `retention` removes only working files.

## Language

Messages come in English (`en`) or Traditional Chinese (`zh-TW`). The order of choice is `--lang`, then `SHIPYARD_LANG`, then the language of the run, then the OS language. Reason codes, file names and JSON keys stay English.
