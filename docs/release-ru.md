# TradingAgents RU releases

Release lookup and self-update are disabled by default. RU builds never select Tauric's release feed or npm namespace. Existing upstream project links remain attribution/documentation links.

## Explicit fork configuration

Set `TRADINGAGENTS_RELEASE_REPOSITORY=owner/repository` to an actual fork you control. Only a validated GitHub repository is accepted; `TauricResearch/TradingAgents` is refused. Optional `TRADINGAGENTS_RELEASE_FEED` must equal `https://api.github.com/repos/owner/repository/releases/latest`. Download URLs must name that fork, release tag and exact executable/SHA256SUMS files. SHA-256 is verified before executing or replacing an update; checksums authenticate against the selected release account, not an independent signing authority.

Windows x64 releases are named `tradingagents-windows-x64.exe`; Linux/macOS names remain unchanged. Windows self-update refuses to overwrite its active executable. Close the app and install the verified release separately. Source installation remains `scripts/install.ps1`; neither a hosted RU feed nor public packages have been created by these changes.

## npm staging

Set `TRADINGAGENTS_NPM_PACKAGE` to a package name you control and configure the fork above, then run:

```sh
bun scripts/npm-packages.ts 1.0.1 release output-packages
```

Staging requires all five release binaries (macOS/Linux x64 and arm64, Windows x64). It generates platform packages and a launcher under the configured name, retaining application/font licenses. No publishing occurs during staging. npm Windows platform metadata uses `win32`, with `bin/tradingagents.exe` inside its platform package.

## CI and publication

Build supports manual dispatch, PRs and pushes to main, ru-extension, ru/** and codex/**. Its matrix installs, checks generated specs, typechecks, lints, tests, compiles and runs smoke checks on Windows, Ubuntu and macOS. Those remote OS jobs have not been run locally merely by preparing this workflow.

Release builds require a version tag and repository variable `RU_RELEASE_REPOSITORY` matching the actual fork. `RU_NPM_PACKAGE` configures staging. Draft creation additionally requires `RU_ENABLE_RELEASE_DRAFT=true`; npm publishing additionally requires `RU_ENABLE_NPM_PUBLISH=true` and its platform's publishing permissions. These switches are unset by default. No remote repository or release is created by local verification.

The separate manually dispatched External MCP runtime audit installs the committed `integrations/t-invest-runtime` lockfile with `--omit=dev --ignore-scripts` and audits production dependencies. It needs no broker credentials and calls no brokerage tools.
