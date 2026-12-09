import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  addHypothesis,
  authorizePrestartRetry,
  checkResearchPlanDuplicate,
  createBudgetGroup,
  createCampaign,
  createLinkedCampaign,
  planCampaign,
  runCampaign,
  sharedBudgetStatus,
} from "../../dist/integrations/osengine/arc-core.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";

const config = () => ({
  name: "TEST_ONLY technical retry",
  request: "Verify explicit retry after zero native execution",
  mode: "HYPOTHESIS_VALIDATION",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "TEST_ONLY",
    version: 1,
    discovery: { from: "2021-01-01", to: "2021-12-31" },
    development: { from: "2022-01-01", to: "2022-12-31" },
    holdout: null,
    data_source: "TEST_ONLY",
    dataset_version: "fixture",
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
    maxHypotheses: 2,
    maxExperimentRuns: 2,
    maxBacktestPasses: 2,
    maxIterations: 2,
    maxWallTimeHours: 1,
    maxHypothesisDepth: 1,
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
});
const hypothesis = {
  title: "Reviewed hypothesis",
  family: "trend",
  mechanism: "Persistence may survive execution costs",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "No net advantage after costs",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
};
const plan = (hypothesisId) => ({
  hypothesisId,
  kind: "screening",
  strategy: "IntersectionOfTwoEma",
  strategyVersion: "fixture",
  ticker: "SBER",
  timeframe: "Day",
  from: "2021-01-01",
  to: "2021-12-31",
  datasetVersion: "fixture",
  engineVersion: "fixture",
  parameters: { fast: 5, slow: 20 },
  execution: {},
  commissionPercent: 0.05,
  slippageSteps: 1,
  estimatedPasses: 1,
  payload: {},
});
const run = "ta_" + "a".repeat(32),
  reason = "Explicit operator retry after public dictionary repair";
async function fixture(fn, groupId) {
  const folder = await mkdtemp(join(tmpdir(), "arc-retry-")),
    runs = join(folder, "runs");
  try {
    await listExperiments(runs);
    if (groupId) await createBudgetGroup(runs, groupId, config().budget);
    const c = groupId
        ? await createLinkedCampaign(runs, groupId, "source", config())
        : await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis),
      jobs = await planCampaign(runs, c.id, [plan(h.id)]);
    const db = new DatabaseSync(join(folder, "experiments.sqlite"));
    db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
      run,
      "backtest",
      "failed",
      new Date().toISOString(),
      "SBER",
      "MOEX",
      null,
      null,
      null,
      null,
      "2021-01-01",
      "2021-12-31",
      "Day",
      "{}",
      "{}",
      null,
      null,
    );
    const artifact = (name, body) => {
      const text = JSON.stringify(body);
      db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
        run,
        name,
        createHash("sha256").update(text).digest("hex"),
        text,
      );
    };
    artifact("failure.json", {
      status: "failed",
      step: "wiki_securities_mapping_info",
      reason: "No public dictionary",
    });
    artifact("submitted-request.json", { spec: {}, strategy: "IntersectionOfTwoEma" });
    db.close();
    await runCampaign(runs, c.id, async () => ({
      experimentId: run,
      actualPasses: 0,
      verdict: "INVALID_EXPERIMENT",
    }));
    await fn({ runs, folder, sourceJob: jobs[0].id });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
async function newPlan(runs, groupId) {
  const c = groupId
      ? await createLinkedCampaign(runs, groupId, "retry", config())
      : await createCampaign(runs, config()),
    h = await addHypothesis(runs, c.id, hypothesis);
  return { c, p: plan(h.id) };
}
test("explicit proven prestart retry is one-shot, read-only admission does not consume it", () =>
  fixture(async (f) => {
    const target = await newPlan(f.runs);
    await assert.rejects(planCampaign(f.runs, target.c.id, [target.p]), /Duplicate/);
    const auth = await authorizePrestartRetry(f.runs, f.sourceJob, reason);
    assert.equal(auth.sourceJob, f.sourceJob);
    const db = new DatabaseSync(join(f.folder, "experiments.sqlite"), { readOnly: true });
    assert.equal(checkResearchPlanDuplicate(db, target.p).authorizationId, auth.authorizationId);
    assert.equal(db.prepare("SELECT consumed_job FROM arc_retry_authorization").get().consumed_job, null);
    db.close();
    const retry = await planCampaign(f.runs, target.c.id, [target.p]);
    assert.equal(retry[0].reused, false);
    await assert.rejects(authorizePrestartRetry(f.runs, f.sourceJob, reason), /already/);
    const third = await newPlan(f.runs);
    await assert.rejects(planCampaign(f.runs, third.c.id, [third.p]), /Duplicate/);
  }));
