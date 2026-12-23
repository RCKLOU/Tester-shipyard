# 範例教學

這份教學帶 `examples/node-app` 的一個 pull request，從 `discover` 走到產物驗證通過（G4 關卡）。每一步都寫了指令和應該看到的狀態。`<run_id>` 換成 `new` 印出的值，`<n>` 換成你的 PR 編號。

## 1. 把範例放上 GitHub

1. 把 shipyard-oss repository 裡的 `examples/node-app` 資料夾複製到一個新資料夾。
2. 在新資料夾執行 `git init -b main`、`git add -A`、`git commit -m "Example app"`。
3. 在 GitHub 建一個空的 repository，把 `main` push 上去。
4. 開一個分支，改 `site/index.html` 的文字，commit 後 push 這個分支。
5. 開一個 pull request，說明欄貼上 `pr-example.md` 的內容。
6. 確認 `gh auth status` 顯示已登入。

## 2. 登記專案

| 步驟 | 指令 | 應該看到的狀態 |
|---|---|---|
| 1 | `shipyard-oss discover --project-id demo --repo-url <repo-url> --branch main` | NEED_USER；輸出會寫草稿檔位置 |
| 2 | 修改草稿：`environments[0].base_url` 改成 `http://localhost:3000/` | |
| 3 | `shipyard-oss init --project-id demo --draft <草稿檔>` | NEED_USER |
| 4 | `shipyard-oss request approve-profile --project-id demo` | NEED_USER，附一組代碼 |
| 5 | 在你自己的終端機：`shipyard-oss approve <代碼>` | DONE |
| 6 | `shipyard-oss knowledge-confirm --project-id demo --approved-by <你的名字>` | DONE |

## 3. 建立 run、選 PR

| 步驟 | 指令 | 應該看到的狀態 |
|---|---|---|
| 1 | `shipyard-oss new --project-id demo --mode package` | DONE；記下 `run_id` |
| 2 | `shipyard-oss preflight --run-id <run_id>` | PASS |
| 3 | `shipyard-oss acquire --run-id <run_id> --pull-request <n>` | PASS；看一下 `pr_list` |
| 4 | `shipyard-oss confirm-scope --run-id <run_id> --approved-by <你的名字>` | DONE |

## 4. 讀 PR

| 步驟 | 指令 | 應該看到的狀態 |
|---|---|---|
| 1 | `shipyard-oss fetch-pr-details --run-id <run_id>` | PASS |
| 2 | `shipyard-oss analyze --run-id <run_id>` | PASS |
| 3 | 讀 run 資料夾裡的 `01_change-summary.md` | |
| 4 | 確認分析結果：`shipyard-oss confirm-analysis --run-id <run_id> --approved-by <你的名字>` | DONE |

## 5. 規劃並執行測試

把冒煙測試案例存成 `cases.json`：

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

| 步驟 | 指令 | 應該看到的狀態 |
|---|---|---|
| 1 | `shipyard-oss smoke-plan --run-id <run_id> --path cases.json` | PASS；讀 `02_smoke-steps.md` |
| 2 | `shipyard-oss confirm-test-plan --run-id <run_id> --approved-by <你的名字>` | DONE |
| 3 | `shipyard-oss prepare-env --run-id <run_id> --start-site` | PASS；網站在 3000 埠執行 |
| 4 | `shipyard-oss run-tests --run-id <run_id>` | PASS |
| 5 | `shipyard-oss browser open --run-id <run_id> --session s1 --url http://localhost:3000/` | 開出一個看得見的視窗 |
| 6 | `shipyard-oss browser run-cases --run-id <run_id> --session s1 --cases cases.json` | 看著視窗操作 |
| 7 | `shipyard-oss browser finish --run-id <run_id> --session s1`，再用同樣參數執行 `browser close` | |
| 8 | `shipyard-oss confirm-visible --run-id <run_id> --session s1 --approved-by <你的名字>` | DONE |
| 9 | `shipyard-oss browser-evidence --run-id <run_id> --session s1` | PASS |
| 10 | `shipyard-oss gate --run-id <run_id> --gate G3` | PASS |

## 6. 產包與驗證

| 步驟 | 指令 | 應該看到的狀態 |
|---|---|---|
| 1 | `shipyard-oss package --run-id <run_id>` | PASS；記下 `fingerprint` |
| 2 | `shipyard-oss verify-package --run-id <run_id>` | PASS |
| 3 | `shipyard-oss stage-site --run-id <run_id>` | PASS；會先停掉原始碼的網站，再用同一個網址（3000 埠）提供產物複本 |
| 4 | 用 session `s2`、同樣的 `--url http://localhost:3000/` 重做第 5 節的步驟 5 到 8，`browser open` 再加上 `--package-sha256 <fingerprint>` | |
| 5 | `shipyard-oss browser-evidence --run-id <run_id> --session s2 --package` | PASS |
| 6 | `shipyard-oss gate --run-id <run_id> --gate G4` | PASS；run 狀態是 `PACKAGE_VERIFIED` |
| 7 | `shipyard-oss stop-site --run-id <run_id>` | |

## 7. 結果跟表格不一樣時

- NEED_USER：看 `needs`，它寫了誰要做什麼。
- BLOCKED 或 FAIL：看 `reasons`。每個原因都以代碼開頭，例如 `PR_FIELD_BLANK`。
- 想知道 run 進行到哪裡，執行 `shipyard-oss status --run-id <run_id>`。
