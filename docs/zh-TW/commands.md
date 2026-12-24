# 指令

每個指令都會在 stdout 印出一個 JSON 物件。先看 `status`，再看 `reasons` 和 `needs`。

## 結束代碼

| 代碼 | 狀態 | 接下來做什麼 |
|---|---|---|
| 0 | PASS、OK、DONE | 進行下一步。 |
| 2 | NEED_USER | 需要人處理。`needs` 寫了誰要做什麼。 |
| 3 | BLOCKED、FAIL | 看 `reasons`，修好原因，或停下來。 |
| 1 | ERROR | 看 `code` 和 `error`。不要盲目重試。 |

## 模式與目標

`new --project-id <id> --mode <mode>` 建立一個 run。mode 決定 run 走到哪裡停。

| Mode | 停在 |
|---|---|
| `prepare` | `PREPARED`：異動分析完成 |
| `test` | `TEST_PASSED`：通過 G3 關卡 |
| `package` | `PACKAGE_VERIFIED`：通過 G4 關卡 |
| `deploy` | `READY_FOR_DEPLOYMENT`：交付資料夾已產生，通過 FINAL 關卡。要加 `--target-id`。不會部署任何東西。 |

## 指令順序

| 步驟 | 指令 | 關卡 |
|---|---|---|
| 檢查環境 | `doctor`、`readiness --project-id <id>` | |
| 登記專案 | `discover`、`init`、`request approve-profile`、`knowledge-confirm` | |
| 開始 | `new`、`preflight` | G0 |
| 選 PR | `acquire`（`--pull-request <n>`、`--from-pr/--to-pr` 或 `--since/--until`）、`confirm-scope` | G1 |
| 讀 PR | `fetch-pr-details` 或 `import-pr-details`、`analyze`、`confirm-analysis` | |
| 規劃測試 | `smoke-plan --path <cases.json>`、`confirm-test-plan` | |
| 測試 | `prepare-env`、`run-tests`、`browser open/run-cases/finish/close`、`confirm-visible`、`browser-evidence` | G2，之後 `gate --gate G3` |
| 產包 | `package`、`verify-package`、`stage-site`、對產物做瀏覽器冒煙、`gate --gate G4`、`stop-site` | G4 |
| 交付 | `runbook-draft`、`request runbook-confirm`、`deploy-prep`、`record-review --gate release`、`final-gate` | G5、FINAL |
| 部署之後 | `request report-deploy`、`prod-verify`、`request report-verify`、`request finalize` | |
| 復原 | `recover-plan`、`request report-recovery` | |
| 控制 | `status`、`history`、`pause`、`cancel`、`resume-check --apply`、`retention` | |

## 決定

決定分成兩種。

| 種類 | 例子 | 誰執行 |
|---|---|---|
| 一般 | `confirm-scope`、`confirm-analysis`、`confirm-test-plan`、`confirm-visible`、`knowledge-confirm`、`record-review` | AI 助理或你，在你說好之後。要加 `--approved-by <名字>`。 |
| 正式 | `approve-profile`、`baseline`、`runbook-confirm`、`record-approval:deploy`、`record-backup`、`report-deploy`、`report-verify`、`finalize`、`lock-break` | 只有你，在你自己的終端機。 |

正式決定分兩步。`shipyard-oss request <決定> ...` 會印出代碼，你在互動式終端機執行 `shipyard-oss approve <代碼>`。如果中間 run 的狀態變了，`approve` 會回 `REQUEST_STALE`，請重新 request。

## 所有指令都遵守的規則

- shipyard-oss 不部署、不 commit、不 push，也不改產品程式碼。
- 只有部署後的唯讀檢查會連到正式環境，而且是在看得見的視窗裡由你自己登入。它不會點擊或送出表單，但頁面本身一打開就會寫資料的話，還是會寫。
- 登入一律由人來做。AI 助理不輸入帳密、不讀 cookie、不截圖。
- 只有指令回 PASS，關卡才算通過。

## 檢查已安裝的版本

`shipyard-oss integrity --write-manifest` 會記錄 `dist/ skill/ roles/ templates/ presets/` 底下每個檔案的 SHA-256。之後執行 `shipyard-oss integrity`，會列出 `modified`、`missing`、`unlisted` 的檔案。
