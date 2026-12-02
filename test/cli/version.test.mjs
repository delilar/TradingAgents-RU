// The command line as a user runs it, from the built dist/: its version, and its answer to an unknown option.
// Started as a black box, so that no model, key or network is involved.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../dist/cli/main.js", import.meta.url));
const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

// The CLI finds settings and the shared ~/.agents/skills in the home directory (os.homedir(): USERPROFILE on
// Windows, HOME elsewhere), so it runs in an empty one, whatever the machine running the tests has.
function run(...args) {
  const home = mkdtempSync(join(tmpdir(), "tradingagents-test-"));
  try {
    return spawnSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, USERPROFILE: home, HOME: home, TRADINGAGENTS_NO_UPDATE_CHECK: "1" },
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("--version prints the package version and exits 0", () => {
  const result = run("--version");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), version);
});

test("an unknown option exits 2 and prints the usage", () => {
  const result = run("--bogus-flag");
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Unknown option '--bogus-flag'/);
  assert.match(result.stderr, /Usage:/);
});
