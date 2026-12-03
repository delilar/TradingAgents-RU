# Windows tests

Black-box tests of the built CLI on Windows (`node dist/cli/main.js`), on Node's own test runner, with no
dependency added. They need no API key: a local stub server (the one `scripts/smoke.sh` starts, as a module in
`helpers/stub.mjs`) answers every question with "The smoke answer.". Each run gets a throwaway
`TRADINGAGENTS_HOME` and working directory whose names have spaces and Cyrillic, and an empty
`USERPROFILE`, because the app also reads the shared `~/.agents/skills`, and a non-empty one makes the stub
model fail on a full context.

```sh
npm run build
node --test "test/windows/**/*.test.mjs"
```

## What is automated

| File                     | Checks                                                                                                                                                                                                                          | TZ 16.2 item                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `paths.test.mjs`         | `-p` with a home and a cwd with spaces and Cyrillic: exit 0, the answer printed; the home gets exactly `sessions/<uuid>.jsonl`, the question typed in Cyrillic is in it intact; `sessions` lists it; a relative home is refused | file system, paths with spaces and Cyrillic |
| `config-compat.test.mjs` | an existing `config.json` with CRLF (and LF) line endings and an unknown field loads and drives the run; after `sync off` rewrote the file the unknown field is still there                                                     | existing configs must load                  |
| `cli.test.mjs`           | `--version` prints `1.0.1`; an unknown flag and a start without a terminal exit 2 with the reason on stderr; `-p --json` prints one JSON event per line, numbered without gaps, ending in `turn.completed`                      | CLI contract, exit codes                    |
| `processes.test.mjs`     | after a headless run no `node`/`clip` process mentions the run's directory in its command line, and no child of the CLI outlived it (processes read with `Get-CimInstance Win32_Process`)                                       | hanging child processes                     |
| `tui.test.mjs`           | skipped, with the reason: the TUI needs a real terminal                                                                                                                                                                         | TUI: see below                              |

## The TUI in a terminal

`node --test` gives its children pipes, and under pipes the app exits 2 before a session starts, so the TUI
is checked by `tui-pty.mjs`, which is not a `*.test.mjs`. Run it inside a terminal (or anything that gives the
process a PTY) and type what it prints:

```sh
node test/windows/tui-pty.mjs
```

Scenario A: type `Привет, мир`, Enter, wait for the answer, `/exit`, Enter. Scenario B: type `черновик`,
do not press Enter, press Ctrl+C (the line must clear, the app must stay), `/exit`, Enter. The script checks
the exit codes, the saved session and `history.jsonl`, that nothing was submitted in B, and that no process
is left behind; it exits 1 when anything is off. A PTY run on Windows 11 (ConPTY, 120 columns) passed every
check; the Cyrillic text arrived intact in the session and the history.

The stub explicitly names a generous context window to keep these tests focused on terminal behavior.
The engine now reduces its output reserve when a larger tool catalog fits the input window but would
otherwise leave insufficient output room; independent context-budget and default-window headless tests cover that case.

## Manual checklist

Rendering and keys cannot be judged by a program. In Windows Terminal, in PowerShell's own window (conhost)
and in VS Code's terminal, with `TRADINGAGENTS_HOME` pointing at a scratch directory:

- [ ] Start: the banner and the composer are drawn as boxes, no stray characters, no line wrapping at 80 and at 120 columns.
- [ ] Colours: the accent and the mode line are coloured; `NO_COLOR=1` removes them.
- [ ] Resize the window while a session is open: the frames follow, nothing is left over.
- [ ] Ask a question with a real key: the answer streams in, the spinner animates, tables and lists in Markdown are aligned.
- [ ] Type Russian text with the system IME, paste Russian text from the clipboard: both arrive intact (what reaches the session is checked by `tui-pty.mjs`; what is echoed is not).
- [ ] `/help`, `/new`, `/model`, Up/Down for the history, Ctrl+R for the search, Esc to stop an answer.
- [ ] Scroll: the terminal's own scrollbar and `PageUp`/`PageDown` reach earlier output.
- [ ] Ctrl+C with text typed clears the line; with the line empty it stops the answer, then leaves; Ctrl+D on an empty line leaves.
- [ ] After leaving, Task Manager and `Get-CimInstance Win32_Process` show no `node.exe` or `clip.exe` of the session.
