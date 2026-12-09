import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { misuseOf, parse } from "../../dist/cli/args.js";
import { arcTools } from "../../dist/integrations/osengine/arc-chat.js";
import { arcCommandInput, runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import {
  addHypothesis,
  campaignStatus,
  createCampaign,
  planCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  buildCostSizingPlans,
  COST_SIZING_COMPARISON_VERSION,
} from "../../dist/integrations/osengine/arc-cost-sizing.js";
import {
  planCostSizingWorkflow,
  runCostSizingWorkflow,
} from "../../dist/integrations/osengine/cost-sizing-workflow.js";
import {
  CONSERVATIVE_FRICTION_VERSION,
  VERIFIED_CANDLE_ENGINE_SHA256,
} from "../../dist/integrations/osengine/execution-model.js";

const limits = {
  exchange_lot_shares: 10,
  max_position_value: 30000,
  max_aggregate_exposure: 50000,
  max_volume_fraction: 0.001,
  commission_fraction: 0.0005,
  slippage_steps: 0,
  tick_size: 0.01,
  fixed_order_fee: 0,
};
const nativeModel = { version: "osengine-candle-native-v1", order_type: "Limit", native_slippage_steps: 0 };
function workflow() {
  return {
    pool: {
      version: COST_SIZING_COMPARISON_VERSION,
      strategy: "TA_Gen_0123456789abcdef",
      strategyVersion: "sha256:" + "1".repeat(64),
      ticker: "SBER",
      timeframe: "Day",
      from: "2023-01-09",
      to: "2023-12-29",
      datasetVersion: "sha256:" + "2".repeat(64),
      engineVersion: "2.0.2.0+sha256:" + VERIFIED_CANDLE_ENGINE_SHA256,
      datasetPath: "C:/TEST_ONLY/SBER.txt",
      capital: 100000,
      commissionPercent: 0.05,
      nativeSlippageSteps: 0,
      parameters: { fast: 8, slow: 26 },
      sizing_limits: { ...limits },
      basePayload: {
        ticker: "SBER",
        from: "2023-01-09",
        to: "2023-12-29",
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 0,
        fast: 8,
        slow: 26,
        execution_model: nativeModel,
      },
      sizing: [
        {
          id: "fixed100",
          version: "position-sizing-v1",
          model: { mode: "fixed_volume", target_shares: 100 },
        },
        {
          id: "capital10pct",
          version: "position-sizing-v1",
          model: { mode: "capital_percent", capital_fraction: 0.1 },
        },
      ],
      costs: [
        { id: "native", version: "native-actual-fills-v1", targetSteps: 0 },
        { id: "conservative3", version: CONSERVATIVE_FRICTION_VERSION, targetSteps: 3 },
      ],
      reuse: "N_PHYSICAL_RUNS_2N_FIXED_FILL_ANALYSIS_CELLS",
      classification: "DEVELOPMENT_RESEARCH_NOT_SEALED_HOLDOUT",
    },
    hypothesis: {
      title: "TEST_ONLY workflow guards",
      family: "trend",
      mechanism: "Control sizing while retaining the same causal signals",
      features: ["SMA"],
      entryRule: "Completed crossover",
      exitRule: "Completed reverse crossover",
      falsification: "No consistent advantage after execution costs",
      requiredData: ["OHLCV"],
      author: "TEST_ONLY",
      modelVersion: null,
      promptVersion: null,
      sources: [],
      evidence: "USER_HYPOTHESIS",
    },
  };
}
function config(input) {
  const p = input.pool;
  return {
    name: "TEST_ONLY comparison guard",
    request: "Check immutable comparison lifecycle without any native execution",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: [p.ticker],
    timeframes: [p.timeframe],
    protocol: {
      id: "TEST_ONLY_COMPARISON",
      version: 1,
      discovery: { from: p.from, to: p.to },
      development: { from: "2024-01-09", to: "2024-05-31" },
      holdout: null,
      data_source: "TEST_ONLY",
      dataset_version: p.datasetVersion,
      engine_version: p.engineVersion,
      commission_percent: p.commissionPercent,
      slippage_steps: p.nativeSlippageSteps,
      benchmark: "cash",
      min_closed_trades: 50,
      max_drawdown_percent: 20,
      min_profit_factor: 1.2,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: 1,
      maxExperimentRuns: 2,
      maxBacktestPasses: 2,
      maxIterations: 4,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 0,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-comparison-guard-"));
  try {
    await fn(join(folder, "osengine-runs"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
async function queued(runs) {
  const input = workflow(),
    c = await createCampaign(runs, config(input)),
    h = await addHypothesis(runs, c.id, input.hypothesis);
  const prepared = buildCostSizingPlans(input.pool, h.id, (s) => ({
    ...input.pool.basePayload,
    position_sizing: { schema_version: 1, model: s.model, limits: input.pool.sizing_limits },
  }));
  await planCampaign(runs, c.id, prepared.plans);
  return { input, id: c.id };
}

test("comparison tools and JSON CLI commands route through reviewed ARC operations", async () => {
  const offered = arcTools({}, "C:/TEST_ONLY/not-used").map((tool) => tool.name);
  for (const operation of ["comparison-plan", "comparison-run"]) {
    assert.ok(offered.includes(`research_${operation.replaceAll("-", "_")}_campaign`));
    assert.equal(arcCommandInput.parse({ operation, campaign: "TEST_ONLY" }).operation, operation);
    await assert.rejects(runArcCommand({}, "C:/TEST_ONLY/not-used", { operation }), /Campaign id required/);
  }
  const args = parse(["research", "command.json"]);
  assert.deepEqual(args.positionals, ["research", "command.json"]);
  assert.equal(misuseOf("research", ["command.json"], args.values), undefined);
  assert.ok(misuseOf("research", ["command.json", "extra"], args.values));
});

test("comparison planning rejects missing repricing budget before touching native preflight", () =>
  fixture(async (runs) => {
    const input = workflow(),
      cfg = config(input);
    cfg.budget.maxIterations = 3;
    const c = await createCampaign(runs, cfg);
    await assert.rejects(
      planCostSizingWorkflow({}, runs, c.id, input),
      /Budget must cover native runs and separately declared deterministic repricings/,
    );
    const after = await campaignStatus(runs, c.id);
    assert.equal(after.state, "DRAFT");
    assert.equal(after.jobs.length, 0);
    assert.equal(after.hypotheses.length, 0);
  }));

test("immutable comparison rejects changed pool or hypothesis before injected executor can run", () =>
  fixture(async (runs) => {
    const { input, id } = await queued(runs);
    let calls = 0;
    const execute = async () => {
      calls++;
      throw Error("Must not execute");
    };
    const changed = structuredClone(input);
    changed.pool.capital += 1;
    await assert.rejects(runCostSizingWorkflow({}, runs, id, changed, execute), /immutable planned pool/);
    const other = structuredClone(input);
    other.hypothesis.title += " changed";
    await assert.rejects(runCostSizingWorkflow({}, runs, id, other, execute), /hypothesis is immutable/);
    assert.equal(calls, 0);
    assert.equal((await campaignStatus(runs, id)).state, "READY");
  }));

test("generic campaign routes cannot bypass an immutable comparison controller", () =>
  fixture(async (runs) => {
    const { id } = await queued(runs);
    for (const operation of [
      "hypothesis",
      "plan",
      "start",
      "resume",
      "loop-plan",
      "loop-run",
      "staged-plan",
      "staged-run",
    ])
      await assert.rejects(
        runArcCommand({}, runs, { operation, campaign: id }),
        /immutable cost\/sizing comparison/,
      );
    assert.equal((await campaignStatus(runs, id)).state, "READY");
  }));

test("uncertain native completion retains reservation and comparison-run never repeats it", () =>
  fixture(async (runs) => {
    const { input, id } = await queued(runs);
    let calls = 0;
    const execute = async () => {
      calls++;
      throw Error("TEST_ONLY ambiguous external completion");
    };
    const first = await runCostSizingWorkflow({}, runs, id, input, execute);
    assert.equal(first.state, "PAUSED");
    assert.equal(calls, 1);
    const paused = await campaignStatus(runs, id);
    assert.equal(paused.jobs[0].state, "UNCERTAIN");
    assert.equal(paused.jobs[1].state, "QUEUED");
    assert.equal(paused.budget.reservedPasses, 1);
    const second = await runCostSizingWorkflow({}, runs, id, input, execute);
    assert.equal(second.reason, "RECONCILIATION_REQUIRED");
    assert.equal(calls, 1);
    assert.equal((await campaignStatus(runs, id)).budget.reservedPasses, 1);
  }));
