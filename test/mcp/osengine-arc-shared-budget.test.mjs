import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  addHypothesis,
  createBudgetGroup,
  createCampaign,
  createLinkedCampaign,
  planCampaign,
  reconcileLlmReservation,
  recoverCampaign,
  runBudgetedLlm,
  runCampaign,
  sharedBudgetStatus,
} from "../../dist/integrations/osengine/arc-core.js";
import { assertFinalBudgetLineage } from "../../dist/integrations/osengine/arc-shared-budget.js";
import { arcDb } from "../../dist/integrations/osengine/arc-storage.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";

const tariff = {
  provider: "MOCK_ONLY",
  model: "fixture",
  modelVersion: "build-1",
  version: "prices-1",
  currency: "USD",
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 2_000_000,
  reasoningMicrosPerMillion: 3_000_000,
};
const config = (budget = {}) => ({
  name: "Runtime budget fixture",
  request: "Mock-only bounded research runtime verification",
  mode: "HYPOTHESIS_VALIDATION",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "runtime-budget-fixture",
    version: 1,
    discovery: { from: "2021-01-01", to: "2022-12-31" },
    development: { from: "2023-01-01", to: "2023-12-31" },
    holdout: null,
    data_source: "SYNTHETIC_TEST_ONLY",
    dataset_version: "fixture-1",
    engine_version: "fixture",
    commission_percent: 0,
    slippage_steps: 0,
    benchmark: "cash",
    min_closed_trades: 5,
    max_drawdown_percent: 20,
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
    maxHypothesisDepth: 1,
    maxLlmRequests: 10,
    maxTokens: 1000,
    maxApiCost: 1,
    maxConcurrentLlmRequests: 2,
    maxConcurrentAgents: 2,
    llmTariffs: [tariff],
    ...budget,
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
});
const request = (key, overrides = {}) => ({
  key,
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  tariffVersion: tariff.version,
  prompt: "aЯ",
  framingTokens: 2,
  maxOutputTokens: 4,
  maxReasoningTokens: 3,
  ...overrides,
});
const receipt = (key, usage = {}) => ({
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  providerRequestId: key,
  usage: { inputTokens: 4, outputTokens: 3, reasoningTokens: 1, reasoningIncludedInOutput: true, ...usage },
});
const value = (key, usage) => ({ ...receipt(key, usage), value: { synthetic: true } });
const measured = (passes = 1, invocations = 1) => ({
  experimentId: "val_" + "a".repeat(32),
  actualPasses: passes,
  actualInvocations: invocations,
  verdict: "REJECT",
});
const hypothesis = {
  title: "Synthetic mechanism",
  family: "fixture",
  mechanism: "Synthetic observation only",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "no advantage",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
};
async function queue(runs, id, variant, kind = "screening", passes = 1) {
  const h = await addHypothesis(runs, id, hypothesis);
  return planCampaign(runs, id, [
    {
      hypothesisId: h.id,
      kind,
      strategy: "fixture",
      strategyVersion: "fixed",
      ticker: "SBER",
      timeframe: "Day",
      from: kind === "validation" ? "2023-01-01" : "2021-01-01",
      to: kind === "validation" ? "2023-12-31" : "2022-12-31",
      datasetVersion: "fixture-1",
      engineVersion: "fixture",
      parameters: { variant },
      execution: {},
      commissionPercent: 0,
      slippageSteps: 0,
      estimatedPasses: passes,
      payload: {},
    },
  ]);
}

