import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import {
  campaignStatus,
  createCampaign,
  transitionCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  estimateStagedPasses,
  hasStagedResearch,
  prepareStagedResearch,
  resolveStagedCandidate,
  runStagedResearch,
} from "../../dist/integrations/osengine/arc-staged.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";

const optRun = `opt_${"a".repeat(32)}`,
  valRun = `val_${"b".repeat(32)}`,
  trainingHash = `sha256:${"1".repeat(64)}`,
  devHash = `sha256:${"2".repeat(64)}`;
const hypothesis = {
  title: "TEST_ONLY trend hypothesis",
  family: "trend",
  mechanism: "Persistence may survive transaction costs",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "Net returns fail independently after modeled costs",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
};
const execution = {
  capital: 100000,
  source: "osdata",
  dataset_path: "C:\\TEST_ONLY\\native.txt",
  long_only: true,
};
test("user commands cannot bypass staged dependencies while status and cancellation remain available", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    await prepareStagedResearch(runs, c.id, workflow());
    for (const operation of ["hypothesis", "plan", "start", "resume", "loop-plan", "loop-run"])
      await assert.rejects(
        runArcCommand({}, runs, { operation, campaign: c.id, input: [] }),
        /belongs to the staged workflow/,
      );
    const status = await runArcCommand({}, runs, { operation: "status", campaign: c.id });
    assert.equal(status.state, "DRAFT");
    assert.equal(status.jobs.length, 0);
    const cancelled = await runArcCommand({}, runs, { operation: "cancel", campaign: c.id });
    assert.equal(cancelled.state, "CANCELLED");
  }));
function workflow() {
  const payload = {
    ticker: "SBER",
    from: "2021-01-01",
    to: "2022-12-31",
    fast: { start: 10, stop: 11, step: 1 },
    slow: { start: 30, stop: 30, step: 1 },
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
    phases: { iterations: 1, out_of_sample_percent: 30, last_in_sample: false },
    filters: { min_trades: 1 },
  };
  const optimization = {
    kind: "optimization",
    strategy: "IntersectionOfTwoEma",
    strategyVersion: "TEST_ONLY",
    ticker: "SBER",
    timeframe: "Day",
    from: payload.from,
    to: payload.to,
    datasetVersion: trainingHash,
    engineVersion: "TEST_ONLY",
    parameters: { fast: payload.fast, slow: payload.slow, phases: payload.phases, filters: payload.filters },
    execution,
    commissionPercent: 0.05,
    slippageSteps: 1,
    estimatedPasses: 4,
    payload,
  };
  const { parameters: _params, payload: _payload, ...rest } = optimization;
  return {
    hypothesis,
    optimization,
    validation: {
      ...rest,
      kind: "validation",
      from: "2023-01-01",
      to: "2023-12-31",
      datasetVersion: devHash,
      estimatedPasses: 3,
      criteria: {
        min_trades: 50,
        max_drawdown_percent: 20,
        commission_stress_multiplier: 2,
        extra_slippage_steps: 1,
      },
    },
  };
}
function config() {
  return {
    name: "TEST_ONLY staged cycle",
    request: "Verify preregistered optimization and development validation",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "TEST_ONLY",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: null,
      data_source: "TEST_ONLY",
      dataset_version: "frozen-collection",
      dataset_pins: [
        {
          ticker: "SBER",
          timeframe: "Day",
          from: "2021-01-01",
          to: "2022-12-31",
          dataset_version: trainingHash,
        },
        { ticker: "SBER", timeframe: "Day", from: "2023-01-01", to: "2023-12-31", dataset_version: devHash },
      ],
      engine_version: "TEST_ONLY",
      commission_percent: 0.05,
      slippage_steps: 1,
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
      maxExperimentRuns: 4,
      maxBacktestPasses: 7,
      maxIterations: 2,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 0,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-staged-")),
    runs = join(folder, "runs");
  try {
    await fn(runs);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
function seedArchive(runs, none = false) {
  const w = workflow(),
    phases = [
      { type: "InSample", time_start: "2021-01-01T00:00:00", time_end: "2022-05-01T00:00:00", days: 485 },
      { type: "OutOfSample", time_start: "2022-05-02T00:00:00", time_end: "2022-12-31T00:00:00", days: 244 },
    ];
  const row = (fast, profit) => ({
    parameters: [
      { name: "fast EMA1 period", value: fast },
      { name: "slow EMA2 period", value: 30 },
      { name: "Regime", value: "OnlyLong" },
      { name: "Volume", value: 1 },
    ],
    positions_count: none ? 0 : 3,
    total_profit: profit,
    total_profit_percent: profit / 1000,
    max_draw_down: -1,
    profit_factor: profit > 0 ? 2 : 0.8,
    sharp_ratio: 0.1,
  });
  const reports = [row(10, 4), row(11, 10)],
    raw = {
      is_partial: false,
      fazes_count: 2,
      reports_count: none ? 2 : 4,
      fazes: [
        { ...phases[0], reports },
        { ...phases[1], reports: none ? [] : reports },
      ],
    };
  const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
  db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    optRun,
    "optimization",
    "completed",
    new Date().toISOString(),
    "SBER",
    "MOEX",
    null,
    null,
    null,
    null,
    "2021-01-01",
    "2022-12-31",
    "Day",
    "{}",
    "{}",
    null,
    null,
  );
  for (const [name, value] of Object.entries({
    "request.json": w.optimization.payload,
    "summary.json": { status: "completed", run: optRun },
    "optimizer-config.json": { phases },
    "osoptimizer-report.json": raw,
  })) {
    const body = JSON.stringify(value);
    db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
      optRun,
      name,
      createHash("sha256").update(body).digest("hex"),
      body,
    );
  }
  db.close();
}

test("staged workflow preregisters full budget, freezes native winner and dispatches three development stresses", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      seen = [];
    assert.deepEqual(estimateStagedPasses(workflow()), {
      optimization: 4,
      validation: 3,
      total: 7,
      nativeInvocations: 4,
      compoundJobs: 2,
    });
    const done = await runStagedResearch(
      runs,
      c.id,
      workflow(),
      async (job) => {
        seen.push(job);
        return job.plan.kind === "optimization"
          ? { experimentId: optRun, actualPasses: 4, verdict: "NEEDS_MORE_TESTING" }
          : { experimentId: valRun, actualPasses: 3, verdict: "REJECT" };
      },
      async () => ({ fast: 11, slow: 30 }),
    );
    assert.equal(seen.length, 2);
    assert.equal(seen[1].plan.payload.calibration_run, optRun);
    assert.equal(seen[1].plan.parameters.fast, 11);
    assert.equal(seen[1].plan.payload.min_trades, 50);
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(done.campaign.budget.actualPasses, 7);
    assert.equal(done.staged.status, "COMPLETED");
    assert.equal(done.staged.actualNativeInvocations, 4);
    const replay = await runStagedResearch(runs, c.id, workflow(), async () => {
      throw Error("No repeat");
    });
    assert.equal(replay.campaign.jobs.length, 2);
  }));
