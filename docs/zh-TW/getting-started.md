# 開始使用

這份說明帶你安裝 shipyard-oss、登記一個專案，並對一個 pull request 跑第一次檢查。大約需要 20 分鐘。

## 開始之前

| 需要 | 確認方式 |
|---|---|
| Node 20.10 以上 | `node --version` |
| git（GitLab 需要 2.38 以上） | `git --version` |
| 平台的命令列工具，而且已登入：`gh`、`glab`，或裝了 azure-devops 擴充的 `az` | `gh auth status`、`glab auth status`、`az account show` |
| 用你平常的 git 登入可以 clone 這個 repository | `git ls-remote <repo-url>` |

shipyard-oss 不會要你提供帳號、密碼或 token，它沿用你現有的 git 與平台登入。

## 安裝

1. 執行 `npm install -g @chiyuan-lo/shipyard-oss`。
2. 執行 `npx playwright install chromium`。瀏覽器冒煙測試需要它。
3. 執行 `shipyard-oss doctor`，把每一行 FAIL 修好。
4. 選用：執行 `shipyard-oss install --host claude` 或 `--host codex`，讓 AI 助理可以操作這個工具。Codex 版會印出要加進 `AGENTS.md` 與 `config.toml` 的內容，請自己加。

## 登記專案

1. 執行 `shipyard-oss discover --project-id myapp --repo-url <repo-url> --branch main`。它會 clone repository、選一個 preset，並寫出專案設定草稿。輸出會寫草稿檔的位置。
2. 打開草稿，把 `environments[0].base_url` 改成本機測試站的網址，例如 `http://localhost:3000/`。
3. 執行 `shipyard-oss init --project-id myapp --draft <草稿檔>`。結果是 NEED_USER：設定檔需要核准。
4. 執行 `shipyard-oss request approve-profile --project-id myapp`，它會印出一組代碼。
5. 在你自己的終端機執行 `shipyard-oss approve <代碼>`。只有坐在互動式終端機前的人可以核准。
6. `discover` 也會列出找到的建置、CI 與設定檔。看過清單後，執行 `shipyard-oss knowledge-confirm --project-id myapp --approved-by <你的名字>`。
7. 執行 `shipyard-oss readiness --project-id myapp`，它會列出還缺什麼。

## 跑第一次檢查

1. 執行 `shipyard-oss new --project-id myapp --mode test`，記下 `run_id`。
2. 執行 `shipyard-oss preflight --run-id <run_id>`。
3. 執行 `shipyard-oss acquire --run-id <run_id> --pull-request <編號>`，在合併前測試一個 PR。
4. 看過 `pr_list` 後，執行 `shipyard-oss confirm-scope --run-id <run_id> --approved-by <你的名字>`。
5. 執行 `shipyard-oss fetch-pr-details --run-id <run_id>`，再執行 `shipyard-oss analyze --run-id <run_id>`。
6. 讀 run 資料夾裡的 `01_change-summary.md`。接著從 [範例教學](example-walkthrough.md) 的「確認分析結果」那一步繼續。

## 資料存在哪裡

執行資料放在 `~/.shipyard`。要換位置，設定 `SHIPYARD_HOME`。證據、核准、交付包和部署紀錄永遠不刪；`retention` 只清工作檔。

## 語言

訊息有英文（`en`）和繁體中文（`zh-TW`）。選擇順序是 `--lang`、`SHIPYARD_LANG`、這個 run 的語言、作業系統語言。原因代碼、檔名和 JSON 鍵值維持英文。
