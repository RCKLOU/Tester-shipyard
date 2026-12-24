# 平台

shipyard-oss 可以讀 GitHub、GitLab、Azure DevOps 的 pull request。程式碼用你自己的 git 登入取得；PR 內容用平台的命令列工具唯讀讀取。

## 各平台的差異

| 項目 | GitHub | GitLab | Azure DevOps |
|---|---|---|---|
| 使用的工具 | `gh pr view n --json ...` | `glab mr view n -F json` | `az repos pr show --id n --output json`（要裝 azure-devops 擴充） |
| 合併 commit 訊息 | `Merge pull request #n` | `Merge branch '...' into '...'`，內文有 `See merge request group/project!n` | `Merged PR n: title` |
| Squash 合併訊息 | 標題結尾是 `(#n)` | squash commit 範本要有 `%{reference}` | `Merged PR n: title` |
| 合併前測試用的 ref | `refs/pull/n/merge` | `refs/merge-requests/n/head`；合併結果在你的電腦上產生 | `refs/pull/n/merge` |
| 引用其他 PR 的寫法 | `#123` | `!123` | `!123` |

## 工具沒裝或沒登入

`fetch-pr-details` 會回 NEED_USER，原因是 `PR_DETAILS_UNAVAILABLE`，並寫出是哪個工具。可以登入後再跑一次；也可以把 PR 內容存成 JSON 檔，執行 `import-pr-details --run-id <id> --path <檔案>`。

PR 內容只當資料看。看起來像機密的字串會被拒絕，確認範圍外的 PR 會被拒絕，作者與審查者的名字不會存下來。

## GitLab 注意事項

1. 合併前的預覽用 `git merge-tree --write-tree` 產生，需要 git 2.38 以上。`doctor` 有 `git-merge-tree` 這一項檢查。
2. 有合併衝突時會出現 `PR_REF_UNAVAILABLE`。
3. Squash 合併只有在 squash commit 範本含 `%{reference}` 時才認得出來。在 Settings → Merge requests 設定。
4. Fast-forward 合併不會產生合併 commit，那些 commit 不會對應到任何 merge request。
5. 合併前測試時，如果 merge request 的目標是別的分支，`fetch-pr-details` 會停下來並回 `PR_TARGETS_OTHER_BRANCH`。請在 `analyze` 之前先跑它。

## 自訂合併訊息樣式

團隊改過合併 commit 訊息的話，在專案設定檔設定 `platform.merge_patterns`：

- 1 到 5 個正規表示式，每個最多 200 字元。
- 每個都要有名為 `pr` 的群組；`title` 群組可以不寫。
- 比對時不分大小寫、多行模式，比對內容是標題、一個空行、內文。
- 會整個取代內建規則。
- 改了就等於改了設定檔，要重新核准。