test("generated staged controller budgets the reviewed optimizer and all validation scenarios without granting ACCEPT", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    const w = workflow(),
      generatedId = `gen_${"a".repeat(16)}`,
      name = `TA_Gen_${"a".repeat(16)}`;
    w.optimization.strategy = name;
    w.optimization.payload.generated_id = generatedId;
    w.validation.strategy = name;
    const seen = [];
    const done = await runStagedResearch(
      runs,
      c.id,
      w,
      async (job) => {
        seen.push(job);
        return job.plan.kind === "optimization"
          ? { experimentId: optRun, actualPasses: 4, actualInvocations: 1, verdict: "NEEDS_MORE_TESTING" }
          : { experimentId: valRun, actualPasses: 3, actualInvocations: 3, verdict: "REJECT" };
      },
      async () => ({ fast: 11, slow: 30 }),
    );
    assert.equal(seen[0].plan.payload.generated_id, generatedId);
    assert.equal(seen[1].plan.payload.calibration_run, optRun);
    assert.equal(seen[1].plan.strategy, name);
    assert.equal(done.campaign.budget.actualInvocations, 4);
    assert.equal(done.campaign.budget.actualPasses, 7);
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(done.staged.outcome, "NO_ACCEPTED_CANDIDATES");
  }));

test("staged immutable blueprint refuses underbudget and weaker final policy before first job", () =>
  fixture(async (runs) => {
    const low = config();
    low.budget.maxBacktestPasses = 6;
    const c = await createCampaign(runs, low);
    await assert.rejects(prepareStagedResearch(runs, c.id, workflow()), /budget/);
    const fewer = config();
    fewer.budget.maxExperimentRuns = 3;
    const fewCampaign = await createCampaign(runs, fewer);
    await assert.rejects(prepareStagedResearch(runs, fewCampaign.id, workflow()), /budget/);
    const c2 = await createCampaign(runs, config()),
      weak = workflow();
    weak.validation.criteria.min_trades = 1;
    await assert.rejects(prepareStagedResearch(runs, c2.id, weak), /criteria/);
    await prepareStagedResearch(runs, c2.id, workflow());
    const changed = workflow();
    changed.validation.criteria.extra_slippage_steps = 2;
    await assert.rejects(prepareStagedResearch(runs, c2.id, changed), /immutable/);
    assert.equal((await campaignStatus(runs, c2.id)).jobs.length, 0);
  }));
