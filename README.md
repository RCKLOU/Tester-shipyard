# shipyard-oss

[繁體中文](README.zh-TW.md)

shipyard-oss is a command-line tool that checks a pull request before it ships. It reads what the PR changes, runs your tests, opens the test site in a visible browser for a smoke test, builds and verifies a package, and writes the hand-over documents. People make every decision; the tool records them. It never deploys, commits or pushes.

It works with GitHub, GitLab and Azure DevOps, and with Claude Code or Codex as the AI assistant that drives it.

## Install

Node 20.10 or newer and git are required.

```bash
npm install -g @chiyuan-lo/shipyard-oss
npx playwright install chromium
shipyard-oss doctor
```

`doctor` prints one line per check. FAIL lines must be fixed; WARN lines are advice.

To let your AI assistant drive it, install the skill:

```bash
shipyard-oss install --host claude   # Claude Code
shipyard-oss install --host codex    # Codex
```

## Check that it works

Run the example project in [docs/en/example-walkthrough.md](docs/en/example-walkthrough.md). It takes one pull request from `discover` to a verified package.

## Guides

| Guide | What it covers |
|---|---|
| [Getting started](docs/en/getting-started.md) | Install, register a project, run the first check |
| [Configuration](docs/en/configuration.md) | The project profile, `shipyard.config.json`, presets |
| [Platforms](docs/en/platforms.md) | GitHub, GitLab and Azure DevOps details |
| [Commands](docs/en/commands.md) | Every command, exit codes, who runs which decision |
| [PR template](docs/en/pr-template.md) | The deployment fields every PR fills in |
| [Example walkthrough](docs/en/example-walkthrough.md) | `examples/node-app`, step by step |

## Build from source

```bash
npm ci
npx playwright install chromium
npm run build
npm test
```

The tests run every browser hidden. To watch them, run `SHIPYARD_TEST_HEADLESS=0 npx vitest run tests/browser`.

## License

MIT. See [LICENSE](LICENSE).
