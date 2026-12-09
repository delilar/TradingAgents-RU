import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkedOptimizerPlan,
  reconcileOptimizerPasses,
  verifyArcExecutionIdentity,
} from "../../dist/integrations/osengine/arc-execution.js";

function job() {
  const fast = { start: 5, stop: 6, step: 1 },
    slow = { start: 20, stop: 20, step: 1 },
    phases = { iterations: 1, out_of_sample_percent: 30, last_in_sample: false },
    filters = { min_trades: 2 };
  return {
    id: "job_fixture",
    campaignId: "arc_fixture",
    plan: {
      kind: "optimization",
      strategy: "IntersectionOfTwoEma",
      strategyVersion: "sha256:unknown",
      ticker: "SBER",
      timeframe: "Day",
      from: "2021-01-01",
      to: "2022-12-31",
      commissionPercent: 0.05,
      slippageSteps: 1,
      estimatedPasses: 4,
      execution: { capital: 100000, source: "osdata", dataset_path: "unused", long_only: true },
      parameters: { fast, slow, phases, filters },
      payload: {
        ticker: "SBER",
        from: "2021-01-01",
        to: "2022-12-31",
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 1,
        fast,
        slow,
        phases,
        filters,
      },
    },
  };
}
test("ARC optimizer preflight freezes grid, costs, execution and actual full pass reservation", () => {
  const j = job();
  assert.equal(checkedOptimizerPlan(j).fast.stop, 6);
  assert.throws(() => checkedOptimizerPlan({ ...j, plan: { ...j.plan, estimatedPasses: 3 } }), /reservation/);
  assert.throws(
    () =>
      checkedOptimizerPlan({
        ...j,
        plan: { ...j.plan, payload: { ...j.plan.payload, commission_percent: 0 } },
      }),
    /mismatch/,
  );
  assert.throws(
    () =>
      checkedOptimizerPlan({
        ...j,
        plan: { ...j.plan, payload: { ...j.plan.payload, fast: { start: 4, stop: 6, step: 1 } } },
      }),
    /mismatch/,
  );
  assert.throws(() => checkedOptimizerPlan({ ...j, plan: { ...j.plan, timeframe: "Hour1" } }), /daily/);
});
test("ARC actual optimizer passes come from complete native report, including filtered forward count", () => {
  const spec = checkedOptimizerPlan(job());
  const phases = [
    { type: "InSample", time_start: "2021-01-01T00:00:00", time_end: "2022-05-01T00:00:00", days: 485 },
    { type: "OutOfSample", time_start: "2022-05-02T00:00:00", time_end: "2022-12-31T00:00:00", days: 244 },
  ];
  const row = (fast, trades) => ({
    parameters: [
      { name: "fast EMA1 period", value: fast },
      { name: "slow EMA2 period", value: 20 },
      { name: "Regime", value: "OnlyLong" },
      { name: "Volume", value: 1 },
    ],
    positions_count: trades,
    total_profit: 1,
    total_profit_percent: 0.1,
    max_draw_down: -1,
    profit_factor: 1.1,
    sharp_ratio: 0.2,
  });
  const raw = {
    is_partial: false,
    fazes_count: 2,
    reports_count: 3,
    fazes: [
      { ...phases[0], reports: [row(5, 3), row(6, 1)] },
      { ...phases[1], reports: [row(5, 2)] },
    ],
  };
  assert.equal(reconcileOptimizerPasses(raw, { phases }, spec), 3);
  assert.throws(() => reconcileOptimizerPasses({ ...raw, is_partial: true }, { phases }, spec));
  assert.throws(() => reconcileOptimizerPasses({ ...raw, reports_count: 4 }, { phases }, spec), /incomplete/);
  assert.throws(
    () =>
      reconcileOptimizerPasses(
        { ...raw, reports_count: 2, fazes: [raw.fazes[0], { ...phases[1], reports: [] }] },
        { phases },
        spec,
      ),
    /incomplete|every/,
  );
});
test("ARC pins dataset, source and engine bytes and rejects dataset escape before any engine request", async () => {
  const folder = await mkdtemp(join(tmpdir(), "arc-id-"));
  try {
    const data = join(folder, "Data"),
      scripts = join(folder, "Scripts");
    await mkdir(data);
    await mkdir(scripts);
    const file = join(data, "SBER.txt"),
      source = join(scripts, "IntersectionOfTwoEma.cs"),
      engine = join(folder, "OsEngine.dll");
    await writeFile(file, "native candle fixture");
    await writeFile(source, "reviewed fixture");
    await writeFile(engine, "engine fixture");
    const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
    const j = job();
    j.plan.datasetVersion = sha("native candle fixture");
    j.plan.strategyVersion = sha("reviewed fixture");
    j.plan.engineVersion = `2.0.2.0+${sha("engine fixture")}`;
    j.plan.execution.dataset_path = file;
    const env = {
      OSENGINE_TESTER_ISOLATED: "1",
      OSENGINE_LOCAL_DATA_DIR: data,
      OSENGINE_STRATEGY_DIR: scripts,
      OSENGINE_BINARY_FILE: engine,
    };
    await verifyArcExecutionIdentity(env, join(folder, "runs"), j);
    await writeFile(file, "changed");
    await assert.rejects(verifyArcExecutionIdentity(env, join(folder, "runs"), j), /dataset hash/);
    j.plan.execution.dataset_path = engine;
    await assert.rejects(verifyArcExecutionIdentity(env, join(folder, "runs"), j), /belong/);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
