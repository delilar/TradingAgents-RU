// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { fixture, ROOT } from "./helpers/stub.mjs";

const launcher = join(ROOT, "scripts", "run.ps1");
const windows = process.platform === "win32";

function runScript(args, f) {
  return spawnSync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher, ...args],
    {
      cwd: f.cwd,
      env: {
        ...process.env,
        USERPROFILE: f.userProfile,
        TRADINGAGENTS_HOME: f.home,
        TRADINGAGENTS_SYNC: "off",
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
}

test("PowerShell launcher resolves the checkout from a Cyrillic working directory and forwards --version", {
  skip: !windows,
}, () => {
  const f = fixture("ta-ps-launch-");
  try {
    const result = runScript(["--version"], f);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^1\.0\.1\s*$/);
  } finally {
    f.cleanup();
  }
});

test("PowerShell launcher preserves a failing CLI exit code", { skip: !windows }, () => {
  const f = fixture("ta-ps-exit-");
  try {
    const result = runScript(["--unknown-launcher-test-option"], f);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /unknown|unrecognized/i);
  } finally {
    f.cleanup();
  }
});
