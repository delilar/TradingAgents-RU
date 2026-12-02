# Tests

The tests run on Node's built-in runner (`node:test`) and need nothing beyond Node 22 itself. They exercise the
compiled code in `dist/`, imported or started as the command line, so `dist/` is built first:

```sh
npm test                                      # npm run build, then every test
npm run build && node --test "test/**/*.test.mjs" # the same, step by step
```

## Conventions

- A test is `test/**/*.test.mjs`: an ES module importing `test` from `node:test` and `assert` from
  `node:assert/strict`.
- It tests the compiled output in `dist/`, never `src/`: Node cannot run the TypeScript sources.
- It needs no API key, no network and no interactive terminal; what it needs it creates in a temporary directory.
- A test that starts the command line (`child_process.spawnSync(process.execPath, ["dist/cli/main.js", …])`) runs it
  with an isolated home directory: `USERPROFILE` (Windows) and `HOME` (other systems) set to an empty temporary
  folder, removed afterwards, and `TRADINGAGENTS_NO_UPDATE_CHECK=1`. The CLI reads the user's settings and the shared
  `~/.agents/skills` from there, and a developer's own files must not change the outcome.
  `test/cli/version.test.mjs` shows the pattern.
- `scripts/smoke.sh` (the executable from `npm run compile`, answering a stub model server) is run by CI, not by
  `npm test`: it needs Bun's compiled executable.

## MCP tests

`test/mcp/*.test.mjs` covers the MCP client core (`src/mcp`): the `mcpServers` configuration, one connection
(`connectMcp`) and the manager that starts every server (`createMcpManager`). The servers are
`test/mcp/helpers/mock-server.mjs`, a small MCP server on the official SDK with tools for every case (a text
answer, a calculation, structured content, a tool error, a slow one, a trading tool that refuses); the `MOCK_*`
variables of its environment select its failure modes (`MOCK_CRASH`, `MOCK_CLOSE_STDERR`, `MOCK_CRASH_ONCE=<file>`,
`MOCK_HTTP_PORT_FILE=<file>` for Streamable HTTP on a free port of 127.0.0.1). `test/mcp/mock-server.cmd` is
the same server behind a `.cmd` file, as `npx` servers are started on Windows.

`test/mcp/helpers/servers.mjs` builds a mock's configuration and finds the processes it left behind. Every mock
gets a unique marker in its command line: `node --test` runs the test files in parallel, and "mock-server" alone
would match the other files' servers. The processes are read with `listProcesses()` from
`test/windows/helpers/stub.mjs`, so these tests too need PowerShell and nothing else: no network, no key.

```sh
npm run build
node --test "test/mcp/*.test.mjs"
```
