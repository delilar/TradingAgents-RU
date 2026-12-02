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
