// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// Nothing may stay behind a run: no node or clip process with this run's paths in its command line,
// and no child of the CLI that outlived it (TZ 16.2, "hanging child processes").

import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, listProcesses, run, startStub, stranded, stubEnv } from "./helpers/stub.mjs";

test("processes: a headless run leaves no node or clip process behind", {
  skip:
    process.platform !== "win32"
      ? "Windows-only PowerShell process enumeration; MCP lifecycle process checks cover other platforms with ps"
      : false,
}, async (t) => {
  const fx = fixture();
  const stub = await startStub();
  t.after(async () => {
    await stub.close();
    fx.cleanup();
  });
  const env = stubEnv(fx, stub.port);
  const asked = await run(["-p", "Say the smoke answer."], { env, cwd: fx.cwd });
  assert.equal(asked.code, 0, asked.stderr);
  const listed = await run(["sessions"], { env, cwd: fx.cwd });
  assert.equal(listed.code, 0, listed.stderr);
  // A child that does not follow its parent at once shows within this second.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const left = stranded(await listProcesses(), { base: fx.base, pid: asked.pid });
  assert.deepEqual(left, []);
});

test("processes: a TUI session leaves no node or clip process behind", {
  skip: "needs a real terminal: under node:test stdin and stdout are pipes, so the app exits 2 (needsTerminal) before a session starts; checked by test/windows/tui-pty.mjs under a PTY",
}, () => {});
