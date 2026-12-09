// Offline check of the released Windows executable, invoked by smoke.sh.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createResourceFixture } from "../native/osengine/tests/resource-corpus-fixture.mjs";

const executable = resolve(process.argv[2]);
const root = await mkdtemp(join(tmpdir(), "arc-installed-"));
try {
  const source = join(root, "source"),
    bin = join(root, "bin");
  await mkdir(source);
  await createResourceFixture(source);
  await cp(source, bin, { recursive: true });
  await writeFile(join(root, "check.json"), JSON.stringify({ operation: "native-resource-check" }));
  const run = () =>
    spawnSync(executable, ["research", "check.json"], {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      timeout: 45000,
      env: {
        ...process.env,
        TRADINGAGENTS_HOME: root,
        OSENGINE_ARC_OWNED_PROFILE: root,
        OSENGINE_ARC_RESOURCE_BIN: source,
      },
    });
  const ready = run();
  assert.equal(ready.status, 0, ready.stderr || ready.error?.message);
  assert.deepEqual(JSON.parse(ready.stdout), { ready: true, scope: "RESOURCE_STRUCTURE_AND_SOURCE_HASHES" });
  const alor = join(bin, "Wiki", "alor_securities.md");
  await appendFile(alor, "\n");
  const conflict = run();
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Existing Alor native resource differs/);
  await unlink(alor);
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Alor native resource target not found/);
  console.log(
    "smoke: standalone Windows native-resource-check accepted the controlled corpus and refused changed and missing resources",
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
