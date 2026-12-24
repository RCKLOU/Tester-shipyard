# Commands

Every command prints one JSON object on stdout. Read `status`, then `reasons` and `needs`.

## Exit codes

| Exit | Status | What to do |
|---|---|---|
| 0 | PASS, OK, DONE | Go on to the next step. |
| 2 | NEED_USER | A person must act. `needs` says who does what. |
| 3 | BLOCKED, FAIL | Read `reasons`. Fix the cause, or stop. |
| 1 | ERROR | Read `code` and `error`. Do not retry blindly. |

## Modes and goals

`new --project-id <id> --mode <mode>` starts a run. The mode sets how far the run goes.

| Mode | Stops at |
|---|---|
| `prepare` | `PREPARED`: changes analysed |
| `test` | `TEST_PASSED`: gate G3 passed |
| `package` | `PACKAGE_VERIFIED`: gate G4 passed |
| `deploy` | `READY_FOR_DEPLOYMENT`: delivery folder written and FINAL gate passed. Needs `--target-id`. Nothing is deployed. |

## Commands in order

| Step | Command | Gate |
|---|---|---|
| Check the setup | `doctor`, `readiness --project-id <id>` | |
| Register | `discover`, `init`, `request approve-profile`, `knowledge-confirm` | |
| Start | `new`, `preflight` | G0 |
| Choose PRs | `acquire` (`--pull-request <n>`, `--from-pr/--to-pr`, or `--since/--until`), `confirm-scope` | G1 |
| Read PRs | `fetch-pr-details` or `import-pr-details`, `analyze`, `confirm-analysis` | |
| Plan the test | `smoke-plan --path <cases.json>`, `confirm-test-plan` | |
| Test | `prepare-env`, `run-tests`, `browser open/run-cases/finish/close`, `confirm-visible`, `browser-evidence` | G2, then `gate --gate G3` |
| Package | `package`, `verify-package`, `stage-site`, browser smoke on the package, `gate --gate G4`, `stop-site` | G4 |
| Deliver | `runbook-draft`, `request runbook-confirm`, `deploy-prep`, `record-review --gate release`, `final-gate` | G5, FINAL |
| After the deploy | `request report-deploy`, `prod-verify`, `request report-verify`, `request finalize` | |
| Recover | `recover-plan`, `request report-recovery` | |
| Control | `status`, `history`, `pause`, `cancel`, `resume-check --apply`, `retention` | |

## Decisions

Two kinds of decision are recorded.

| Kind | Examples | Who runs it |
|---|---|---|
| General | `confirm-scope`, `confirm-analysis`, `confirm-test-plan`, `confirm-visible`, `knowledge-confirm`, `record-review` | The AI assistant or you, after you said yes. Needs `--approved-by <name>`. |
| Formal | `approve-profile`, `baseline`, `runbook-confirm`, `record-approval:deploy`, `record-backup`, `report-deploy`, `report-verify`, `finalize`, `lock-break` | Only you, in your own terminal. |

A formal decision has two steps. `shipyard-oss request <decision> ...` prints a code. You run `shipyard-oss approve <code>` in an interactive terminal. If the run changed in between, `approve` answers `REQUEST_STALE`; request again.

## Rules that hold in every command

- shipyard-oss never deploys, commits or pushes, and never changes product code.
- It contacts production only for the read-only check after a deploy, in a visible window where you log in yourself. It does not click or submit, but a page that writes data when it opens still writes.
- Logins are manual. The AI assistant does not type credentials, read cookies or take screenshots.
- A gate passes only when the command returns PASS for it.

## Check an installed copy

`shipyard-oss integrity --write-manifest` records a SHA-256 for every file under `dist/ skill/ roles/ templates/ presets/`. `shipyard-oss integrity` then reports `modified`, `missing` and `unlisted` files.
