import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  addHypothesis,
  arcFingerprint,
  createCampaign,
  planCampaign,
  runCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  developmentDataAllowed,
  recordDataExposure,
  seedArchiveExposure,
} from "../../dist/integrations/osengine/data-exposure.js";
import { replayExperiment } from "../../dist/integrations/osengine/experiment-replay.js";
import {
  archiveExperiment,
  getExperiment,
  getExperimentArtifact,
  listExperiments,
  recordReplay,
} from "../../dist/integrations/osengine/experiment-store.js";
import {
  assertFinalDataAccess,
  assertFinalPlanDb,
  authorizeFinalCohort,
  claimHistoricalDataAccess,
  completeFinalCandidate,
  failFinalCandidate,
  freezeFinalCohort,
  getFinalCohort,
  isFinalArtifactReadable,
  prepareFinalCandidate,
  protectFinalDerivedArtifact,
  withFinalEvidenceAccess,
} from "../../dist/integrations/osengine/final-registry.js";

const source = `sha256:${"a".repeat(64)}`,
  dataset = "b".repeat(64),
  engine = `2.0.2.0+sha256:${"c".repeat(64)}`;
const sha = (x) => `sha256:${arcFingerprint(x)}`;
const id = (prefix, n) => `${prefix}_${String(n).padStart(32, "0")}`;
const hypothesis = {
  title: "TEST_ONLY fixed trend",
  family: "trend",
  mechanism: "TEST_ONLY deterministic lifecycle fixture",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "No independent benefit after costs",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
};
function config() {
  return {
    name: "TEST_ONLY final registry",
    request: "Verify full frozen independent cohort queue on synthetic archive",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "test-final",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: { from: "2027-01-01", to: "2027-12-31" },
      data_source: "SYNTHETIC_TEST_ONLY",
      dataset_version: `sha256:${dataset}`,
      engine_version: engine,
      commission_percent: 0.05,
      slippage_steps: 1,
      benchmark: "cash",
      min_closed_trades: 50,
      max_drawdown_percent: 20,
      min_profit_factor: 1.2,
      require_sealed_holdout: true,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: 5,
      maxExperimentRuns: 10,
      maxBacktestPasses: 10,
      maxIterations: 10,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 2,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-final-registry-")),
    runs = join(folder, "runs");
  try {
    await listExperiments(runs);
    await fn(runs);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
function db(runs) {
  return new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
}
function artifact(database, run, name, value) {
  const body = JSON.stringify(value);
  database
    .prepare("INSERT INTO artifact VALUES(?,?,?,?)")
    .run(run, name, createHash("sha256").update(body).digest("hex"), body);
}
function seedDevelopment(runs, n, fast = 5) {
  const database = db(runs),
    run = id("val", n);
  database
    .prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      run,
      "validation",
      "completed",
      "2024-01-01T00:00:00Z",
      "SBER",
      "MOEX",
      null,
      source,
      engine,
      "V2",
      "2023-01-01",
      "2023-12-31",
      "Day",
      "{}",
      "{}",
      "NEEDS_MORE_TESTING",
      null,
    );
  artifact(database, run, "summary.json", {
    status: "completed",
    ticker: "SBER",
    frozen: { fast, slow: 20 },
  });
  artifact(database, run, "provenance.json", {
    strategy_version: source,
    engine_version: engine,
    mcp_api_version: "V2",
  });
  database.close();
  return run;
}
async function setup(runs, count = 1, kind = "backtest") {
  const campaign = await createCampaign(runs, config()),
    h = await addHypothesis(runs, campaign.id, hypothesis),
    plans = [],
    candidates = [];
  for (let i = 0; i < count; i++) {
    const parameters = { fast: 5 + i, slow: 20 },
      execution = {
        capital: 100000,
        source: "osdata",
        dataset_path: "C:\\TEST_ONLY\\final.txt",
        long_only: true,
      },
      payload = {
        ticker: "SBER",
        from: "2027-01-01",
        to: "2027-12-31",
        fast: parameters.fast,
        slow: 20,
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 1,
        source: "osdata",
        timeframe: "Day",
        strategy: "IntersectionOfTwoEma",
      };
    const criteria = {
      min_trades: 50,
      max_drawdown_percent: 20,
      commission_stress_multiplier: 2,
      extra_slippage_steps: 1,
    };
    const actualPayload =
      kind === "validation"
        ? { calibration_run: id("opt", 999), from: payload.from, to: payload.to, ...criteria }
        : payload;
    candidates.push({
      id: `candidate-${i}`,
      development_run: seedDevelopment(runs, i + 1, parameters.fast),
      strategy_version: source,
      parameters_hash: sha(parameters),
      ticker: "SBER",
      timeframe: "Day",
      execution_hash: sha(execution),
      payload_hash: sha(actualPayload),
    });
    plans.push({
      hypothesisId: h.id,
      kind,
      strategy: "IntersectionOfTwoEma",
      strategyVersion: source,
      ticker: "SBER",
      timeframe: "Day",
      from: "2027-01-01",
      to: "2027-12-31",
      datasetVersion: `sha256:${dataset}`,
      engineVersion: engine,
      parameters: kind === "validation" ? { ...parameters, ...criteria } : parameters,
      execution,
      commissionPercent: 0.05,
      slippageSteps: 1,
      estimatedPasses: kind === "validation" ? 3 : 1,
      payload: actualPayload,
    });
  }
  const protocol = {
    version: "arc-final-protocol-v1",
    campaign: campaign.id,
    lineage: [campaign.id],
    candidates,
    holdout: {
      instruments: ["SBER"],
      from: "2027-01-01",
      to: "2027-12-31",
      dataset_hashes: { SBER: `sha256:${dataset}` },
    },
    criteria: { min_closed_trades: 50, max_drawdown_percent: 20, min_profit_factor: 1.2 },
    budget: { max_native_passes: count * (kind === "validation" ? 3 : 1), max_analysis_tasks: count },
    classification: "TEST_ONLY",
  };
  const cohort = await freezeFinalCohort(runs, protocol);
  for (let i = 0; i < plans.length; i++)
    Object.assign(plans[i].execution, { final_cohort: cohort.id, final_candidate: candidates[i].id });
  return { campaign, plans, protocol, cohort };
}
async function archiveBacktest(runs, run, plan) {
  const folder = join(runs, run);
  await mkdir(folder, { recursive: true });
  const data = {
    ticker: "SBER",
    timeframe: "Day",
    requested_from: plan.from,
    requested_to: plan.to,
    first: plan.from,
    last: plan.to,
    sha256: dataset,
    source: "SYNTHETIC_TEST_ONLY",
  };
  for (const [name, value] of Object.entries({
    "request.json": { spec: plan.payload, strategy: plan.strategy, data },
    "dataset.json": data,
    "provenance.json": { strategy_version: source, engine_version: engine, mcp_api_version: "V2" },
    "summary.json": {
      status: "completed",
      run,
      strategy: plan.strategy,
      data,
      metrics: { net_profit: 0, trades: 0 },
    },
    "ostester-report.json": { positions: [], cash_flows: [], statistics_full: { profit_abs: 0 } },
  }))
    await writeFile(join(folder, name), JSON.stringify(value));
  await archiveExperiment(runs, run);
}

test("frozen cohort rejects tampering, underbudget and weakened criteria before closed access", () =>
  fixture(async (runs) => {
    const s = await setup(runs);
    await assert.rejects(authorizeFinalCohort(runs, s.cohort.id, "wrong"), /hash mismatch/);
    const stored = db(runs);
    stored
      .prepare("UPDATE arc_final_cohort SET body=json_set(body,'$.criteria.min_closed_trades',1) WHERE id=?")
      .run(s.cohort.id);
    stored.close();
    await assert.rejects(getFinalCohort(runs, s.cohort.id), /has changed/);
    const bad = structuredClone(s.protocol);
    bad.budget.max_native_passes = 0;
    await assert.rejects(freezeFinalCohort(runs, bad));
    const weak = structuredClone(s.protocol);
    weak.criteria.min_closed_trades = 1;
    await assert.rejects(freezeFinalCohort(runs, weak), /weaken/);
    assert.equal(await developmentDataAllowed(runs, "SBER", "2027-01-01", "2027-12-31"), true);
  }));

test("final plan freezes parameters, full payload/execution, dataset and explicit authorization", () =>
  fixture(async (runs) => {
    const s = await setup(runs),
      database = db(runs),
      plan = s.plans[0];
    assertFinalPlanDb(database, plan, "planning");
    assert.throws(() => assertFinalPlanDb(database, plan), /authorized/);
    database.close();
    await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    const read = db(runs);
    assertFinalPlanDb(read, plan);
    for (const altered of [
      { ...plan, parameters: { fast: 1, slow: 20 } },
      { ...plan, payload: { ...plan.payload, capital: 999999 } },
      { ...plan, execution: { ...plan.execution, capital: 999999 } },
      { ...plan, datasetVersion: source },
    ])
      assert.throws(() => assertFinalPlanDb(read, altered), /differs/);
    read.close();
    assert.equal(await developmentDataAllowed(runs, "MOEX:SBER", "2027-05-01", "2027-05-02"), false);
  }));

test("full core queue executes the entire frozen cohort once and seals native archives and replays", () =>
  fixture(async (runs) => {
    const s = await setup(runs, 2);
    await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    let calls = 0;
    const complete = await runCampaign(runs, s.campaign.id, async (job) => {
      const run = id("ta", 100 + ++calls);
      await archiveBacktest(runs, run, job.plan);
      assert.equal((await getExperiment(runs, run)).id, run);
      return { experimentId: run, actualPasses: 1, verdict: "NEEDS_MORE_TESTING" };
    });
    assert.equal(complete.state, "COMPLETED");
    assert.equal(calls, 2);
    assert.equal((await getFinalCohort(runs, s.cohort.id)).state, "CONSUMED");
    for (const run of [id("ta", 101), id("ta", 102)]) {
      await assert.rejects(getExperiment(runs, run), /Sealed final/);
      await assert.rejects(getExperimentArtifact(runs, run, "summary.json"), /Sealed final/);
      assert.equal(
        (await listExperiments(runs)).some((row) => row.id === run),
        false,
      );
    }
    await assert.rejects(replayExperiment({}, runs, id("ta", 101)), /Sealed final/);
    assert.equal(
      await withFinalEvidenceAccess(s.cohort.id, () => getExperiment(runs, id("ta", 101))).then(
        (row) => row.id,
      ),
      id("ta", 101),
    );
    assert.equal(
      (
        await runCampaign(runs, s.campaign.id, async () => {
          calls++;
          throw Error("No replay");
        })
      ).state,
      "COMPLETED",
    );
    assert.equal(calls, 2);
    await assert.rejects(authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash), /already/);
    const reopened = structuredClone(s.protocol);
    reopened.lineage.push("new-branch");
    await assert.rejects(freezeFinalCohort(runs, reopened), /already owns/);
    const newCampaign = await createCampaign(runs, config());
    reopened.campaign = newCampaign.id;
    const second = await freezeFinalCohort(runs, reopened);
    await assert.rejects(authorizeFinalCohort(runs, second.id, second.protocol_hash), /observed|reserved/);
  }));

test("in-flight archive-before-link race hides all ordinary reads and never imports final as development", () =>
  fixture(async (runs) => {
    const s = await setup(runs);
    await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    let announce;
    const entered = new Promise((resolve) => {
      announce = resolve;
    });
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const running = runCampaign(runs, s.campaign.id, async (job) => {
      await archiveBacktest(runs, id("ta", 201), job.plan);
      announce();
      await gate;
      return { experimentId: id("ta", 201), actualPasses: 1, verdict: "NEEDS_MORE_TESTING" };
    });
    await entered;
    try {
      await assert.rejects(
        getExperimentArtifact(runs, s.protocol.candidates[0].development_run, "summary.json"),
        /Sealed final/,
      );
      assert.deepEqual(await listExperiments(runs), []);
      assert.equal((await seedArchiveExposure(runs)).skipped_inflight_final, true);
    } finally {
      release();
    }
    await running;
    await seedArchiveExposure(runs);
    const database = db(runs);
    assert.equal(
      database
        .prepare("SELECT 1 FROM arc_data_exposure WHERE purpose='DEVELOPMENT' AND evidence=?")
        .get(id("ta", 201)),
      undefined,
    );
    assert.equal(
      database.prepare("SELECT COUNT(*) n FROM arc_data_exposure WHERE purpose='SEALED_FINAL'").get().n,
      1,
    );
    database.close();
  }));

test("unknown final completion preserves claim and prevents automatic native retry", () =>
  fixture(async (runs) => {
    const s = await setup(runs);
    const jobs = await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    let calls = 0;
    const paused = await runCampaign(runs, s.campaign.id, async () => {
      calls++;
      throw Error("Connection lost after dispatch");
    });
    assert.equal(paused.state, "PAUSED");
    assert.equal(calls, 1);
    assert.equal((await getFinalCohort(runs, s.cohort.id)).state, "UNCERTAIN");
    await assert.rejects(
      prepareFinalCandidate(runs, s.cohort.id, "candidate-0", jobs[0].id),
      /not authorized|uncertain|claimed/,
    );
    await runCampaign(runs, s.campaign.id, async () => {
      calls++;
      throw Error("Must not rerun");
    });
    assert.equal(calls, 1);
    assert.equal(paused.budget.reservedPasses, 1);
  }));

test("derived reports outside final dates remain sealed through inherited evidence context", () =>
  fixture(async (runs) => {
    const s = await setup(runs);
    await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    await runCampaign(runs, s.campaign.id, async (job) => {
      await archiveBacktest(runs, id("ta", 301), job.plan);
      return { experimentId: id("ta", 301), actualPasses: 1, verdict: "NEEDS_MORE_TESTING" };
    });
    await withFinalEvidenceAccess(s.cohort.id, () =>
      archiveBacktest(runs, id("ta", 302), {
        ...s.plans[0],
        from: "2028-01-01",
        to: "2028-12-31",
        payload: { ...s.plans[0].payload, from: "2028-01-01", to: "2028-12-31" },
      }),
    );
    await assert.rejects(getExperiment(runs, id("ta", 302)), /Sealed final/);
    await seedArchiveExposure(runs);
    const database = db(runs);
    assert.equal(
      database.prepare("SELECT 1 FROM arc_data_exposure WHERE evidence=?").get(id("ta", 302)),
      undefined,
    );
    database.close();
  }));

test("exposure aliases, wildcard reads and legacy import preserve existing final provenance", () =>
  fixture(async (runs) => {
    await recordDataExposure(runs, {
      campaign: "closed",
      actor: "independent",
      instrument: "MOEX:SBER",
      from: "2027-01-01",
      to: "2027-12-31",
      purpose: "SEALED_FINAL",
      evidence: "legacy-seal",
    });
    assert.equal(await developmentDataAllowed(runs, "SBER", "2027-02-01", "2027-02-02"), false);
    assert.equal(await developmentDataAllowed(runs, "*", "2027-02-01", "2027-02-02"), false);
    await assert.rejects(
      recordDataExposure(runs, {
        campaign: "new",
        actor: "generator",
        instrument: "SBER",
        from: "2027-02-01",
        to: "2027-02-02",
        purpose: "DEVELOPMENT",
        evidence: "forbidden",
      }),
      /cannot be accessed/,
    );
    const database = db(runs);
    database
      .prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        id("ta", 401),
        "backtest",
        "completed",
        "2027-12-31T00:00:00Z",
        "MOEX:SBER",
        "MOEX",
        null,
        null,
        null,
        null,
        "2027-01-01",
        "2027-12-31",
        "Day",
        "{}",
        "{}",
        null,
        null,
      );
    database.close();
    await seedArchiveExposure(runs);
    await seedArchiveExposure(runs);
    const check = db(runs);
    assert.equal(check.prepare("SELECT COUNT(*) n FROM arc_data_exposure").get().n, 1);
    assert.equal(check.prepare("SELECT purpose FROM arc_data_exposure").get().purpose, "SEALED_FINAL");
    check.close();
  }));

