# Example walkthrough

This walkthrough takes one pull request of `examples/node-app` from `discover` to a verified package (gate G4). Each step gives the command and the status it prints. Replace `<run_id>` with the value `new` printed and `<n>` with your PR number.

## 1. Put the example on GitHub

1. Copy the folder `examples/node-app` out of the shipyard-oss repository to a new folder.
2. In the new folder, run `git init -b main`, `git add -A`, `git commit -m "Example app"`.
3. Create an empty repository on GitHub and push `main` to it.
4. Create a branch, change the text in `site/index.html`, commit and push the branch.
5. Open a pull request. Paste the content of `pr-example.md` as its description.
6. Check that `gh auth status` says you are logged in.

## 2. Register the project

| Step | Command | Expected status |
|---|---|---|
| 1 | `shipyard-oss discover --project-id demo --repo-url <repo-url> --branch main` | NEED_USER; the output names the draft file |
| 2 | Edit the draft: `environments[0].base_url` = `http://localhost:3000/` | |
| 3 | `shipyard-oss init --project-id demo --draft <draft file>` | NEED_USER |
| 4 | `shipyard-oss request approve-profile --project-id demo` | NEED_USER, with a code |
| 5 | In your own terminal: `shipyard-oss approve <code>` | DONE |
| 6 | `shipyard-oss knowledge-confirm --project-id demo --approved-by <your name>` | DONE |

## 3. Start a run and choose the PR

| Step | Command | Expected status |
|---|---|---|
| 1 | `shipyard-oss new --project-id demo --mode package` | DONE; note `run_id` |
| 2 | `shipyard-oss preflight --run-id <run_id>` | PASS |
| 3 | `shipyard-oss acquire --run-id <run_id> --pull-request <n>` | PASS; read `pr_list` |
| 4 | `shipyard-oss confirm-scope --run-id <run_id> --approved-by <your name>` | DONE |

## 4. Read the PR

| Step | Command | Expected status |
|---|---|---|
| 1 | `shipyard-oss fetch-pr-details --run-id <run_id>` | PASS |
| 2 | `shipyard-oss analyze --run-id <run_id>` | PASS |
| 3 | Read `01_change-summary.md` in the run folder | |
| 4 | Confirm the analysis: `shipyard-oss confirm-analysis --run-id <run_id> --approved-by <your name>` | DONE |

## 5. Plan and run the test

Save the smoke cases as `cases.json`:

```json
{
  "cases": [
    {
      "id": "C1",
      "pr": "PR<n>",
      "role": "visitor",
      "item": "sign-in link",
      "steps": [
        { "action": "goto", "url": "/" },
        { "action": "expect-visible", "selector": "a[href='/login.html']" }
      ]
    }
  ]
}
```

| Step | Command | Expected status |
|---|---|---|
| 1 | `shipyard-oss smoke-plan --run-id <run_id> --path cases.json` | PASS; read `02_smoke-steps.md` |
| 2 | `shipyard-oss confirm-test-plan --run-id <run_id> --approved-by <your name>` | DONE |
| 3 | `shipyard-oss prepare-env --run-id <run_id> --start-site` | PASS; the site runs on port 3000 |
| 4 | `shipyard-oss run-tests --run-id <run_id>` | PASS |
| 5 | `shipyard-oss browser open --run-id <run_id> --session s1 --url http://localhost:3000/` | a visible window opens |
| 6 | `shipyard-oss browser run-cases --run-id <run_id> --session s1 --cases cases.json` | watch the window |
| 7 | `shipyard-oss browser finish --run-id <run_id> --session s1`, then `browser close` with the same options | |
| 8 | `shipyard-oss confirm-visible --run-id <run_id> --session s1 --approved-by <your name>` | DONE |
| 9 | `shipyard-oss browser-evidence --run-id <run_id> --session s1` | PASS |
| 10 | `shipyard-oss gate --run-id <run_id> --gate G3` | PASS |

## 6. Package and verify

| Step | Command | Expected status |
|---|---|---|
| 1 | `shipyard-oss package --run-id <run_id>` | PASS; note `fingerprint` |
| 2 | `shipyard-oss verify-package --run-id <run_id>` | PASS |
| 3 | `shipyard-oss stage-site --run-id <run_id>` | PASS; stops the source site and serves the package copy on the same address, port 3000 |
| 4 | Repeat steps 5 to 8 of section 5 with session `s2` and the same `--url http://localhost:3000/`, and add `--package-sha256 <fingerprint>` to `browser open` | |
| 5 | `shipyard-oss browser-evidence --run-id <run_id> --session s2 --package` | PASS |
| 6 | `shipyard-oss gate --run-id <run_id> --gate G4` | PASS; the run is `PACKAGE_VERIFIED` |
| 7 | `shipyard-oss stop-site --run-id <run_id>` | |

## 7. If a step does not match

- NEED_USER: read `needs`; it says who does what.
- BLOCKED or FAIL: read `reasons`. Each reason starts with a code such as `PR_FIELD_BLANK`.
- To see where the run is, run `shipyard-oss status --run-id <run_id>`.
