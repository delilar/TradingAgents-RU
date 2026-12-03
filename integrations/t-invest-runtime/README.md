# Pinned T-Invest MCP runtime

This private package installs the unchanged published `human-turn/t-invest-mcp@0.2.1` with tested dependency overrides. It is not an upstream release or a complete security audit.

From this directory, on Node 22+:

```powershell
npm.cmd ci --omit=dev --ignore-scripts
npm.cmd audit --omit=dev
node .\node_modules\t-invest-mcp\dist\index.js
```

The last command needs `TINKOFF_API_TOKEN`; use a read-only token. Keep `TINKOFF_ALLOW_TRADING=false`. Credentials belong in the launching process environment, never this package or its lock file. The application MCP configuration supplies the token to this server only.

The pinned overrides are MCP SDK 1.32.2, Invest SDK 1.27.1-RC4, Zod 4.6.7 and tar 8.0.2. The Invest SDK API is retained: the audit-suggested downgrade to 1.27.0 removed generated API exports and failed compilation, so it was rejected. `--ignore-scripts` avoids unnecessary dependency installation hooks. Deprecated `node-pre-gyp` remains in the upstream dependency tree; the audit reports no known vulnerabilities for this locked installation as of 2026-12-03.

Checks: production audit 0 findings; original compatible source compiles; initialization discovers 20 read tools and no trading tools; four read operations and argument validation tested against a mocked broker with network blocked; live quotes/history checked read-only. Zod 4 changes generated JSON Schema metadata (`additionalProperties` omitted on ordinary objects); accepted parameters and actual read-operation results were checked, not claimed byte-identical.

The upstream tag/npm source commit is `ad279f0d9290af45e939803cb38d548bafb503bd`. Earlier audit pointer `cc6c64b2` has identical runtime source and only later documentation changes. Upstream is Apache-2.0; installed npm files retain its LICENSE. No package is published by this project.

For Russian CA endpoints, set `NODE_EXTRA_CA_CERTS` to the official CA file described in `../market-runtime/README.md`. Keep normal certificate and hostname validation enabled.
