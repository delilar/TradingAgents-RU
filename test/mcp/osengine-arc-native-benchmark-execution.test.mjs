import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  addHypothesis,
  arcFingerprint,
  assertNativeBenchmarkPlanRegistration,
  createBudgetGroup,
  createLinkedCampaign,
  planCampaign,
  runCampaign,
  sharedBudgetStatus,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  assertNativeBenchmarkScriptCatalog,
  buildNativeBenchmarkPassPlan,
  reconcileNativeBenchmarkObservation,
  reconcileNativeBenchmarkPrestartFailure,
} from "../../dist/integrations/osengine/arc-native-benchmark-execution.js";
import {
  benchmarkCandidates,
  benchmarkTasks,
} from "../../dist/integrations/osengine/arc-native-benchmark-protocol.js";
import { archiveExperiment } from "../../dist/integrations/osengine/experiment-store.js";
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

test("catalog gate requires native Script registrations and exact runtime copies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arc-native-catalog-"));
  try {
    const bin = join(dir, "bin"),
      source = join(dir, "reviewed"),
      runtime = join(bin, "Custom", "Robots");
    await mkdir(source, { recursive: true });
    await mkdir(runtime, { recursive: true });
    const strategies = [
      "IntersectionOfTwoEma",
      "CountertrendBollinger",
      "BreakMomentum",
      "BreakPriceChannel",
    ];
    await writeFile(
      join(bin, "BotsDescription.txt"),
      strategies.map((name) => name + "&description&Script&&Simple 1*&").join("\n"),
    );
    for (const name of strategies) await writeFile(join(source, name + ".cs"), name);
    await assert.rejects(assertNativeBenchmarkScriptCatalog(bin, source), /ENOENT/);
    for (const name of strategies) await writeFile(join(runtime, name + ".cs"), name);
    await assertNativeBenchmarkScriptCatalog(bin, source);
    await writeFile(join(runtime, strategies[0] + ".cs"), "wrong");
    await assert.rejects(assertNativeBenchmarkScriptCatalog(bin, source), /differs/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("uncertain missing-script archive and closed owned receipt settle zero then authorize one same-budget retry", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arc-native-prestart-")),
    runs = join(dir, "runs"),
    groupId = "benchmark-group";
  try {
    const engineHash = "a".repeat(64);
    const config = {
      name: "TEST_ONLY recovery",
      request: "Verify exact missing script failure archive",
      mode: "STRATEGY_DISCOVERY",
      market: "MOEX",
      instruments: ["SBER"],
      timeframes: ["Day"],
      protocol: {
        id: "TEST_ONLY",
        version: 1,
        discovery: { from: "2024-01-01", to: "2025-12-30" },
        development: { from: "2026-01-12", to: "2026-04-30" },
        holdout: null,
        data_source: "TEST_ONLY",
        dataset_version: "fixture",
        engine_version: "v1+sha256:" + engineHash,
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
        maxHypotheses: 3,
        maxExperimentRuns: 3,
        maxBacktestPasses: 3,
        maxIterations: 3,
        maxWallTimeHours: 1,
        maxHypothesisDepth: 0,
      },
      execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
    };
    await createBudgetGroup(runs, groupId, config.budget);
    const comparisonId = "b".repeat(64),
      campaign = await createLinkedCampaign(runs, groupId, "native-benchmark/" + comparisonId, config);
    const hypothesis = {
      title: "Reviewed candidate",
      family: "trend",
      mechanism: "Reviewed frozen native strategy",
      features: ["EMA"],
      entryRule: "cross above",
      exitRule: "cross below",
      falsification: "No benefit after costs",
      requiredData: ["Pinned data"],
      author: "TEST_ONLY",
      modelVersion: null,
      promptVersion: null,
      sources: [],
      evidence: "USER_HYPOTHESIS",
    };
    const h = await addHypothesis(runs, campaign.id, hypothesis);
    const f = fixture(),
      plan = {
        ...f.plan,
        hypothesisId: h.id,
        strategyVersion: "fixture",
        ticker: "SBER",
        timeframe: "Day",
        from: "2024-01-01",
        to: "2025-12-30",
        datasetVersion: "fixture",
        engineVersion: config.protocol.engine_version,
        parameters: { fast: 5, slow: 15 },
        execution: { comparison_id: comparisonId },
        commissionPercent: 0.05,
        slippageSteps: 1,
      };
    const db = new DatabaseSync(join(dir, "experiments.sqlite"));
    db.exec(
      "CREATE TABLE arc_native_benchmark_pass(campaign_id TEXT PRIMARY KEY,group_id TEXT,plan_hash TEXT,comparison_id TEXT)",
    );
    db.prepare("INSERT INTO arc_native_benchmark_pass VALUES(?,?,?,?)").run(
      campaign.id,
      groupId,
      arcFingerprint(plan),
      comparisonId,
    );
    db.close();
    const [job] = await planCampaign(runs, campaign.id, [plan]);
    const failed = join(runs, experimentId),
      reason = "wiki_robot_info: Robot 'IntersectionOfTwoEma' not found";
    await mkdir(failed, { recursive: true });
    await writeFile(
      join(failed, "failure.json"),
      JSON.stringify({ status: "failed", step: "wiki_robot_info", reason }),
    );
    await writeFile(
      join(failed, "submitted-request.json"),
      JSON.stringify({ strategy: plan.strategy, spec: plan.payload }),
    );
    await archiveExperiment(runs, experimentId);
    await runCampaign(runs, campaign.id, async () => {
      throw Error(`OsTester (wiki_robot_info): ${reason}. Check ${failed}`);
    });
    assert.equal((await sharedBudgetStatus(runs, groupId)).native.reservedPasses, 1);
    const receipt = join(dir, "closed.json");
    const closure = {
      version: 2,
      controllerId: groupId,
      attempt: "70f661cf-aa06-42d2-acd5-e7139f2b9a7f",
      mode: "IsTester",
      jobEmpty: true,
      dllSha256: engineHash,
      closedAt: new Date(Date.now() + 1000).toISOString(),
    };
    await writeFile(receipt, JSON.stringify({ ...closure, jobEmpty: false }));
    const permitReason = "Explicitly review missing script and authorize one same identity retry";
    await assert.rejects(
      reconcileNativeBenchmarkPrestartFailure(
        runs,
        groupId,
        campaign.id,
        job.id,
        experimentId,
        permitReason,
        receipt,
      ),
    );
    assert.equal((await sharedBudgetStatus(runs, groupId)).native.reservedPasses, 1);
    await writeFile(receipt, JSON.stringify(closure));
    const auth = await reconcileNativeBenchmarkPrestartFailure(
      runs,
      groupId,
      campaign.id,
      job.id,
      experimentId,
      permitReason,
      receipt,
    );
    assert.equal(auth.sourceJob, job.id);
    const usage = (await sharedBudgetStatus(runs, groupId)).native;
    assert.equal(usage.actualPasses, 0);
    assert.equal(usage.reservedPasses, 0);
    assert.equal(usage.actualInvocations, 0);
    const retry = await createLinkedCampaign(
      runs,
      groupId,
      "native-benchmark/" + comparisonId + "/retry",
      config,
    );
    const retryH = await addHypothesis(runs, retry.id, hypothesis),
      retryPlan = { ...plan, hypothesisId: retryH.id };
    const retryDb = new DatabaseSync(join(dir, "experiments.sqlite"));
    retryDb.exec(
      "CREATE TABLE arc_native_benchmark_retry(source_campaign_id TEXT,campaign_id TEXT,plan_hash TEXT,authorization_id TEXT)",
    );
    retryDb
      .prepare("INSERT INTO arc_native_benchmark_retry VALUES(?,?,?,?)")
      .run(campaign.id, retry.id, arcFingerprint(retryPlan), auth.authorizationId);
    retryDb.close();
    const [newJob] = await planCampaign(runs, retry.id, [retryPlan]);
    assert.equal(newJob.reused, false);
    await runCampaign(runs, retry.id, async () => ({
      actualPasses: 1,
      actualInvocations: 1,
      experimentId: "ta_" + "b".repeat(32),
      verdict: "NEEDS_MORE_TESTING",
    }));
    assert.equal((await sharedBudgetStatus(runs, groupId)).native.actualPasses, 1);
    await assert.rejects(
      reconcileNativeBenchmarkPrestartFailure(
        runs,
        groupId,
        campaign.id,
        job.id,
        experimentId,
        permitReason,
        receipt,
      ),
      /uncertain/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