test("raw sealed access requires the matching in-flight scope and cannot reopen a consumed holdout", () =>
  fixture(async (runs) => {
    const s = await setup(runs),
      jobs = await planCampaign(runs, s.campaign.id, s.plans);
    await authorizeFinalCohort(runs, s.cohort.id, s.cohort.protocol_hash);
    await assert.rejects(
      assertFinalDataAccess(runs, "MOEX:SBER", "2027-01-01", "2027-12-31"),
      /independent execution worker/,
    );
    await assert.rejects(
      claimHistoricalDataAccess(runs, "MOEX:SBER", "2027-01-01", "2027-12-31", "native-tester"),
      /cannot be accessed/,
    );
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () =>
        assertFinalDataAccess(runs, "SBER", "2027-01-01", "2027-12-31"),
      ),
      /in-flight/,
    );
    await prepareFinalCandidate(runs, s.cohort.id, "candidate-0", jobs[0].id);
    const developmentCount = () => {
      const d = db(runs);
      try {
        return d.prepare("SELECT COUNT(*) n FROM arc_data_exposure WHERE purpose='DEVELOPMENT'").get().n;
      } finally {
        d.close();
      }
    };
    const before = developmentCount();
    await withFinalEvidenceAccess(s.cohort.id, () =>
      assertFinalDataAccess(runs, "MOEX:SBER", "2027-01-01", "2027-12-31"),
    );
    assert.equal(
      (
        await withFinalEvidenceAccess(s.cohort.id, () =>
          claimHistoricalDataAccess(runs, "MOEX:SBER", "2027-01-01", "2027-12-31", "native-tester"),
        )
      ).scope,
      "SEALED_FINAL",
    );
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () =>
        claimHistoricalDataAccess(runs, "GAZP", "2021-01-01", "2021-12-31", "native-tester"),
      ),
      /outside/,
    );
    assert.equal(developmentCount(), before);
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () =>
        assertFinalDataAccess(runs, "*", "2027-01-01", "2027-12-31"),
      ),
      /outside/,
    );
    await recordDataExposure(runs, {
      campaign: "other",
      actor: "independent",
      instrument: "SBER",
      from: "2028-01-01",
      to: "2028-12-31",
      purpose: "SEALED_FINAL",
      evidence: "another-final-cohort",
    });
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () =>
        assertFinalDataAccess(runs, "SBER", "2028-01-01", "2028-12-31"),
      ),
      /outside/,
    );
    await assertFinalDataAccess(runs, "GAZP", "2021-01-01", "2021-12-31");
    await withFinalEvidenceAccess(s.cohort.id, () => archiveBacktest(runs, id("ta", 501), s.plans[0]));
    await completeFinalCandidate(runs, s.cohort.id, "candidate-0", jobs[0].id, id("ta", 501));
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () =>
        assertFinalDataAccess(runs, "SBER", "2027-01-01", "2027-12-31"),
      ),
      /outside/,
    );
  }));

