# PR template

Every PR fills in a Deployment section with six fields. `analyze` reads them and lists what is missing. A blank field is reported as `PR_FIELD_BLANK`; write `None` when there is nothing to do.

## Install the template in your repository

Copy the file for your platform from the shipyard-oss package (`templates/pr/`) to this path in your repository:

| Platform | Template | Path in your repository |
|---|---|---|
| GitHub | `templates/pr/github.md` | `.github/pull_request_template.md` |
| GitLab | `templates/pr/gitlab.md` | `.gitlab/merge_request_templates/Default.md` |
| Azure DevOps | `templates/pr/azure-devops.md` | `.azuredevops/pull_request_template.md` |

The global install puts the package under the folder `npm root -g` prints, in `@chiyuan-lo/shipyard-oss/templates/pr/`.

## The six fields

| Field | Chinese label | Write |
|---|---|---|
| Database | SQL | Each migration file by name, or a table with order, file, timing, rollback and check. |
| Config | 設定檔 | Config keys added, removed or changed, and every key the code newly reads. |
| Depends on | 相依 | PRs that must be deployed first, such as `#123` or `!123`. |
| Outside the app | 網站以外 | Steps outside the application. |
| Acceptance | 驗收 | What a person checks to accept the change. |
| Post-deploy checks | 上線後檢查 | What to check after the deploy. |

The section heading may be `Deployment` or `部署`. English and Chinese labels can be mixed.

## Migration timing

In the Database table, Timing is one of `Day before deploy`, `Before deploy`, `After deploy` or `Optional` (Chinese: 前一天可跑, 換程式前, 換程式後, 可不跑). The delivery scripts run each group in that order and stop at the first error.

## Example

`examples/node-app/pr-example.md` is a filled-in description that passes the check.
