import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runCalibration } from "./helpers/arc6-calibration-d1.mjs";

test("ARC-6 D1 reproduces the frozen 2,000 TEST_ONLY decisions and checks the preregistered bounds", async () => {
  const evidence = JSON.parse(
    await readFile(
      new URL("../../docs/evidence/arc6-statistical-calibration-d1.json", import.meta.url),
      "utf8",
    ),
  );
  const result = runCalibration();
  assert.deepEqual(result, evidence);
  assert.equal(result.rows.length, 10);
  const rows = new Map(result.rows.map((row) => [row.scenario, row]));
  for (const row of rows.values()) {
    assert.equal(
      Object.values(row.status).reduce((a, b) => a + b),
      200,
    );
    assert.equal(row.certificate_eligible, 0);
    assert.equal(row.computed.bootstrap, 200);
    assert.equal(row.status.INVALID_EXPERIMENT, 0);
  }
  for (const name of ["null-iid", "null-grid"]) {
    assert.ok(rows.get(name).false_accept.wilson95[1] <= 0.1);
    assert.equal(rows.get(name).abstentions, 0);
  }
  assert.ok(rows.get("edge-strong").acceptance.rate >= 0.5);
  for (const name of ["edge-ar", "regime-reversal", "null-correlated-grid"]) {
    assert.equal(rows.get(name).status.INSUFFICIENT_DATA, 200);
    assert.equal(rows.get(name).computed.dsr, 0);
  }
  assert.equal(rows.get("edge-ar").computed.psr, 0);
  assert.equal(rows.get("regime-reversal").computed.psr, 0);
  assert.equal(rows.get("regime-reversal").stationary_mean_in_interval, null);
  assert.equal(rows.get("null-correlated-grid").computed.pbo, 200);
  for (const name of ["edge-high-cost", "edge-fragile-neighbours"]) {
    assert.equal(rows.get(name).new_accepts_vs_paired_base, 0);
    assert.deepEqual(rows.get(name).mean_return_by_half, rows.get("edge-strong").mean_return_by_half);
  }
});
