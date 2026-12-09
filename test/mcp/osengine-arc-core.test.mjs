import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import {
  addHypothesis,
  arcFingerprint,
  campaignReport,
  campaignStatus,
  createCampaign,
  planCampaign,
  recoverCampaign,
  runCampaign,
  transitionCampaign,
} from "../../dist/integrations/osengine/arc-core.js";

import { arcDb } from "../../dist/integrations/osengine/arc-storage.js";

const config = () => ({
  name: "ARC fixture",
  request: "Test complete research workflow",
  mode: "HYPOTHESIS_VALIDATION",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "fixture-v1",
    version: 1,
    discovery: { from: "2021-01-01", to: "2022-12-31" },
    development: { from: "2023-01-01", to: "2023-12-31" },
    holdout: null,
    data_source: "SYNTHETIC_TEST_ONLY",
    dataset_version: "fixture-1",
    engine_version: "fixture",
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
    maxHypotheses: 4,
    maxExperimentRuns: 4,
    maxBacktestPasses: 8,
    maxIterations: 4,
    maxWallTimeHours: 1,
    maxHypothesisDepth: 1,
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
});
const hypothesis = () => ({
  title: "Momentum test",
  family: "momentum",
  mechanism: "Persistence in synthetic observations",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "no out of sample advantage",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
});
function plan(hypothesisId, slow = 20) {
  return {
    hypothesisId,
    kind: "screening",
    strategy: "EMA",
    strategyVersion: "fixed",
    ticker: "SBER",
    timeframe: "Day",
    from: "2021-01-01",
    to: "2022-12-31",
    datasetVersion: "fixture-1",
    engineVersion: "fixture",
    parameters: { fast: 5, slow },
    execution: { long_only: true },
    commissionPercent: 0.05,
    slippageSteps: 1,
    estimatedPasses: 2,
    payload: {},
  };
}
const result = (n) => ({
  experimentId: `ta_${String(n).padStart(32, "0")}`,
  actualPasses: 2,
  verdict: "REJECT",
});
test("conditional model is frozen in campaign, request and semantic experiment identity", () =>
  fixture(async (runs) => {
    const model = "osengine-causal-conditional-v2";
    const legacy = await createCampaign(runs, config());
    const legacyHyp = await addHypothesis(runs, legacy.id, hypothesis());
    await planCampaign(runs, legacy.id, [plan(legacyHyp.id)]);
    const cfg = config();
    cfg.protocol.conditional_execution_model = model;
    const v2 = await createCampaign(runs, cfg);
    const h = await addHypothesis(runs, v2.id, hypothesis());
    const next = plan(h.id);
    await assert.rejects(planCampaign(runs, v2.id, [next]), /frozen research protocol/);
    next.execution.conditional_execution_model = model;
    next.payload.conditional_execution_model = model;
    await assert.rejects(planCampaign(runs, v2.id, [next]), /native cost policy/);
    next.payload.native_slippage_policy = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
    const [job, duplicate] = await planCampaign(runs, v2.id, [next, next]);
    assert.equal(job.reused, false);
    assert.equal(duplicate.id, job.id);
    assert.equal(duplicate.reused, true);
  }));
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-core-"));
  try {
    await fn(join(folder, "osengine-runs"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("ARC completes without ACCEPT, deduplicates reordered identity and retains negative experiments", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    assert.equal((await addHypothesis(runs, c.id, hypothesis())).reused, true);
    const jobs = await planCampaign(runs, c.id, [plan(h.id), plan(h.id)]);
    assert.equal(jobs[1].reused, true);
    let calls = 0;
    const completed = await runCampaign(runs, c.id, async () => {
      calls++;
      return result(1);
    });
    assert.equal(calls, 1);
    assert.equal(completed.state, "COMPLETED");
    assert.equal(completed.outcome, "NO_ACCEPTED_CANDIDATES");
    assert.equal(completed.budget.actualPasses, 2);
    assert.equal(completed.jobs[0].experiment_id, result(1).experimentId);
    assert.match(await campaignReport(runs, c.id, "csv"), /COMPLETED/);
    assert.equal(arcFingerprint({ b: 2, a: 1 }), arcFingerprint({ a: 1, b: 2 }));
  }));

test("ARC reserves optimizer passes before dispatch and stops at budget", () =>
  fixture(async (runs) => {
    const cfg = config();
    cfg.budget.maxBacktestPasses = 3;
    const c = await createCampaign(runs, cfg),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id), plan(h.id, 30)]);
    let calls = 0;
    const state = await runCampaign(runs, c.id, async () => result(++calls));
    assert.equal(calls, 1);
    assert.equal(state.state, "BUDGET_EXHAUSTED");
    assert.equal(state.jobs[1].state, "QUEUED");
  }));

test("ARC ambiguous external failure keeps reservation and requires reconciliation, never reruns", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id)]);
    const state = await runCampaign(runs, c.id, async () => {
      throw Error("Disconnected after start");
    });
    assert.equal(state.state, "PAUSED");
    assert.equal(state.jobs[0].state, "UNCERTAIN");
    assert.equal(state.budget.reservedPasses, 2);
    await assert.rejects(transitionCampaign(runs, c.id, "resume"), /Reconcile/);
    await recoverCampaign(runs, c.id, async () => null);
    await assert.rejects(transitionCampaign(runs, c.id, "resume"), /Reconcile/);
    await recoverCampaign(runs, c.id, async () => result(1));
    await transitionCampaign(runs, c.id, "resume");
    const done = await runCampaign(runs, c.id, async () => {
      throw Error("Must not rerun");
    });
    assert.equal(done.state, "COMPLETED");
  }));

