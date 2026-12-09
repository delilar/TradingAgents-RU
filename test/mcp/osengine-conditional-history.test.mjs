// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const evidence = new URL("../../docs/evidence/", import.meta.url);
const comparison = async (version) =>
  JSON.parse(await readFile(new URL(`conditional-${version}-historical-comparison.json`, evidence), "utf8"));

test("all 15 legacy exits have reachable v2 references, separately accounting for stress costs", async () => {
  const report = await comparison("v2");
  assert.equal(report.permits_admission, false);
  for (const [role, run] of Object.entries(report.comparisons)) {
    const tickCost = role === "baseline" ? 0 : 0.03;
    assert.equal(run.counts.MATCHED, 150);
    assert.equal(run.previous_outside_cases.length, 15);
    assert.equal(run.v2.trace_summary.matched_conditional_executions, 75);
    assert.deepEqual(run.v2.trace_summary.issues, []);
    for (const entry of run.previous_outside_cases) {
      const { old, new: actual } = entry.comparison;
      assert.ok(old.price < old.candle.low);
      assert.equal(actual.side, "Sell");
      const reference = actual.price + tickCost;
      assert.ok(reference >= actual.candle.low - 1e-8 && reference <= actual.candle.high + 1e-8);
      assert.equal(actual.execution_time_native, old.execution_time_native);
      assert.equal(actual.shares, old.shares);
    }
    assert.equal(run.v2.terminal.shares, 0);
    assert.ok(Math.abs(run.v2.terminal.equity - 100000 - run.v2.totals.native_statistics.profit_abs) < 1e-6);
  }
});

test("an expired daily entry never becomes a fictitious v2.1 fill, position or commission", async () => {
  const report = await comparison("v21");
  assert.equal(report.permits_admission, false);
  for (const run of Object.values(report.comparisons)) {
    assert.equal(run.counts.OLD_ONLY, 150);
    assert.equal(run.counts.NEW_ONLY, 0);
    assert.equal(run.v2.totals.order_count, 77);
    assert.equal(run.v2.totals.fill_count, 0);
    assert.equal(run.v2.totals.fees, 0);
    assert.equal(run.v2.terminal.equity, 100000);
    assert.equal(run.previous_outside_cases.length, 15);
    assert.ok(run.previous_outside_cases.every((entry) => entry.new_close_events_same_date.length === 0));
  }
});
