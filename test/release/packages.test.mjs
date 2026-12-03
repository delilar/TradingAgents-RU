import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bun = join(root, "node_modules/bun/bin", process.platform === "win32" ? "bun.exe" : "bun");

test("release staging writes five platforms, Windows exe and configured launcher without upstream names", {
  skip: !existsSync(bun),
}, (t) => {
  const temp = mkdtempSync(join(tmpdir(), "ta-ru-release-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const from = join(temp, "from");
  mkdirSync(from);
  for (const name of ["darwin-x64", "darwin-arm64", "linux-x64", "linux-arm64", "windows-x64.exe"])
    writeFileSync(join(from, `tradingagents-${name}`), "fixture-executable");
  const out = join(temp, "out");
  const script = `import {stagePackages} from ${JSON.stringify(pathToFileURL(join(root, "scripts/npm-packages.ts")).href)}; stagePackages("1.0.2", ${JSON.stringify(from)}, ${JSON.stringify(out)}, {TRADINGAGENTS_RELEASE_REPOSITORY:"example-owner/ru-research",TRADINGAGENTS_NPM_PACKAGE:"@example-owner/tradingagents-ru"});`;
  const result = spawnSync(bun, ["--eval", script], { cwd: root, encoding: "utf8", timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(join(out, "tradingagents-win32-x64/bin/tradingagents.exe"), "utf8"),
    "fixture-executable",
  );
  const main = JSON.parse(readFileSync(join(out, "tradingagents/package.json"), "utf8"));
  assert.equal(main.name, "@example-owner/tradingagents-ru");
  assert.ok(main.os.includes("win32"));
  assert.equal(Object.keys(main.optionalDependencies).length, 5);
  const launcher = readFileSync(join(out, "tradingagents/bin/tradingagents.js"), "utf8");
  assert.match(launcher, /@example-owner\/tradingagents-ru/);
  assert.ok(!launcher.includes("@tauric"));
  const disabled = spawnSync(
    bun,
    [
      "--eval",
      `import {stagePackages} from ${JSON.stringify(pathToFileURL(join(root, "scripts/npm-packages.ts")).href)}; stagePackages("1.0.2", "unused", "unused", {});`,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.notEqual(disabled.status, 0);
  const runtime = spawnSync(
    bun,
    [
      "--eval",
      `import {lockedRuntime} from ${JSON.stringify(pathToFileURL(join(root, "scripts/runtime.ts")).href)}; import {readFileSync} from "node:fs"; console.log(lockedRuntime(JSON.parse(readFileSync("package-lock.json","utf8")),"bun-windows-x64").resolved);`,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(runtime.status, 0, runtime.stderr);
  assert.match(runtime.stdout, /bun-windows-x64/);
});
