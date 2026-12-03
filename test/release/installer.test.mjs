import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const shell =
  process.platform === "win32"
    ? ["C:/Program Files/Git/bin/bash.exe", "C:/Program Files/Git/usr/bin/bash.exe"].find(existsSync)
    : "/bin/sh";

test("installer rejects upstream defaults and normalized path escapes before any download", {
  skip: !shell,
}, () => {
  const prefix = "https://github.com/example-owner/ru-research/releases";
  const bad = [
    `${prefix}/download/../../../../TauricResearch/TradingAgents/releases/latest/download`,
    `${prefix}/download/%2e%2e/%2e%2e/elsewhere`,
    `${prefix}/download/v1.0.2/extra`,
    `${prefix}/download/v1.0.2?redirect=elsewhere`,
    `${prefix}/download/v1.0.2#fragment`,
    `${prefix}/download/v1.0.2%2f..`,
    "https://github.com/TauricResearch/TradingAgents/releases/latest/download",
  ];
  for (const release of bad) {
    const result = spawnSync(shell, ["scripts/install.sh"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
      env: {
        ...process.env,
        TRADINGAGENTS_RELEASE_REPOSITORY: "example-owner/ru-research",
        TRADINGAGENTS_RELEASE_URL: release,
      },
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, release);
    assert.match(result.stderr, /release URL must/, release);
    assert.doesNotMatch(result.stderr, /could not download/);
  }
  for (const repository of ["", "TauricResearch/TradingAgents", "tauricresearch/tradingagents"]) {
    const result = spawnSync(shell, ["scripts/install.sh"], {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env, TRADINGAGENTS_RELEASE_REPOSITORY: repository, TRADINGAGENTS_RELEASE_URL: "" },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /set TRADINGAGENTS_RELEASE_REPOSITORY|refuses the upstream/);
  }
});
