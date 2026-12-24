# Platforms

shipyard-oss reads pull requests from GitHub, GitLab and Azure DevOps. Code is fetched with your own git login; PR text is read with the platform's CLI, read-only.

## What differs per platform

| Item | GitHub | GitLab | Azure DevOps |
|---|---|---|---|
| CLI used | `gh pr view n --json ...` | `glab mr view n -F json` | `az repos pr show --id n --output json` (needs the azure-devops extension) |
| Merge commit message | `Merge pull request #n` | `Merge branch '...' into '...'`, body has `See merge request group/project!n` | `Merged PR n: title` |
| Squash merge message | title ends in `(#n)` | needs `%{reference}` in the squash commit template | `Merged PR n: title` |
| Ref to test before merge | `refs/pull/n/merge` | `refs/merge-requests/n/head`; the merge is built on your machine | `refs/pull/n/merge` |
| Reference another PR | `#123` | `!123` | `!123` |

## When the CLI is missing or not signed in

`fetch-pr-details` answers NEED_USER with reason `PR_DETAILS_UNAVAILABLE` and names the CLI. Either sign in and run it again, or paste the PR as JSON into a file and run `import-pr-details --run-id <id> --path <file>`.

PR text is treated as data. Secret-looking strings are rejected, PRs outside the confirmed scope are rejected, and author and reviewer names are not stored.

## GitLab notes

1. The pre-merge preview is built with `git merge-tree --write-tree`, which needs git 2.38 or newer. `doctor` has a `git-merge-tree` check.
2. A merge conflict gives `PR_REF_UNAVAILABLE`.
3. A squash merge is recognised only when the squash commit template contains `%{reference}`. Set it in Settings, Merge requests.
4. Fast-forward merges create no merge commit, so those commits are not tied to any merge request.
5. On a pre-merge run, `fetch-pr-details` stops with `PR_TARGETS_OTHER_BRANCH` when the merge request targets another branch. Run it before `analyze`.

## Custom merge message patterns

If your team changed the merge commit message, set `platform.merge_patterns` in the profile:

- 1 to 5 regular expressions, each at most 200 characters.
- Each one defines a named group `pr`; a group `title` is optional.
- They are matched case-insensitively and multiline against the subject, a blank line and the body.
- They replace the built-in rules.
- Changing them changes the profile, so it needs a new approval.
