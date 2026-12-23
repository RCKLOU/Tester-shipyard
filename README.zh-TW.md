# shipyard-oss

[English](README.md)

shipyard-oss 是在 pull request（PR，合併請求）上線前做檢查的命令列工具。它會讀 PR 改了什麼、跑測試、用看得見的瀏覽器開測試站做冒煙測試、建置並驗證產物，最後寫出交接文件。每個決定都由人來做，工具只負責記錄。它不會部署、不會 commit，也不會 push。

支援 GitHub、GitLab、Azure DevOps，可以由 Claude Code 或 Codex 這兩種 AI 助理來操作。

## 安裝

需要 Node 20.10 以上版本和 git。

```bash
npm install -g @chiyuan-lo/shipyard-oss
npx playwright install chromium
shipyard-oss doctor
```

`doctor` 每項檢查印一行。FAIL 一定要修，WARN 是建議。

要讓 AI 助理操作，請安裝技能：

```bash
shipyard-oss install --host claude   # Claude Code
shipyard-oss install --host codex    # Codex
```

## 確認裝好了

照 [docs/zh-TW/example-walkthrough.md](docs/zh-TW/example-walkthrough.md) 跑一次範例專案。它會帶一個 PR 從 `discover` 走到產物驗證通過。

## 使用說明

| 文件 | 內容 |
|---|---|
| [開始使用](docs/zh-TW/getting-started.md) | 安裝、登記專案、跑第一次檢查 |
| [設定](docs/zh-TW/configuration.md) | 專案設定檔、`shipyard.config.json`、preset |
| [平台](docs/zh-TW/platforms.md) | GitHub、GitLab、Azure DevOps 的差異 |
| [指令](docs/zh-TW/commands.md) | 所有指令、結束代碼、哪個決定由誰執行 |
| [PR 範本](docs/zh-TW/pr-template.md) | 每個 PR 要填的部署欄位 |
| [範例教學](docs/zh-TW/example-walkthrough.md) | `examples/node-app` 逐步操作 |

## 從原始碼建置

```bash
npm ci
npx playwright install chromium
npm run build
npm test
```

測試的瀏覽器預設都隱藏。想看畫面，執行 `SHIPYARD_TEST_HEADLESS=0 npx vitest run tests/browser`。

## 授權

MIT，見 [LICENSE](LICENSE)。