test("native candidate resolution uses latest in-sample rank and no-candidate completes INSUFFICIENT_DATA with audit", () =>
  fixture(async (runs) => {
    await listExperiments(runs);
    seedArchive(runs, true);
    const c = await createCampaign(runs, config());
    let calls = 0;
    const done = await runStagedResearch(runs, c.id, workflow(), async () => {
      calls++;
      return { experimentId: optRun, actualPasses: 2, verdict: "NEEDS_MORE_TESTING" };
    });
    assert.equal(calls, 1);
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(done.campaign.outcome, "INSUFFICIENT_DATA");
    assert.equal(done.staged.validationJob, null);
    assert.equal(done.staged.frozen, null);
    const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"), { readOnly: true });
    assert.equal(
      JSON.parse(
        db.prepare("SELECT body FROM arc_decision WHERE body LIKE '%NO_PREREGISTERED_CANDIDATE%'").get().body,
      ).calibrationRun,
      optRun,
    );
    db.close();
  }));
test("archived candidate parameters are deterministic and finite", () =>
  fixture(async (runs) => {
    await listExperiments(runs);
    seedArchive(runs);
    const frozen = await resolveStagedCandidate(runs, optRun, workflow());
    assert.deepEqual(frozen, { fast: 11, slow: 30 });
    const changed = workflow();
    changed.optimization.payload.fast.stop = 12;
    await assert.rejects(resolveStagedCandidate(runs, optRun, changed), /does not match/);
  }));
test("uncertain optimization stops without validation and explicit pause resumes at frozen dependency boundary", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const failed = await runStagedResearch(
      runs,
      c.id,
      workflow(),
      async () => {
        calls++;
        throw Error("Native connection lost");
      },
      async () => ({ fast: 11, slow: 30 }),
    );
    assert.equal(failed.staged.status, "RECONCILIATION_REQUIRED");
    await runStagedResearch(runs, c.id, workflow(), async () => {
      calls++;
      throw Error("Must not retry");
    });
    assert.equal(calls, 1);
  }));
test("external pause after optimization preserves result and does not rerun it on continue", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const paused = await runStagedResearch(
      runs,
      c.id,
      workflow(),
      async () => {
        calls++;
        await transitionCampaign(runs, c.id, "pause");
        return { experimentId: optRun, actualPasses: 4, verdict: "NEEDS_MORE_TESTING" };
      },
      async () => ({ fast: 11, slow: 30 }),
    );
    assert.equal(paused.campaign.state, "PAUSED");
    assert.equal(calls, 1);
    const done = await runStagedResearch(
      runs,
      c.id,
      workflow(),
      async (job) => {
        calls++;
        assert.equal(job.plan.kind, "validation");
        return { experimentId: valRun, actualPasses: 3, verdict: "REJECT" };
      },
      async () => ({ fast: 11, slow: 30 }),
    );
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(calls, 2);
  }));

test("staged controller refuses a DRAFT campaign already owned by a screening loop", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
    db.exec("CREATE TABLE arc_loop(campaign_id TEXT PRIMARY KEY,blueprint TEXT NOT NULL)");
    db.prepare("INSERT INTO arc_loop VALUES(?,?)").run(c.id, "TEST_ONLY screening controller");
    db.close();
    await assert.rejects(prepareStagedResearch(runs, c.id, workflow()), /already controlled/);
    assert.equal((await campaignStatus(runs, c.id)).state, "DRAFT");
    assert.equal(await hasStagedResearch(runs, c.id), false);
  }));

test("staged controller detection does not create an archive or mutate existing data", () =>
  fixture(async (runs) => {
    assert.equal(await hasStagedResearch(runs, "missing"), false);
    await assert.rejects(readFile(join(dirname(runs), "experiments.sqlite")), { code: "ENOENT" });
    const c = await createCampaign(runs, config());
    assert.equal(await hasStagedResearch(runs, c.id), false);
    await prepareStagedResearch(runs, c.id, workflow());
    const before = await readFile(join(dirname(runs), "experiments.sqlite"));
    assert.equal(await hasStagedResearch(runs, c.id), true);
    assert.equal(await hasStagedResearch(runs, "unrelated"), false);
    assert.deepEqual(await readFile(join(dirname(runs), "experiments.sqlite")), before);
  }));
