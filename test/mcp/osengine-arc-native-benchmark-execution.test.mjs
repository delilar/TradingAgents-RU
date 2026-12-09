import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  arcFingerprint,
  assertNativeBenchmarkPlanRegistration,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  buildNativeBenchmarkPassPlan,
  reconcileNativeBenchmarkObservation,
} from "../../dist/integrations/osengine/arc-native-benchmark-execution.js";
import {
  benchmarkCandidates,
  benchmarkTasks,
} from "../../dist/integrations/osengine/arc-native-benchmark-protocol.js";
import { verifySingleRobotReport } from "../../dist/integrations/osengine/tester.js";

const experimentId = "ta_" + "a".repeat(32);
const candidate = {
  id: "c01",
  strategy: "IntersectionOfTwoEma",
  ticker: "SBER",
  timeframe: "Day",
  fast: 5,
  slow: 15,
};
function fixture() {
  const payload = {
    ticker: "SBER",
    timeframe: "Day",
    from: "2024-01-01",
    to: "2025-12-30",
    strategy: candidate.strategy,
    fast: 5,
    slow: 15,
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
    source: "osdata",
  };
  const plan = { kind: "screening", strategy: candidate.strategy, estimatedPasses: 1, payload };
  const stats = { profit_abs: 15, trades: 2, commission: 3, profit_factor: 3 };
  const report = {
    tester_settings: {
      start_portfolio: 100000,
      order_execution_type: "Intersection",
      slippage_to_simple_order: 1,
      slippage_to_stop_order: 1,
    },
    robots: [
      {
        name: experimentId,
        sources: [
          {
            security: "SBER",
            timeframe: "Day",
            portfolio: "GodMode",
            commission_type: "Percent",
            commission_value: 0.05,
          },
        ],
      },
    ],
    robot_results: [{ robot: experimentId, ...stats }],
    statistics_full: stats,
    positions: [
      { state: "Done", close_time: "2024-03-01T12:00:00", profit_abs: 20, volume: 1, commission: 2 },
      { state: "Done", close_time: "2024-03-05T12:00:00", profit_abs: -5, volume: 1, commission: 1 },
    ],
    cash_flows: [],
  };
  // Native displayed PF deliberately differs: comparator uses reconciled closed cash PnL.
  const journal = { net_profit: 15, deals_count: 2, commission: 3 };
  const metrics = verifySingleRobotReport(report, journal, experimentId, {
    capital: 100000,
    commission: 0.05,
    slippage: 1,
    security: "SBER",
    timeframe: "Day",
  });
  const equity = { status: "NOT_APPLICABLE", metrics_status: "PROVISIONAL" };
  const evidence = JSON.parse(
    JSON.stringify({
      report,
      journal,
      equity,
      request: { spec: payload, strategy: candidate.strategy, data: { name: "SBER" } },
      summary: {
        status: "completed",
        run: experimentId,
        strategy: candidate.strategy,
        tester: { regime: "Pause", progress_percent: 100 },
        metrics,
        independent_equity: equity,
      },
    }),
  );
  return { plan, evidence };
}
test("native benchmark archive reconciliation derives comparable cash PF, count and nonnegative drawdown", () => {
  const { plan, evidence } = fixture();
  const o = reconcileNativeBenchmarkObservation(
    { candidate, phase: "DISCOVERY" },
    plan,
    experimentId,
    evidence,
  );
  assert.equal(o.actualPasses, 1);
  assert.equal(o.comparable, true);
  assert.equal(o.metrics.net_profit, 15);
  assert.equal(o.metrics.closed_trades, 2);
  assert.equal(o.metrics.profit_factor, 4);
  assert(o.metrics.max_drawdown_percent > 0);
  assert.match(o.evidenceHash, /^sha256:[a-f0-9]{64}$/);
});
test("unreconciled money evidence remains ambiguous and cannot produce eligible metrics", () => {
  const { plan, evidence } = fixture();
  evidence.report.positions[0].profit_abs += 1;
  const o = reconcileNativeBenchmarkObservation(
    { candidate, phase: "DISCOVERY" },
    plan,
    experimentId,
    evidence,
  );
  assert.equal(o.comparable, false);
  assert.equal(o.actualPasses, 1);
  assert.deepEqual(Object.values(o.metrics), [null, null, null, null]);
});
test("archive mismatch rejects wrong costs, journal, summary and independent equity", () => {
  for (const mutate of [
    (e) => e.request.spec.slippage_steps++,
    (e) => e.journal.net_profit++,
    (e) => e.summary.tester.progress_percent--,
    (e) => (e.summary.independent_equity.status = "COMPUTED"),
  ]) {
    const { plan, evidence } = fixture();
    mutate(evidence);
    assert.throws(() =>
      reconcileNativeBenchmarkObservation({ candidate, phase: "DISCOVERY" }, plan, experimentId, evidence),
    );
  }
});
test("development backtest is prohibited unless exact one-pass, nonfinal benchmark registration exists", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE arc_budget_member(campaign_id TEXT,group_id TEXT,logical_key TEXT,role TEXT)");
    const plan = {
      kind: "development_backtest",
      estimatedPasses: 1,
      execution: { comparison_id: "a".repeat(64) },
    };
    assert.throws(() => assertNativeBenchmarkPlanRegistration(db, "c", plan), /registered/);
    db.prepare("INSERT INTO arc_budget_member VALUES(?,?,?,?)").run(
      "c",
      "g",
      "native-benchmark/id",
      "research",
    );
    assert.throws(() => assertNativeBenchmarkPlanRegistration(db, "c", plan), /registered/);
    db.exec(
      "CREATE TABLE arc_native_benchmark_pass(campaign_id TEXT,group_id TEXT,plan_hash TEXT,comparison_id TEXT)",
    );
    db.prepare("INSERT INTO arc_native_benchmark_pass VALUES(?,?,?,?)").run(
      "c",
      "g",
      arcFingerprint(plan),
      plan.execution.comparison_id,
    );
    assert.doesNotThrow(() => assertNativeBenchmarkPlanRegistration(db, "c", plan));
    assert.throws(
      () => assertNativeBenchmarkPlanRegistration(db, "c", { ...plan, estimatedPasses: 3 }),
      /registered/,
    );
    assert.throws(
      () =>
        assertNativeBenchmarkPlanRegistration(db, "c", {
          ...plan,
          execution: { ...plan.execution, final_cohort: "holdout" },
        }),
      /registered/,
    );
  } finally {
    db.close();
  }
});

