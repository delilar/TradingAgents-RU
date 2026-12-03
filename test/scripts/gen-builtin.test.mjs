// The generator of src/agents/builtin.generated.ts, run with Bun as a developer runs it: the one test that
// needs Bun, since it runs a script over the TypeScript in src/, which Node cannot. Started as a black box:
// no model, key or network is involved, and what it changes it changes in a temporary directory, except for
// the file itself, which a run must leave exactly as it is.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SCRIPT = join(ROOT, "scripts", "gen-builtin.ts");
const FILE = join("src", "agents", "builtin.generated.ts");
// The bun package's install script puts its executable here, and `npm ci --ignore-scripts` skips that.
const BUN = join(ROOT, "node_modules", "bun", "bin", process.platform === "win32" ? "bun.exe" : "bun");
const NEEDS_BUN = { skip: existsSync(BUN) ? false : `${BUN} is not installed` };

function run(...args) {
  const result = spawnSync(BUN, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(result.error, undefined, result.error?.message);
  return result;
}

/** A temporary tree holding a copy of the specs and of the file, removed after the test. */
function copy(t) {
  const root = mkdtempSync(join(tmpdir(), "tradingagents-gen-builtin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(ROOT, "specs"), join(root, "specs"), { recursive: true });
  mkdirSync(join(root, FILE, ".."), { recursive: true });
  cpSync(join(ROOT, FILE), join(root, FILE));
  return root;
}

test("--check passes on the tree as committed", NEEDS_BUN, () => {
  const result = run("--check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /^src\/agents\/builtin\.generated\.ts is up to date \(\d+ agents, \d+ skills\)\n$/,
  );
});

test("a run on the tree as committed leaves the file as it is: git sees no change", NEEDS_BUN, () => {
  const beforeDiff = spawnSync("git", ["diff", "--stat", "--", FILE], { cwd: ROOT, encoding: "utf8" });
  assert.equal(beforeDiff.status, 0, beforeDiff.stderr);
  const before = readFileSync(join(ROOT, FILE));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /is up to date/);
  assert.deepEqual(readFileSync(join(ROOT, FILE)), before);
  const diff = spawnSync("git", ["diff", "--stat", "--", FILE], { cwd: ROOT, encoding: "utf8" });
  assert.equal(diff.status, 0, diff.stderr);
  assert.equal(diff.stdout, beforeDiff.stdout);
});

test(
  "--check fails on a spec the file does not reflect, and a run brings the file in line",
  NEEDS_BUN,
  (t) => {
    const root = copy(t);
    const committed = readFileSync(join(ROOT, FILE));
    appendFileSync(join(root, "specs", "skills", "thesis-review", "SKILL.md"), " An extra sentence.\n");
    const check = run("--check", "--root", root);
    assert.equal(check.status, 1);
    assert.equal(check.stdout, "");
    assert.match(check.stderr, /is not what specs\/ give; run: bun scripts\/gen-builtin\.ts --root /);
    assert.match(check.stderr, /^-\d+ {5}"body": "A view is tested best by someone/m);
    assert.match(check.stderr, /^\+\d+ .*cannot settle\.\\n An extra sentence\.",$/m);
    // Nothing was written: the file is the committed one still.
    assert.deepEqual(readFileSync(join(root, FILE)), committed);
    const write = run("--root", root);
    assert.equal(write.status, 0, write.stderr);
    assert.match(readFileSync(join(root, FILE), "utf8"), /\\n An extra sentence\./);
    assert.equal(run("--check", "--root", root).status, 0);
  },
);

test("a run writes the file where there is none, byte for byte as committed", NEEDS_BUN, (t) => {
  const root = copy(t);
  rmSync(join(root, FILE));
  assert.equal(run("--check", "--root", root).status, 1);
  const write = run("--root", root);
  assert.equal(write.status, 0, write.stderr);
  assert.match(write.stdout, /^wrote src\/agents\/builtin\.generated\.ts under /);
  assert.deepEqual(readFileSync(join(root, FILE)), readFileSync(join(ROOT, FILE)));
});

test(
  "a spec that cannot be used is an error naming its file and line, and nothing is written",
  NEEDS_BUN,
  (t) => {
    const root = copy(t);
    const committed = readFileSync(join(ROOT, FILE));
    const agents = join(root, "specs", "agents");
    cpSync(join(agents, "equity.md"), join(agents, "equity2.md"));
    const twice = run("--root", root);
    assert.equal(twice.status, 1);
    assert.equal(twice.stdout, "");
    assert.equal(
      twice.stderr,
      `specs/agents/equity2.md: its name "equity" is also specs/agents/equity.md's\n`,
    );
    rmSync(join(agents, "equity2.md"));
    writeFileSync(
      join(agents, "empty.md"),
      "---\nname: empty\nlabel: Empty Agent\ndescription: A description that is long enough for the parser.\ntier: quick\n---\n\n",
    );
    const empty = run("--root", root);
    assert.equal(empty.status, 1);
    assert.equal(empty.stderr, "specs/agents/empty.md: has no text after its settings\n");
    rmSync(join(agents, "empty.md"));
    writeFileSync(
      join(agents, "quant.md"),
      readFileSync(join(agents, "quant.md"), "utf8").replace("steps: 12", "steps: x"),
    );
    const steps = run("--root", root);
    assert.equal(steps.status, 1);
    assert.equal(steps.stderr, "specs/agents/quant.md: steps: a whole number\n");
    assert.deepEqual(readFileSync(join(root, FILE)), committed);
  },
);

test("an unknown option is a usage error", NEEDS_BUN, () => {
  const result = run("--bogus");
  assert.equal(result.status, 2);
  assert.match(result.stderr, /^usage: bun scripts\/gen-builtin\.ts \[--check\] \[--root <dir>\]\n/);
});
