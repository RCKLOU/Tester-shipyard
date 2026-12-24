# 設定

一個專案有兩個設定檔。專案設定檔（project profile）放在 `~/.shipyard/projects/<id>/`，記錄程式碼在哪裡、在哪裡測試。`shipyard.config.json` 放在你的 repository，記錄怎麼建置、測試和產包。

## 專案設定檔

`discover` 會寫出草稿。你改完後用 `request approve-profile` 和 `approve <代碼>` 核准。已核准的設定檔只要有改動，就要重新核准。

| 欄位 | 意思 |
|---|---|
| `platform.kind` | `github`、`gitlab` 或 `azure-devops`。`discover` 依 repository 網址判斷。 |
| `platform.repo_url`、`platform.branch` | repository 位置，以及 PR 要合併進去的分支。 |
| `platform.merge_patterns` | 選用。自訂的合併訊息樣式，見 [平台](platforms.md)。 |
| `environments[]` | 測試環境：`name`、`base_url`、`production`（一定是 `false`）、`data_class`（`synthetic`、`deidentified` 或 `production-copy`）。 |
| `testing.environment_name` | 測試要用哪個環境。 |
| `testing.require_browser_smoke` | 預設 `true`：關卡要有看得見的瀏覽器冒煙測試才會過。 |
| `targets[]` | 只有交付時需要：`target_id`、`os`（`windows`、`linux`、`macos`）、選用的 `label`。 |

## shipyard.config.json

讀的是受測 commit 裡已經 commit 的版本，沒有 commit 的修改不會生效。這裡的值會覆蓋 preset；這裡的清單會整個取代 preset 的清單。

```json
{
  "preset": "node",
  "commands": {
    "build": null,
    "start_site": "node serve.js",
    "stage_start": "node serve.js"
  }
}
```

| 鍵 | 意思 |
|---|---|
| `commands.install`、`build`、`test` | 在 clone 裡執行的指令。`test` 一定要有（自己寫或來自 preset）。 |
| `commands.test_report` | 測試指令寫出的 JUnit XML 檔，例如 `reports/junit.xml`。 |
| `commands.package`、`package_output` | 產包指令。`{{out}}` 會換成輸出資料夾。 |
| `commands.start_site`、`stage_start` | 從原始碼和從產物複本啟動測試站。埠號放在 `PORT` 環境變數。 |
| `commands.health_url` | 選用。網站算啟動成功前要先檢查的本機網址。 |
| `change_kinds[]` | `{ kind, regex }` 規則，把改到的檔案分成 `migration`、`config`、`dependency`、`test` 等類別。 |
| `config_read_patterns[]` | 找出程式讀了哪些設定鍵的正規表示式，例如 `process\.env\.([A-Z0-9_]+)`。 |
| `migrations.schedule_dirs` | 這些資料夾裡的 SQL 跟著排程部署，不會被執行。 |
| `migrations.rule_packs` | `["sqlserver-2014"]` 會警告 SQL Server 2014 跑不動的 SQL。 |
| `package.required`、`forbidden_paths` | 產物裡一定要有、或一定不能有的檔案。 |
| `knowledge.exclude_regex` | 不算建置知識的路徑，例如每個 PR 各自的部署說明。 |
| `smoke.login_url_regex`、`allow_origins` | 瀏覽器怎麼認出登入頁，以及允許開啟的其他網域。 |

## Preset

`discover` 依 repository 裡的檔案選 preset。

| Preset | 選用條件 | 說明 |
|---|---|---|
| `node` | 根目錄有 `package.json` | `npm ci`、`npm test`、`npm pack`。 |
| `python` | 根目錄有 `pyproject.toml`、`requirements.txt` 或 `setup.py` | `pytest --junitxml`；產物是原始碼發佈檔。 |
| `dotnet` | 有 `.sln`、`.csproj`、`.vbproj` 或 `.fsproj` | 測試專案要裝 `JunitXml.TestLogger` 套件。 |
| `dotnet-webforms` | 有 `.csproj` 或 `.vbproj`，而且有 `.aspx` 頁面 | 只支援 Windows。把 `presets/examples/dotnet-webforms/` 的腳本複製到 `tools/shipyard/`。 |

## 機密資訊

這些檔案都不要寫密碼或 token。需要的指令請從環境變數或憑證儲存區讀取。機密掃描只擋得到部分寫法（例如 `password=...`），其他寫法會漏掉，不要依賴它。