test("unknown/running jobs, successful/partial native runs and poststart failures cannot be authorized", () =>
  fixture(async (f) => {
    await assert.rejects(authorizePrestartRetry(f.runs, "unknown", reason), /settled/);
    const db = new DatabaseSync(join(f.folder, "experiments.sqlite"));
    db.prepare("UPDATE arc_job SET state='RUNNING' WHERE id=?").run(f.sourceJob);
    await assert.rejects(authorizePrestartRetry(f.runs, f.sourceJob, reason), /settled/);
    db.prepare("UPDATE arc_job SET state='COMPLETED' WHERE id=?").run(f.sourceJob);
    db.prepare("UPDATE experiment SET status='completed' WHERE id=?").run(run);
    await assert.rejects(authorizePrestartRetry(f.runs, f.sourceJob, reason), /failed/);
    db.prepare("UPDATE experiment SET status='failed' WHERE id=?").run(run);
    const body = JSON.stringify({ positions: [] });
    db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
      run,
      "ostester-report.json",
      createHash("sha256").update(body).digest("hex"),
      body,
    );
    await assert.rejects(authorizePrestartRetry(f.runs, f.sourceJob, reason), /artifacts/);
    db.prepare("DELETE FROM artifact WHERE name='ostester-report.json'").run();
    const failure = JSON.stringify({ status: "failed", step: "tester_start" });
    db.prepare("UPDATE artifact SET body=?,sha256=? WHERE name='failure.json'").run(
      failure,
      createHash("sha256").update(failure).digest("hex"),
    );
    await assert.rejects(authorizePrestartRetry(f.runs, f.sourceJob, reason));
    db.close();
  }));
test("proof tampering after explicit authorization blocks consumption and retains the authorization", () =>
  fixture(async (f) => {
    await authorizePrestartRetry(f.runs, f.sourceJob, reason);
    const target = await newPlan(f.runs),
      db = new DatabaseSync(join(f.folder, "experiments.sqlite"));
    db.prepare("UPDATE artifact SET body='tampered' WHERE name='failure.json'").run();
    await assert.rejects(planCampaign(f.runs, target.c.id, [target.p]), /damaged/);
    assert.equal(db.prepare("SELECT consumed_job FROM arc_retry_authorization").get().consumed_job, null);
    db.close();
  }));

test("prestart retry retains group identity and cumulative charge across child campaigns", () =>
  fixture(async (f) => {
    await authorizePrestartRetry(f.runs, f.sourceJob, reason);
    await createBudgetGroup(f.runs, "other", config().budget);
    for (const group of [undefined, "other"]) {
      const target = await newPlan(f.runs, group);
      const db = new DatabaseSync(join(f.folder, "experiments.sqlite"), { readOnly: true });
      try {
        assert.throws(
          () => checkResearchPlanDuplicate(db, target.p, target.c.id),
          /retain its shared budget/,
        );
      } finally {
        db.close();
      }
      await assert.rejects(planCampaign(f.runs, target.c.id, [target.p]), /retain its shared budget/);
    }
    const same = await newPlan(f.runs, "original");
    await planCampaign(f.runs, same.c.id, [same.p]);
    await runCampaign(f.runs, same.c.id, async () => ({
      experimentId: run,
      actualPasses: 1,
      actualInvocations: 1,
      verdict: "REJECT",
    }));
    const status = await sharedBudgetStatus(f.runs, "original");
    assert.equal(status.used.queueIterations, 2);
    assert.equal(status.used.nativeInvocations, 2);
    assert.equal(status.used.passes, 1);
  }, "original"));
