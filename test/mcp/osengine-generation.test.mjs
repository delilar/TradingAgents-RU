import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bindOwnedNativeGuard } from "../../dist/integrations/osengine/arc-owned-guard.js";
import {
  analyzeGeneratedSource,
  generationInput,
  runGeneration,
  testGeneratedLogic,
} from "../../dist/integrations/osengine/generation.js";
import {
  generatedRobotSource,
  generatedSignals,
} from "../../dist/integrations/osengine/generation-template.js";

const hypothesis =
  "Buy a fixed small long position when the fast simple average crosses above the slow average and exit after reversal.";

test("generation keeps hypothesis text out of executable source and rejects arbitrary source input", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ta-generation-"));
  try {
    const root = join(dir, "osengine-runs");
    const a = await runGeneration({}, { hypothesis, model: "sma_cross", compile: false }, root);
    const b = await runGeneration(
      {},
      { hypothesis: `${hypothesis} public void Malicious() { }`, model: "sma_cross", compile: false },
      root,
    );
    assert.equal(a.id, b.id);
    const source = await readFile(a.source_file, "utf8");
    assert.equal(source.includes("Malicious"), false);
    assert.equal(analyzeGeneratedSource(source, a.class_name, "sma_cross").passed, true);
    assert.equal(
      analyzeGeneratedSource(`${source}\nSystem.IO.File.Delete("x");`, a.class_name, "sma_cross").passed,
      false,
    );
    await writeFile(a.source_file, "edited");
    await assert.rejects(runGeneration({}, { hypothesis, model: "sma_cross", compile: false }, root));
    assert.throws(() => generationInput.parse({ hypothesis, model: "sma_cross", csharp: "unsafe" }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("owned generation compiles through the guardian and restores only exact reviewed registration", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "arc-generation-owned-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "runs");
  const robots = join(dir, "Custom", "Robots");
  await mkdir(robots, { recursive: true });
  const env = {
    OSENGINE_BINARY_FILE: join(dir, "OsEngine.dll"),
    OSENGINE_DOTNET_EXE: join(dir, "never-spawn.exe"),
    OSENGINE_GENERATED_DIR: robots,
  };
  await writeFile(env.OSENGINE_BINARY_FILE, "TEST_ONLY engine");
  const input = { hypothesis, model: "sma_cross", compile: true, register: true };
  const release = bindOwnedNativeGuard(env, async () => {});
  await assert.rejects(runGeneration(env, input, root), /in-job compiler/);
  release();
  let compiles = 0;
  const unbind = bindOwnedNativeGuard(
    env,
    async () => {},
    () => {},
    async (args, cwd, childEnv, signal) => {
      compiles++;
      assert.equal(args[0], "build");
      assert.equal(childEnv.DOTNET_CLI_HOME, join(cwd, "sdk-home"));
      assert.equal(signal.aborted, false);
      return { code: 0, output: "TEST_ONLY compile receipt" };
    },
  );
  t.after(unbind);
  const first = await runGeneration(env, input, root);
  await unlink(first.registered_file);
  const restored = await runGeneration(env, input, root);
  assert.equal(restored.registered_file, first.registered_file);
  assert.equal(await readFile(first.registered_file, "utf8"), await readFile(first.source_file, "utf8"));
  await writeFile(first.registered_file, "fixture changed");
  await assert.rejects(runGeneration(env, input, root));
  assert.equal(await readFile(first.registered_file, "utf8"), "fixture changed");
  assert.equal(compiles, 3);
});

test("generation finds a bundled price-channel analogue before generating a new class", async () => {
  const result = await runGeneration({}, { hypothesis, model: "price_channel" }, "unused");
  assert.equal(result.status, "reuse_existing");
  assert.equal(result.selected_strategy, "BreakPriceChannel");
});

test("both supported robot models pass deterministic logic and temporal-prefix checks", () => {
  assert.equal(testGeneratedLogic("sma_cross").passed, true);
  assert.equal(testGeneratedLogic("price_channel").passed, true);
  const source = generatedRobotSource("TA_Gen_0123456789abcdef", "sma_cross");
  assert.match(source, /fast SMA period/);
  assert.match(source, /StartProgram.IsTester \|\| startProgram == StartProgram.IsOsOptimizer/);
  assert.throws(() => generatedRobotSource("UntrustedName", "sma_cross"));
  assert.throws(() => generatedSignals("sma_cross", [], 20, 10));
});