test("fixed candidate screening and three exact stressed development plans each reserve one physical pass", () => {
  const task = benchmarkTasks[0];
  const interval = (value) => ({ from: value.from, to: value.to });
  const config = {
    name: "Frozen paired tasks",
    request: "Compare native development candidates",
    mode: "STRATEGY_DISCOVERY",
    market: "MOEX",
    instruments: [task.ticker],
    timeframes: ["Day"],
    protocol: {
      id: "fixture",
      version: 1,
      discovery: interval(task.discovery),
      development: interval(task.development),
      holdout: null,
      data_source: "Pinned local OsData TQBR",
      dataset_version: "collection",
      engine_version: "v1+sha256:" + "a".repeat(64),
      dataset_pins: [task.discovery, task.development].map((w) => ({
        ...interval(w),
        ticker: task.ticker,
        timeframe: "Day",
        dataset_version: w.datasetVersion,
      })),
      commission_percent: 0.05,
      slippage_steps: 1,
      benchmark: "cash",
      min_closed_trades: 50,
      max_drawdown_percent: 10,
      min_profit_factor: 1.2,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxBacktestPasses: 480,
      maxHypotheses: 480,
      maxExperimentRuns: 480,
      maxIterations: 480,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 0,
      maxApiCost: 0,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
  const input = {
    task,
    candidate: benchmarkCandidates(task)[0],
    arm: "GRID",
    config,
    strategyVersion: "sha256:" + "b".repeat(64),
    discoveryDatasetPath: resolve("discovery-fixture"),
    developmentDatasetPath: resolve("development-fixture"),
    capital: 100000,
    commissionStressMultiplier: 2,
    extraSlippageSteps: 3,
  };
  const phases = ["DISCOVERY", "DEVELOPMENT_BASE", "DEVELOPMENT_COMMISSION", "DEVELOPMENT_SLIPPAGE"];
  const plans = phases.map((phase) => buildNativeBenchmarkPassPlan({ ...input, phase }, "group"));
  assert.deepEqual(
    plans.map((p) => p.plan.kind),
    ["screening", "development_backtest", "development_backtest", "development_backtest"],
  );
  assert.deepEqual(
    plans.map((p) => p.plan.estimatedPasses),
    [1, 1, 1, 1],
  );
  assert.deepEqual(
    plans.map((p) => p.plan.commissionPercent),
    [0.05, 0.05, 0.1, 0.05],
  );
  assert.deepEqual(
    plans.map((p) => p.plan.slippageSteps),
    [1, 1, 1, 4],
  );
  assert.deepEqual(
    plans.map((p) => p.child.protocol.commission_percent),
    [0.05, 0.05, 0.1, 0.05],
  );
  assert.equal(new Set(plans.map((p) => p.comparisonId)).size, 4);
  assert.notEqual(
    plans[0].comparisonId,
    buildNativeBenchmarkPassPlan({ ...input, arm: "RANDOM", phase: "DISCOVERY" }, "group").comparisonId,
  );
  assert.throws(
    () => buildNativeBenchmarkPassPlan({ ...input, phase: "DISCOVERY", capital: 1 }, "group"),
    /frozen/,
  );
});
