# PR 範本

每個 PR 都要填一個「部署」段落，共六個欄位。`analyze` 會讀這些欄位並列出缺了什麼。空白欄位會回報 `PR_FIELD_BLANK`；沒有要做的事請寫 `None` 或「無」。

## 把範本放進你的 repository

從 shipyard-oss 套件的 `templates/pr/` 複製你平台的檔案，放到 repository 的這個路徑：

| 平台 | 範本 | 放在 repository 的路徑 |
|---|---|---|
| GitHub | `templates/pr/github.md` | `.github/pull_request_template.md` |
| GitLab | `templates/pr/gitlab.md` | `.gitlab/merge_request_templates/Default.md` |
| Azure DevOps | `templates/pr/azure-devops.md` | `.azuredevops/pull_request_template.md` |

全域安裝時，套件在 `npm root -g` 印出的資料夾底下的 `@chiyuan-lo/shipyard-oss/templates/pr/`。

## 六個欄位

| 欄位 | 中文標籤 | 要寫什麼 |
|---|---|---|
| Database | SQL | 每個 migration 檔名；或用表格寫順序、檔案、時機、回復方式、檢查方式。 |
| Config | 設定檔 | 新增、刪除、變更的設定鍵，以及程式新讀取的每個設定鍵。 |
| Depends on | 相依 | 要先上線的 PR，例如 `#123` 或 `!123`。 |
| Outside the app | 網站以外 | 應用程式以外要做的事。 |
| Acceptance | 驗收 | 驗收時要看什麼。 |
| Post-deploy checks | 上線後檢查 | 上線後要檢查什麼。 |

段落標題可以是 `Deployment` 或 `部署`，中英文標籤可以混用。

## Migration 時機

Database 表格的時機欄寫 `Day before deploy`、`Before deploy`、`After deploy` 或 `Optional`（中文：前一天可跑、換程式前、換程式後、可不跑）。交付腳本照這個順序分批執行，遇到第一個錯誤就停。

## 範例

`examples/node-app/pr-example.md` 是一份填好、可以通過檢查的 PR 說明。