test("native read claim protects a window against concurrent later authorization", () =>
  fixture(async (runs) => {
    await assertFinalDataAccess(runs, "SBER", "2027-01-01", "2027-12-31");
    assert.equal(
      (await claimHistoricalDataAccess(runs, "SBER", "2027-01-01", "2027-12-31", "native-optimizer")).scope,
      "DEVELOPMENT",
    );
    await assert.rejects(
      recordDataExposure(runs, {
        campaign: "TEST_ONLY-later-final",
        actor: "independent",
        instrument: "SBER",
        from: "2027-01-01",
        to: "2027-12-31",
        purpose: "SEALED_FINAL",
        evidence: "later",
      }),
      /already exposed/,
    );
    await assertFinalDataAccess(runs, "GAZP", "2027-01-01", "2027-12-31");
    await recordDataExposure(runs, {
      campaign: "TEST_ONLY-race-first-final",
      actor: "independent",
      instrument: "GAZP",
      from: "2027-01-01",
      to: "2027-12-31",
      purpose: "SEALED_FINAL",
      evidence: "first",
    });
    await assert.rejects(
      claimHistoricalDataAccess(runs, "GAZP", "2027-01-01", "2027-12-31", "native-tester"),
      /cannot be accessed/,
    );
  }));

test("trial-snapshot failure rolls back the new cohort and candidate inserts atomically", () =>
  fixture(async (runs) => {
    const s = await setup(runs),
      next = structuredClone(s.protocol);
    next.lineage.push("atomic-snapshot-test");
    next.campaign = (await createCampaign(runs, config())).id;
    await assert.rejects(
      freezeFinalCohort(runs, next, (database, cohort) => {
        database.exec("CREATE TABLE atomic_snapshot_probe(cohort TEXT)");
        database.prepare("INSERT INTO atomic_snapshot_probe VALUES(?)").run(cohort);
        throw Error("Snapshot write interrupted");
      }),
      /Snapshot write interrupted/,
    );
    const database = db(runs);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM arc_final_cohort").get().n, 1);
    assert.equal(database.prepare("SELECT COUNT(*) n FROM arc_final_candidate").get().n, 1);
    assert.equal(
      database.prepare("SELECT name FROM sqlite_master WHERE name='atomic_snapshot_probe'").get(),
      undefined,
    );
    database.close();
    let called = 0;
    const existing = await freezeFinalCohort(runs, s.protocol, () => {
      called++;
    });
    assert.equal(existing.id, s.cohort.id);
    assert.equal(called, 0);
  }));

