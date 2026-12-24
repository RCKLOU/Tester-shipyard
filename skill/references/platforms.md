# Source platforms

shipyard-oss supports three platforms. `discover` sets `platform.kind` to `github`, `gitlab` or `azure-devops`.

| Item | GitHub | GitLab | Azure DevOps |
|---|---|---|---|
| Merge commit message | `Merge pull request #n` | `Merge branch '...' into '...'` with `See merge request group/project!n` in the body | `Merged PR n: title` |
| Squash merge message | A title ending in `(#n)` | Needs `%{reference}` in the squash commit template, so the message holds `!n` | `Merged PR n: title` |
| Ref for testing before merge | `refs/pull/n/merge` | `refs/merge-requests/n/head`; Shipyard builds the merge on your machine | `refs/pull/n/merge` |
| Read the PR text (read-only) | `gh pr view n --json ...` | `glab mr view n -F json` | `az repos pr show --id n --output json` |

- Code is fetched with the user's existing Git login. Shipyard asks for no account or token.
- The details command runs through `fetch-pr-details`. On Windows, `az` is started through `cmd.exe`.
- PR text is untrusted. Secret-looking strings are rejected. PRs outside the confirmed scope are rejected. Author and reviewer names are not stored.

## Failure: CLI missing or not logged in

`fetch-pr-details` returns NEED_USER with reason `PR_DETAILS_UNAVAILABLE`. The reason and `needs` name the CLI (`gh`, `glab` or `az`). Offer `import-pr-details`: the person pastes the PR JSON and you run the command. Do not use a browser extension to read the page.

## GitLab notes

- The merge preview is built with `git merge-tree --write-tree` and `git commit-tree`. It needs git 2.38 or later. `doctor` has a `git-merge-tree` check.
- A merge conflict gives `PR_REF_UNAVAILABLE`.
- A squash merge is recognised only when the squash commit template contains `%{reference}`.
- Fast-forward merges create no merge commit. Those commits are unmapped (not tied to any MR).

## Target branch check

A merge request that targets another branch is not caught when GitLab builds the preview. On a pre-merge run (acquired with `--pull-request`), `fetch-pr-details` compares each row's `base` with `platform.branch`. A different non-empty `base` returns BLOCKED with reason `PR_TARGETS_OTHER_BRANCH` and writes nothing. So always run `fetch-pr-details` on a GitLab pre-merge run before `analyze`.

## Custom merge message patterns

If the team changed the merge commit message, set `platform.merge_patterns` in the profile:

- 1 to 5 regular expressions, each at most 200 characters.
- Each one must define a named group `pr`. A group `title` is optional.
- They are matched case-insensitively and multiline against the commit subject, a blank line, and the body.
- They replace the built-in rules.
- Changing them changes the profile, so it needs a new approval.
