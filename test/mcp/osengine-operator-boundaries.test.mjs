import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { arcTools } from "../../dist/integrations/osengine/arc-chat.js";
import { arcCommandInput, runArcCommand } from "../../dist/integrations/osengine/arc-command.js";

test("event research, topology and signed final evidence use explicit operator routes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-operator-boundary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "osengine-runs");
  const names = new Set(arcTools({}, runs).map((tool) => tool.name));
  for (const operation of [
    "event-plan",
    "event-run",
    "generation-topology-check",
    "final-v4-preparation",
    "final-v4-market-proof",
  ]) {
    assert.equal(arcCommandInput.parse({ operation }).operation, operation);
    assert.ok(!names.has(`research_${operation.replaceAll("-", "_")}_campaign`));
  }
  await assert.rejects(
    runArcCommand({}, runs, { operation: "final-v4-preparation" }),
    /Campaign id required/,
  );
  await assert.rejects(
    runArcCommand({}, runs, { operation: "final-v4-market-proof" }),
    /Campaign id required/,
  );
  await assert.rejects(runArcCommand({}, runs, { operation: "generation-topology-check", input: {} }));
  await assert.rejects(runArcCommand({}, runs, { operation: "event-plan", input: { arbitrary: true } }));
});
