<!--
Copy this file to .gitlab/merge_request_templates/Default.md in your repository. 把這個檔案複製到 repo 的 .gitlab/merge_request_templates/Default.md。
Fill in every field. Write None when there is nothing to do.
Chinese labels also work: 部署 (section), SQL, 設定檔, 相依, 網站以外, 驗收, 上線後檢查.
填寫每個欄位；沒有就寫 None 或 無。標題與欄位名稱可用上列中文。
-->

## Deployment

### Database
<!-- List each migration file by name, or None. 列出每個 migration 檔名，沒有寫 None。
Or use a table: | Order | File | Timing | Rollback | Check |
Timing: Day before deploy / Before deploy / After deploy / Optional. 時機：前一天可跑 / 換程式前 / 換程式後 / 可不跑。 -->

### Config
<!-- Config keys added, removed or changed, or None. 新增、刪除、變更的設定鍵，沒有寫 None。
Name every config key the code newly reads, such as API_URL. 程式新讀取的設定鍵都要寫出來。 -->

### Depends on
<!-- Other PRs that must be deployed first, for example !123, or None. 需要先上線的其他 PR，例如 !123，沒有寫 None。 -->

### Outside the app
<!-- Steps outside the application, or None. 應用程式以外要做的事，沒有寫 None。 -->

### Acceptance
<!-- What a person checks to accept this change. 驗收時要看什麼。 -->

### Post-deploy checks
<!-- What to check after deployment, or None. 上線後要檢查什麼，沒有寫 None。 -->
