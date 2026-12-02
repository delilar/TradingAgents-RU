// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// The terminal UI (TZ 4.5). node:test gives these processes pipes for stdin and stdout, and under pipes
// the app exits 2 ("A session needs a terminal") before a session starts, so nothing of the TUI can run
// here. What can run without a terminal is checked: tui-pty.mjs, inside a real terminal or a PTY, with
// the input typed by the operator; the rendering itself is a manual checklist (README.md).

import { test } from "node:test";

const NEEDS_TERMINAL =
  "needs a real terminal: under node --test stdin and stdout are pipes and the app exits 2 with 'A session needs a terminal' (src/cli/main.tsx:125); run test/windows/tui-pty.mjs inside a terminal or PTY instead (test/windows/README.md)";

test("tui: a question typed in Cyrillic reaches the session and history intact", {
  skip: NEEDS_TERMINAL,
}, () => {});

test("tui: /exit leaves the app with exit code 0", { skip: NEEDS_TERMINAL }, () => {});

test("tui: Ctrl+C with text typed clears the line and keeps the app running", {
  skip: NEEDS_TERMINAL,
}, () => {});

test("tui: tables, colours and resize render correctly in Windows Terminal, PowerShell and VS Code", {
  skip: "cannot be checked from a program: rendering is judged by eye; see the manual checklist in test/windows/README.md",
}, () => {});