test("ARC pause is durable between jobs and holds frozen methodology", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id), plan(h.id, 30)]);
    const state = await runCampaign(runs, c.id, async () => {
      await transitionCampaign(runs, c.id, "pause");
      return result(1);
    });
    assert.equal(state.state, "PAUSED");
    assert.equal(state.jobs[1].state, "QUEUED");
    await assert.rejects(
      planCampaign(runs, c.id, [{ ...plan(h.id, 40), commissionPercent: 0 }]),
      /frozen protocol/,
    );
    await assert.rejects(
      planCampaign(runs, c.id, [{ ...plan(h.id, 40), from: "2026-01-01", to: "2026-04-30" }]),
      /partition/,
    );
    await transitionCampaign(runs, c.id, "resume");
    assert.equal((await runCampaign(runs, c.id, async () => result(2))).state, "COMPLETED");
  }));

test("ARC blocks real execution, invalid accounting and cross-campaign duplicate experiment", () =>
  fixture(async (runs) => {
    await assert.rejects(
      createCampaign(runs, {
        ...config(),
        execution: { liveTradingEnabled: true, maxConcurrentOsEngineJobs: 1 },
      }),
    );
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id)]);
    const state = await runCampaign(runs, c.id, async () => ({ ...result(1), actualPasses: NaN }));
    assert.equal(state.jobs[0].state, "UNCERTAIN");
    const c2 = await createCampaign(runs, config()),
      h2 = await addHypothesis(runs, c2.id, hypothesis());
    await assert.rejects(planCampaign(runs, c2.id, [plan(h2.id)]), /Duplicate experiment/);
  }));

test("ARC fail-closed promotion prevents injected ACCEPT and records unplanned pass overrun", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id)]);
    let state = await runCampaign(runs, c.id, async () => ({ ...result(1), verdict: "ACCEPT" }));
    assert.equal(state.jobs[0].state, "UNCERTAIN");
    assert.equal(state.budget.reservedPasses, 2);
    state = await recoverCampaign(runs, c.id, async () => ({ ...result(1), actualPasses: 3 }));
    assert.equal(state.state, "FAILED");
    assert.equal(state.budget.actualPasses, 3);
  }));

test("ARC hypothesis evolution requires reason, tracks parent and caps depth", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await assert.rejects(
      addHypothesis(runs, c.id, { ...hypothesis(), title: "Filtered momentum", parentId: h.id }),
      /reason/,
    );
    const child = await addHypothesis(runs, c.id, {
      ...hypothesis(),
      title: "Filtered momentum",
      parentId: h.id,
      evolutionReason: "Reduce observed turnover",
    });
    await assert.rejects(
      addHypothesis(runs, c.id, {
        ...hypothesis(),
        title: "Nested filtered momentum",
        parentId: child.id,
        evolutionReason: "Further simplify",
      }),
      /depth/,
    );
    assert.equal((await campaignStatus(runs, c.id)).hypotheses[1].parentId, h.id);
  }));

test("ARC-9 operational comparison is bounded, explicitly non-admitting and excludes holdout", () =>
  fixture(async (runs) => {
    const left = await createCampaign(runs, config());
    const rightConfig = config();
    rightConfig.name = "Second fixture";
    const right = await createCampaign(runs, rightConfig);
    const compare = (campaigns) =>
      runArcCommand({}, runs, { operation: "compare-campaigns", input: { campaigns } });
    const report = await compare([left.id, right.id]);
    assert.equal(report.classification, "OPERATIONAL_COMPARISON_ONLY");
    assert.equal(report.permits_admission, false);
    assert.equal(report.performance_comparable, false);
    assert.equal(report.campaigns.length, 2);
    assert.equal(report.campaigns[0].actual_passes, 0);
    assert.equal(report.campaigns[0].data_source, "SYNTHETIC_TEST_ONLY");
    assert.equal(Object.hasOwn(report.campaigns[0], "outcome"), false);
    assert.equal(Object.hasOwn(report.campaigns[0], "jobs"), false);
    await assert.rejects(compare([left.id, left.id]), /duplicate/i);
    const protectedConfig = config();
    protectedConfig.protocol.holdout = { from: "2024-01-01", to: "2024-12-31" };
    const protectedCampaign = await createCampaign(runs, protectedConfig);
    await assert.rejects(compare([left.id, protectedCampaign.id]), /closed controls/);
  }));

test("guarded resume commits proof atomically or stays paused without partial authorization", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis());
    await planCampaign(runs, c.id, [plan(h.id)]);
    await transitionCampaign(runs, c.id, "pause");
    const marker = JSON.stringify({ action: "TEST_ONLY_RECOVERY_PROOF" });
    const insert = (db) =>
      db
        .prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)")
        .run(c.id, new Date().toISOString(), marker);
    const count = () =>
      arcDb(runs, (db) =>
        Number(
          db
            .prepare("SELECT count(*) AS n FROM arc_decision WHERE campaign_id=? AND body=?")
            .get(c.id, marker).n,
        ),
      );
    await assert.rejects(
      transitionCampaign(runs, c.id, "resume", (db) => {
        insert(db);
        throw Error("unverified quota");
      }),
      /unverified quota/,
    );
    assert.equal((await campaignStatus(runs, c.id)).state, "PAUSED");
    assert.equal(await count(), 0);
    const resumed = await transitionCampaign(runs, c.id, "resume", insert);
    assert.equal(resumed.state, "RUNNING");
    assert.equal(await count(), 1);
    await assert.rejects(transitionCampaign(runs, c.id, "resume", insert), /Invalid resume/);
    assert.equal(await count(), 1);
  }));