test("protected prior-final archives cannot become development prerequisites", () =>
  fixture(async (runs) => {
    const s = await setup(runs),
      next = structuredClone(s.protocol),
      run = next.candidates[0].development_run;
    next.campaign = (await createCampaign(runs, config())).id;
    const database = db(runs);
    database
      .prepare("INSERT INTO arc_final_evidence VALUES(?,?,?,?)")
      .run(s.cohort.id, s.protocol.candidates[0].id, run, "derived");
    database.close();
    await assert.rejects(freezeFinalCohort(runs, next), /Protected final evidence/);
    await assert.rejects(
      withFinalEvidenceAccess(s.cohort.id, () => freezeFinalCohort(runs, next)),
      /Protected final evidence/,
    );
  }));

test("a previously sealed development interval is rejected even without a final artifact link", () =>
  fixture(async (runs) => {
    const s = await setup(runs),
      next = structuredClone(s.protocol);
    next.campaign = (await createCampaign(runs, config())).id;
    await recordDataExposure(runs, {
      campaign: "TEST_ONLY-prior",
      actor: "independent",
      instrument: "SBER",
      from: "2023-01-01",
      to: "2023-12-31",
      purpose: "SEALED_FINAL",
      evidence: "TEST_ONLY-sealed",
    });
    await assert.rejects(freezeFinalCohort(runs, next), /Protected final evidence/);
  }));