async function fixture(t, groupOverrides = {}) {
  const folder = await mkdtemp(join(tmpdir(), "arc-parent-budget-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const runs = join(folder, "runs"),
    groupId = "research-envelope",
    groupBudget = config(groupOverrides).budget;
  const group = await createBudgetGroup(runs, groupId, groupBudget);
  return {
    runs,
    group,
    groupBudget,
    child: (key, role = "research", cfg = config()) => createLinkedCampaign(runs, groupId, key, cfg, role),
    status: () => sharedBudgetStatus(runs, groupId),
  };
}

test("group creation and child registration are idempotent and conflicts leave no orphan campaign", async (t) => {
  const f = await fixture(t);
  const reopened = await createBudgetGroup(f.runs, f.group.id, f.groupBudget);
  assert.deepEqual(reopened, f.group);
  await assert.rejects(
    createBudgetGroup(f.runs, f.group.id, { ...f.groupBudget, maxIterations: 9 }),
    /Conflicting/,
  );
  const [a, b] = await Promise.all([f.child("child"), f.child("child")]);
  assert.equal(a.id, b.id);
  assert.deepEqual(a.sharedBudget, { groupId: f.group.id, logicalKey: "child", role: "research" });
  await assert.rejects(f.child("child", "final"), /Conflicting/);
  await assert.rejects(f.child("child", "research", config({ maxTokens: 2 })), /Conflicting/);
  assert.equal(await arcDb(f.runs, (db) => db.prepare("SELECT COUNT(*) AS n FROM arc_campaign").get().n), 1);
});

test("two restarted controllers recover one logical child across independent SQLite connections", async (t) => {
  const f = await fixture(t);
  const moduleUrl = new URL("../../dist/integrations/osengine/arc-core.js", import.meta.url).href;
  const script = `const {createBudgetGroup,createLinkedCampaign,addHypothesis}=await import(process.argv[1]);
    const [runs,id,raw,rawHyp]=process.argv.slice(2);
    const config=JSON.parse(raw);
    const group=await createBudgetGroup(runs,id,config.budget);
    const child=await createLinkedCampaign(runs,id,"same-key",config);
    const hyp=await addHypothesis(runs,child.id,JSON.parse(rawHyp));
    console.log(JSON.stringify([group.deadlineUtc,child.id,hyp.id]));`;
  const launch = () =>
    promisify(execFile)(process.execPath, [
      "--input-type=module",
      "-e",
      script,
      moduleUrl,
      f.runs,
      f.group.id,
      JSON.stringify(config()),
      JSON.stringify(hypothesis),
    ]);
  const [first, second] = await Promise.all([launch(), launch()]);
  assert.equal(first.stdout, second.stdout);
  assert.equal(JSON.parse(first.stdout)[0], f.group.deadlineUtc);
  assert.equal((await f.status()).used.hypotheses, 1);
});

test("research children share hypotheses, measured stage usage and independent headroom", async (t) => {
  const f = await fixture(t, {
    maxHypotheses: 3,
    maxBacktestPasses: 5,
    maxExperimentRuns: 4,
    maxIterations: 3,
    stagePassLimits: { screening: 2, detailed: 0, development: 0, independent: 3 },
    independentReserve: { nativeInvocations: 3, queueIterations: 1, hypotheses: 1 },
  });
  const a = await f.child("first"),
    b = await f.child("second"),
    c = await f.child("third"),
    d = await f.child("cohort", "final");
  await queue(f.runs, a.id, 1, "screening", 2);
  const result = await runCampaign(f.runs, a.id, async () => {
    const { native, remaining } = await f.status();
    assert.equal(native.reservedPasses, 2);
    assert.equal(native.reservedInvocations, 1);
    assert.equal(remaining.queueIterations, 2);
    return measured(1);
  });
  assert.equal(result.state, "COMPLETED");
  assert.equal((await f.status()).native.actualPasses, 1);
  await queue(f.runs, b.id, 2);
  const blocked = await runCampaign(f.runs, b.id, async () => assert.fail("borrowed final invocations"));
  assert.equal(blocked.state, "BUDGET_EXHAUSTED");
  await assert.rejects(addHypothesis(f.runs, c.id, hypothesis), /Shared hypothesis/);
  await assert.rejects(queue(f.runs, d.id, 3), /linked campaign role/);
  const { used, remaining, nonFinalUsage, native } = await f.status();
  assert.deepEqual(used, {
    passes: 1,
    nativeInvocations: 1,
    queueIterations: 1,
    hypotheses: 3,
    llmRequests: 0,
    tokens: 0,
    costMicros: 0,
  });
  assert.equal(remaining.nativeInvocations, 3);
  assert.equal(native.reservedPasses, 0);
  assert.deepEqual(nonFinalUsage, { nativeInvocations: 1, queueIterations: 1, hypotheses: 2 });
  assert.equal(native.stagePasses.independent, 0);
});

test("independent queue iteration and stage pass slices bind across campaigns separately", async (t) => {
  for (const cap of [
    {
      maxIterations: 2,
      maxExperimentRuns: 4,
      independentReserve: { nativeInvocations: 1, queueIterations: 1 },
    },
    { maxBacktestPasses: 4, stagePassLimits: { screening: 1, detailed: 0, development: 0, independent: 3 } },
  ]) {
    const f = await fixture(t, cap),
      a = await f.child("a"),
      b = await f.child("b");
    await queue(f.runs, a.id, 1);
    await queue(f.runs, b.id, 2);
    await runCampaign(f.runs, a.id, async () => measured());
    assert.equal((await runCampaign(f.runs, b.id, async () => assert.fail())).state, "BUDGET_EXHAUSTED");
    assert.equal((await f.status()).used.passes, 1);
  }
});

test("unknown native reservation blocks siblings and only verified recovery releases the unused bound", async (t) => {
  const f = await fixture(t),
    a = await f.child("a"),
    b = await f.child("b");
  await queue(f.runs, a.id, 1, "validation", 3);
  await runCampaign(f.runs, a.id, async () => {
    throw Error("lost worker");
  });
  assert.equal((await f.status()).native.reservedInvocations, 3);
  await recoverCampaign(f.runs, a.id, async () => null);
  await assert.rejects(
    runBudgetedLlm(f.runs, b.id, request("blocked"), async () => assert.fail()),
    /Reconcile group/,
  );
  await recoverCampaign(f.runs, a.id, async () => measured(1, 1));
  await recoverCampaign(f.runs, a.id, async () => assert.fail());
  assert.equal((await f.status()).remaining.nativeInvocations, 2);
});

test("LLM ceilings for calls, tokens and microcosts bind across children independently", async (t) => {
  for (const cap of [{ maxLlmRequests: 1 }, { maxTokens: 18 }, { maxApiCost: 0.000032 }]) {
    const f = await fixture(t, cap),
      a = await f.child("a"),
      b = await f.child("b");
    await runBudgetedLlm(f.runs, a.id, request("once"), async () => value("provider"));
    await assert.rejects(
      runBudgetedLlm(f.runs, b.id, request("once"), async () => assert.fail()),
      /idempotency/,
    );
    await assert.rejects(
      runBudgetedLlm(f.runs, b.id, request("another"), async () => assert.fail()),
      /BUDGET_EXHAUSTED/,
    );
    const { llm } = await f.status();
    assert.equal(llm.requests, 1);
    assert.equal(llm.actualTokens, 7);
    assert.equal(llm.actualCostMicros, 11);
  }
});

test("concurrent siblings contend for the same slot; unknown usage stays reserved through recovery", async (t) => {
  const f = await fixture(t, { maxConcurrentAgents: 1 }),
    a = await f.child("a"),
    b = await f.child("b");
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const task = runBudgetedLlm(f.runs, a.id, request("lost"), async () => {
    entered.resolve();
    await release.promise;
    throw Error("lost receipt");
  });
  const failed = assert.rejects(task, /lost receipt/);
  await entered.promise;
  await assert.rejects(
    runBudgetedLlm(f.runs, b.id, request("competing"), async () => assert.fail()),
    /Shared ARC capacity/,
  );
  release.resolve();
  await failed;
  const held = (await f.status()).llm;
  assert.deepEqual(
    [held.pendingLlm, held.uncertainLlm, held.reservedTokens, held.reservedCostMicros],
    [1, 1, 12, 22],
  );
  await assert.rejects(
    runBudgetedLlm(f.runs, b.id, request("competing"), async () => assert.fail()),
    /Reconcile group/,
  );
  await reconcileLlmReservation(f.runs, a.id, "lost", receipt("late"));
  await reconcileLlmReservation(f.runs, a.id, "lost", receipt("late"));
  await runBudgetedLlm(f.runs, b.id, request("competing"), async () => value("another"));
  assert.equal((await f.status()).llm.actualTokens, 14);
});

test("measured native or provider overrun freezes siblings across restarts", async (t) => {
  for (const mode of ["native", "llm"]) {
    const f = await fixture(t),
      a = await f.child("a"),
      b = await f.child("b");
    if (mode === "native") {
      await queue(f.runs, a.id, 1);
      await runCampaign(f.runs, a.id, async () => measured(2));
    } else
      await runBudgetedLlm(f.runs, a.id, request("overrun"), async () =>
        value("overrun", { inputTokens: 6 }),
      );
    assert.match((await f.status()).failure, /ESTIMATE_VIOLATION/);
    await assert.rejects(f.child("fresh"), /failed/);
    await assert.rejects(
      runBudgetedLlm(f.runs, b.id, request("sibling"), async () => assert.fail()),
      /failed/,
    );
  }
});

test("parent deadline interrupts a budgeted ongoing provider call, children cannot restart the clock", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const f = await fixture(t, { maxWallTimeHours: 1 / 3600 }),
    a = await f.child("a");
  let invoked = false;
  await assert.rejects(
    runBudgetedLlm(f.runs, a.id, request("late"), async ({ signal }) => {
      invoked = true;
      t.mock.timers.setTime(start + 2_000);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      throw Error("aborted");
    }),
    /WALL_TIME/,
  );
  assert.equal(invoked, true);
  assert.equal((await f.status()).remaining.wallTimeMs, 0);
  assert.equal((await f.status()).llm.reservedTokens, 12);
  assert.equal((await createBudgetGroup(f.runs, f.group.id, f.groupBudget)).deadlineUtc, f.group.deadlineUtc);
  await assert.rejects(f.child("later"), /expired/);
});

test("reported lineage and actual source jobs both bind final candidates to the research envelope", async (t) => {
  const f = await fixture(t),
    a = await f.child("a"),
    final = await f.child("final", "final"),
    standalone = await createCampaign(f.runs, config());
  await queue(f.runs, a.id, 1);
  await runCampaign(f.runs, a.id, async () => measured());
  const source = measured().experimentId;
  await arcDb(f.runs, (db) => {
    const check = (db, campaign, lineage, refs) =>
      assertFinalBudgetLineage(db, {
        campaign,
        lineage,
        candidates: refs.map((development_run) => ({ development_run })),
      });
    assert.throws(() => check(db, standalone.id, [a.id], []), /retain the shared budget/);
    assert.throws(() => check(db, standalone.id, ["unrelated"], [source]), /retain the shared budget/);
    assert.throws(() => check(db, a.id, [], [source]), /cannot own/);
    assert.doesNotThrow(() => check(db, final.id, [a.id], [source]));
    assert.doesNotThrow(() => check(db, standalone.id, ["legacy-archive"], []));
  });
});

test("unsettled development cannot lose its group between native archive write and queue settlement", async (t) => {
  const f = await fixture(t),
    research = await f.child("research"),
    final = await f.child("final", "final"),
    legacy = await createCampaign(f.runs, config());
  await listExperiments(f.runs);
  await queue(f.runs, research.id, 1, "validation", 3);
  const protocol = {
    campaign: legacy.id,
    lineage: ["legacy"],
    candidates: [{ development_run: measured().experimentId }],
  };
  const done = await runCampaign(f.runs, research.id, async () => {
    await arcDb(f.runs, (db) => {
      db.prepare(
        "INSERT INTO experiment(id, instrument, created_at, kind, status, metrics_json, from_date, to_date) VALUES(?,?,?,'validation','completed','{}','2023-01-01','2023-12-31')",
      ).run(measured().experimentId, "MOEX:SBER", new Date().toISOString());
      for (const target of [legacy, final])
        assert.throws(
          () => assertFinalBudgetLineage(db, { ...protocol, campaign: target.id }),
          /Reconcile pending shared development/,
        );
    });
    return measured();
  });
  assert.equal(done.state, "COMPLETED");
  await arcDb(f.runs, (db) =>
    assert.throws(() => assertFinalBudgetLineage(db, protocol), /retain the shared budget/),
  );
});

test("a separately archived validation inherits the funding group of its calibration ancestors", async (t) => {
  const f = await fixture(t),
    research = await f.child("research"),
    final = await f.child("final", "final"),
    other = await createCampaign(f.runs, config());
  await listExperiments(f.runs);
  await queue(f.runs, research.id, 1, "optimization", 1);
  const opt = `opt_${"b".repeat(32)}`,
    intermediate = `ta_${"2".repeat(32)}`,
    development = `val_${"c".repeat(32)}`;
  const done = await runCampaign(f.runs, research.id, async () => {
    await arcDb(f.runs, (db) => {
      db.prepare(
        "INSERT INTO experiment(id,kind,status,created_at,instrument,metrics_json) VALUES(?,'optimization','completed',?,'SBER','{}')",
      ).run(opt, new Date().toISOString());
    });
    return { ...measured(), experimentId: opt };
  });
  assert.equal(done.state, "COMPLETED");
  await arcDb(f.runs, (db) => {
    const add = db.prepare(
      "INSERT INTO experiment(id,kind,status,created_at,instrument,metrics_json,parent_id) VALUES(?,?,'completed',?,'SBER','{}',?)",
    );
    add.run(intermediate, "backtest", new Date().toISOString(), opt);
    add.run(development, "validation", new Date().toISOString(), intermediate);
    const protocol = {
      campaign: other.id,
      lineage: ["independent"],
      candidates: [{ development_run: development }],
    };
    assert.throws(() => assertFinalBudgetLineage(db, protocol), /retain the shared budget/);
    assert.doesNotThrow(() => assertFinalBudgetLineage(db, { ...protocol, campaign: final.id }));
  });
});

test("child tariffs and runtime limits cannot weaken the frozen parent terms", async (t) => {
  const f = await fixture(t, { maxProcessRssBytes: 100 });
  await assert.rejects(f.child("weak"), /weaken shared runtime/);
  const c = await f.child(
    "strict",
    "research",
    config({ maxProcessRssBytes: 99, llmTariffs: [{ ...tariff, inputMicrosPerMillion: 0 }] }),
  );
  await assert.rejects(
    runBudgetedLlm(f.runs, c.id, request("discount"), async () => assert.fail()),
    /Tariff differs/,
  );
});