test("three-pass validation protects its final wrapper and every native stress child", () =>
  fixture(async (runs) => {
    const s = await setup(runs, 1, "validation"),
      plan = s.plans[0],
      cohort = s.cohort;
    await planCampaign(runs, s.campaign.id, [plan]);
    await authorizeFinalCohort(runs, cohort.id, cohort.protocol_hash);
    const wrapper = id("val", 699),
      children = [id("ta", 601), id("ta", 602), id("ta", 603)],
      names = ["base", "higher_commission", "higher_slippage"];
    const finished = await runCampaign(runs, s.campaign.id, async () => {
      for (const child of children) await archiveBacktest(runs, child, s.plans[0]);
      const database = db(runs);
      database
        .prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(
          wrapper,
          "validation",
          "completed",
          "2028-01-01T00:00:00Z",
          "SBER",
          "MOEX",
          null,
          source,
          engine,
          "V2",
          "2027-01-01",
          "2027-12-31",
          "Day",
          JSON.stringify(plan.payload),
          "{}",
          "NEEDS_MORE_TESTING",
          null,
        );
      artifact(database, wrapper, "summary.json", {
        scenarios: children.map((run, i) => ({ run, name: names[i], status: "completed" })),
      });
      database
        .prepare("INSERT INTO experiment_dataset VALUES(?,?,?)")
        .run(wrapper, `sha256:${dataset}`, "{}");
      protectFinalDerivedArtifact(database, wrapper);
      database.close();
      return { experimentId: wrapper, actualPasses: 3, verdict: "NEEDS_MORE_TESTING" };
    });
    assert.equal(finished.state, "COMPLETED");
    assert.equal(finished.budget.actualPasses, 3);
    assert.equal((await getFinalCohort(runs, cohort.id)).state, "CONSUMED");
    for (const run of [wrapper, ...children])
      await assert.rejects(getExperimentArtifact(runs, run, "summary.json"), /Sealed final/);
    const database = db(runs);
    assert.equal(
      database.prepare("SELECT COUNT(*) n FROM arc_final_evidence WHERE cohort_id=?").get(cohort.id).n,
      4,
    );
    database.close();
  }));

test("legacy exposure-only sealed archives stay protected without a final cohort table", () =>
  fixture(async (runs) => {
    const payload = {
      ticker: "SBER",
      from: "2027-01-01",
      to: "2027-12-31",
      fast: 5,
      slow: 20,
      capital: 100000,
      commission_percent: 0.05,
      slippage_steps: 1,
    };
    await archiveBacktest(runs, id("ta", 701), {
      from: payload.from,
      to: payload.to,
      payload,
      strategy: "IntersectionOfTwoEma",
    });
    assert.equal((await getExperimentArtifact(runs, id("ta", 701), "summary.json")).status, "completed");
    await recordDataExposure(runs, {
      campaign: "legacy-final",
      actor: "independent",
      instrument: "MOEX:SBER",
      from: payload.from,
      to: payload.to,
      purpose: "SEALED_FINAL",
      evidence: "legacy-final-proof",
    });
    const database = db(runs);
    assert.equal(
      database.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_final_candidate'").get(),
      undefined,
    );
    database.close();
    await assert.rejects(getExperiment(runs, id("ta", 701)), /Sealed final/);
    await assert.rejects(getExperimentArtifact(runs, id("ta", 701), "summary.json"), /Sealed final/);
    assert.deepEqual(await listExperiments(runs), []);
    await assert.rejects(replayExperiment({}, runs, id("ta", 701)), /Sealed final/);
  }));
