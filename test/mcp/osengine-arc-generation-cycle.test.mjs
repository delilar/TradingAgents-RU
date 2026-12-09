import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import { runCompoundResearchPilot } from "../../dist/integrations/osengine/arc-compound-pilot.js";
import {
  addHypothesis,
  campaignStatus,
  createCampaign,
  recoverCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  hasArcGenerationCycle,
  planArcGenerationCycle,
  reconcileArcGenerationCycle,
  runArcGenerationCycle,
} from "../../dist/integrations/osengine/arc-generation-cycle.js";
import {
  nativeAdaptiveStatus,
  prepareNativeAdaptive,
  previewNativeAdaptive,
  recoverNativeAdaptive,
  runTestOnlyNativeAdaptive,
  transitionNativeAdaptive,
} from "../../dist/integrations/osengine/arc-native-adaptive.js";
import {
  developmentDataAllowed,
  recordDataExposure,
} from "../../dist/integrations/osengine/data-exposure.js";
import { listExperiments, saveWorkflowReport } from "../../dist/integrations/osengine/experiment-store.js";
import { generatedProfile } from "../../dist/integrations/osengine/generated-profile.js";

const disc = { from: "2021-01-01", to: "2022-12-31" },
  dev = { from: "2023-01-01", to: "2023-12-31" };
const h = (x) => "sha256:" + x.repeat(64),
  did = h("a"),
  vid = h("b");
const native = (prefix, n) => prefix + "_" + String(n).padStart(32, "0");
async function fixture(t, budget = {}, engineVersion = "fixture") {
  const root = await mkdtemp(join(tmpdir(), "ta-generation-arc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const cfg = {
    name: "Synthetic generation",
    request: "Test compound generation workflow only",
    mode: "STRATEGY_DISCOVERY",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "gen",
      version: 1,
      discovery: disc,
      development: dev,
      holdout: null,
      data_source: "TEST_ONLY",
      dataset_version: "collection",
      engine_version: engineVersion,
      dataset_pins: [
        { ticker: "SBER", timeframe: "Day", ...disc, dataset_version: did },
        { ticker: "SBER", timeframe: "Day", ...dev, dataset_version: vid },
      ],
      commission_percent: 0.1,
      slippage_steps: 1,
      benchmark: "cash",
      min_closed_trades: 2,
      max_drawdown_percent: 20,
      min_profit_factor: 1.2,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: 1,
      maxExperimentRuns: 5,
      maxBacktestPasses: 12,
      maxIterations: 1,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 0,
      ...budget,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
  const c = await createCampaign(runs, cfg);
  const hyp = await addHypothesis(runs, c.id, {
    title: "Test-only generation",
    family: "fixture",
    mechanism: "Synthetic generated strategy only",
    features: ["SMA"],
    entryRule: "cross above",
    exitRule: "cross below",
    falsification: "synthetic failure",
    requiredData: ["OHLCV"],
    author: "TEST_ONLY",
    modelVersion: null,
    promptVersion: null,
    sources: [],
    evidence: "USER_HYPOTHESIS",
  });
  const input = {
    discovery_dataset_path: join(root, "discovery.txt"),
    discovery_dataset_version: did,
    development_dataset_path: join(root, "development.txt"),
    development_dataset_version: vid,
    workflow: {
      generation: {
        hypothesis: "Test-only synthetic generated strategy",
        model: "sma_cross",
        force_new: true,
        compile: true,
        register: true,
      },
      calibration: {
        ticker: "SBER",
        ...disc,
        fast: { start: 10, stop: 11, step: 1 },
        slow: { start: 30, stop: 30, step: 1 },
        capital: 10000,
        commission_percent: 0.1,
        slippage_steps: 1,
        phases: { iterations: 2, out_of_sample_percent: 30, last_in_sample: false },
        filters: { min_trades: 2 },
      },
      control: {
        ...dev,
        min_trades: 2,
        max_drawdown_percent: 20,
        commission_stress_multiplier: 2,
        extra_slippage_steps: 1,
      },
    },
  };
  return { runs, id: c.id, hypId: hyp.id, input, cfg };
}
test("operator compound route checks native pins before reservation; generic start cannot bypass controller", async (t) => {
  const f = await fixture(t);
  await runArcCommand({}, f.runs, {
    operation: "generation-cycle-plan",
    campaign: f.id,
    input: { hypothesis_id: f.hypId, cycle: f.input },
  });
  await assert.rejects(
    runArcCommand({}, f.runs, { operation: "start", campaign: f.id }),
    /compound generation adapter/,
  );
  await assert.rejects(
    runArcCommand({}, f.runs, { operation: "generation-cycle-run", campaign: f.id }),
    /Pinned isolated native engine/,
  );
  const state = await campaignStatus(f.runs, f.id);
  assert.equal(state.jobs[0].state, "QUEUED");
  assert.equal(state.budget.reservedInvocations, 0);
  assert.equal(state.budget.reservedPasses, 0);
});

test("compound preflight records both research intervals before attempting pinned candle reads", async (t) => {
  const bytes = "TEST_ONLY native bytes";
  const version = `2.0.2.0+sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const f = await fixture(t, {}, version);
  const engine = join(dirname(f.runs), "OsEngine.dll"),
    data = join(dirname(f.runs), "Data");
  await mkdir(data);
  await writeFile(engine, bytes);
  await planArcGenerationCycle(f.runs, f.id, f.hypId, f.input);
  await assert.rejects(
    runArcCommand(
      { OSENGINE_TESTER_ISOLATED: "1", OSENGINE_BINARY_FILE: engine, OSENGINE_LOCAL_DATA_DIR: data },
      f.runs,
      { operation: "generation-cycle-run", campaign: f.id },
    ),
  );
  // Even a failed local file preflight is conservatively exposed, never silently re-used as final.
  for (const interval of [disc, dev]) {
    assert.equal(await developmentDataAllowed(f.runs, "SBER", interval.from, interval.to), true);
    await assert.rejects(
      recordDataExposure(f.runs, {
        campaign: "new-final",
        actor: "final",
        instrument: "SBER",
        ...interval,
        purpose: "SEALED_FINAL",
        evidence: "TEST_ONLY",
      }),
      /already exposed/,
    );
  }
  const s = await campaignStatus(f.runs, f.id);
  assert.equal(s.budget.reservedPasses, 0);
  assert.equal(s.jobs[0].state, "QUEUED");
});

test("generation compound planner freezes both partitions, generation identity and five native invocations", async (t) => {
  const f = await fixture(t);
  assert.equal(await hasArcGenerationCycle(f.runs, f.id), false);
  await assert.rejects(
    planArcGenerationCycle(f.runs, f.id, f.hypId, { ...f.input, development_dataset_version: h("c") }),
    /dataset pins/,
  );
  const low = await fixture(t, { maxExperimentRuns: 4 });
  await assert.rejects(planArcGenerationCycle(low.runs, low.id, low.hypId, low.input), /budget/);
  await planArcGenerationCycle(f.runs, f.id, f.hypId, f.input);
  assert.equal(await hasArcGenerationCycle(f.runs, f.id), true);
  const result = await runArcGenerationCycle(f.runs, f.id, async (_w, job) => {
    const state = await campaignStatus(f.runs, f.id);
    assert.equal(state.budget.reservedPasses, 12);
    assert.equal(state.budget.reservedInvocations, 5);
    assert.match(job.plan.strategy, /^TA_Gen_/);
    assert.match(job.plan.strategyVersion, /^sha256:/);
    throw Error("mock worker disconnected");
  });
  assert.equal(result.state, "PAUSED");
  assert.equal(result.jobs[0].state, "UNCERTAIN");
  assert.equal(result.budget.reservedPasses, 12);
  await assert.rejects(
    recoverCampaign(f.runs, f.id, async () => ({
      experimentId: native("val", 5),
      actualPasses: 12,
      actualInvocations: 5,
      verdict: "REJECT",
    })),
    /archived workflow ID/,
  );
});
for (const none of [false, true])
  test(`test-only compound archive reconciliation: ${none ? "no eligible candidate" : "all stresses, never ACCEPT"}`, async (t) => {
    const f = await fixture(t);
    await planArcGenerationCycle(f.runs, f.id, f.hypId, f.input);
    const done = await runArcGenerationCycle(f.runs, f.id, (w, j) => measuredWorkflow(f.runs, w, j, none));
    assert.equal(done.state, "COMPLETED", JSON.stringify(done.jobs));
    assert.equal(done.budget.actualPasses, none ? 5 : 12);
    assert.equal(done.budget.actualInvocations, none ? 2 : 5);
    assert.equal(JSON.parse(done.jobs[0].result).verdict, "NEEDS_MORE_TESTING");
  });

async function measuredWorkflow(runs, w, j, none = false, offset = 0, observed) {
  const numbered = (prefix, n) => native(prefix, offset + n);
  const p = j.plan,
    wid = numbered("workflow", 1),
    initial = numbered("ta", 1),
    opt = numbered("opt", 2),
    val = numbered("val", 3);
  const ids = [numbered("ta", 4), numbered("ta", 5), numbered("ta", 6)];
  const generated = {
    id: p.parameters.generated_id,
    class_name: p.strategy,
    source_sha256: p.strategyVersion.slice(7),
    execution: "HISTORICAL_ONLY",
    status: "registered",
  };
  await saveWorkflowReport(runs, wid, {
    plan: w,
    arc_owner: { campaignId: j.campaignId, jobId: j.id },
    result: { status: "completed", generated, initial, calibration: opt, validation: val },
  });
  const wrong = numbered("workflow", 2);
  await saveWorkflowReport(runs, wrong, {
    plan: w,
    arc_owner: { campaignId: j.campaignId, jobId: "job_other" },
    result: { status: "completed", generated, initial, calibration: opt, validation: val },
  });
  await assert.rejects(reconcileArcGenerationCycle(runs, p, wrong, j.id), /workflow reservation owner/);
  const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
  try {
    function archive(id, kind, window, files, parent = null) {
      db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id,
        kind,
        "completed",
        new Date().toISOString(),
        w.calibration.ticker,
        "MOEX",
        null,
        p.strategyVersion,
        p.engineVersion,
        "V2",
        window.from,
        window.to,
        "Day",
        "{}",
        "{}",
        null,
        parent,
      );
      for (const [name, value] of Object.entries(files)) {
        const body = JSON.stringify(value);
        db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
          id,
          name,
          createHash("sha256").update(body).digest("hex"),
          body,
        );
      }
    }
    const data = (ver) => ({ ticker: w.calibration.ticker, timeframe: "Day", sha256: ver.slice(7) });
    const spec = (win, fast, commission, slippage) => ({
      ticker: w.calibration.ticker,
      ...win,
      capital: 10000,
      fast,
      slow: 30,
      commission_percent: commission,
      slippage_steps: slippage,
      source: "osdata",
      generated_id: generated.id,
    });
    archive(initial, "backtest", disc, {
      "dataset.json": data(did),
      "request.json": { strategy: p.strategy, spec: spec(disc, 10, 0.1, 1) },
    });
    const phases = [
      { type: "InSample", time_start: "2021-01-01T00:00:00", time_end: "2021-06-30T00:00:00", days: 180 },
      {
        type: "OutOfSample",
        time_start: "2021-07-01T00:00:00",
        time_end: "2021-12-31T00:00:00",
        days: 180,
      },
      { type: "InSample", time_start: "2022-01-01T00:00:00", time_end: "2022-06-30T00:00:00", days: 180 },
      {
        type: "OutOfSample",
        time_start: "2022-07-01T00:00:00",
        time_end: "2022-12-31T00:00:00",
        days: 180,
      },
    ];
    const row = (fast) => ({
      parameters: [
        { name: generatedProfile(generated.id).axes[0], value: fast },
        { name: generatedProfile(generated.id).axes[1], value: 30 },
        { name: "Regime", value: "OnlyLong" },
        { name: "Volume", value: 1 },
      ],
      positions_count: none ? 0 : 3,
      total_profit: 10,
      total_profit_percent: 0.1,
      max_draw_down: -1,
      profit_factor: 2,
      sharp_ratio: 0.1,
    });
    archive(opt, "optimization", disc, {
      "dataset.json": data(did),
      "request.json": {
        ...w.calibration,
        generated_id: generated.id,
        hypothesis: w.generation.hypothesis,
      },
      "optimizer-config.json": { phases },
      "osoptimizer-report.json": {
        is_partial: false,
        fazes_count: 4,
        reports_count: none ? 4 : 8,
        fazes: phases.map((p) => ({
          ...p,
          reports: none && p.type === "OutOfSample" ? [] : [row(10), row(11)],
        })),
      },
    });
    const names = ["base", "higher_commission", "higher_slippage"];
    archive(
      val,
      "validation",
      dev,
      {
        "plan.json": { ...w.control, calibration_run: opt },
        "summary.json": {
          status: "completed",
          calibration_run: opt,
          verdict: none ? "NEEDS_MORE_TESTING" : observed ? "REJECT" : "ACCEPT",
          scenarios: none
            ? []
            : ids.map((run, i) => ({ run, name: names[i], status: "completed", ...observed })),
        },
      },
      opt,
    );
    if (!none)
      ids.forEach((id, i) => {
        archive(id, "backtest", dev, {
          "dataset.json": data(vid),
          "request.json": {
            strategy: p.strategy,
            spec: spec(dev, 10, i === 1 ? 0.2 : 0.1, i === 2 ? 2 : 1),
          },
        });
      });
  } finally {
    db.close();
  }
  return wid;
}

for (const depth of [0, 2])
  test(
    "TEST_ONLY compound cycles respect depth " + depth + " and evolve from base measurements",
    async (t) => {
      const f = await fixture(t);
      await listExperiments(f.runs);
      const prior = native("ta", 999);
      const db = new DatabaseSync(join(dirname(f.runs), "experiments.sqlite"));
      db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        prior,
        "backtest",
        "completed",
        "2020-12-31",
        "SBER",
        "MOEX",
        null,
        null,
        null,
        null,
        "2020-01-01",
        "2020-12-31",
        "Day",
        "{}",
        '{"net_profit":-1}',
        null,
        null,
      );
      db.close();
      const cfg = structuredClone(f.cfg);
      Object.assign(cfg.budget, {
        maxHypotheses: 3,
        maxIterations: 3,
        maxExperimentRuns: 15,
        maxBacktestPasses: 36,
        maxHypothesisDepth: depth,
        deadlineUtc: new Date(Date.now() + 3600000).toISOString(),
      });
      cfg.instruments.push("LKOH");
      cfg.protocol.dataset_pins.push(...cfg.protocol.dataset_pins.map((pin) => ({ ...pin, ticker: "LKOH" })));
      const pilot = {
        version: "TEST_ONLY_COMPOUND_EVOLUTION_V1",
        limits: { iterations: 3, initial: 3, optimization: 24, validation: 9, invocations: 15 },
        candidates: [],
      };
      for (const [model, ticker] of [
        ["sma_cross", "SBER"],
        ["price_channel", "SBER"],
        ["sma_cross", "LKOH"],
        ["price_channel", "LKOH"],
      ]) {
        const member = await createCampaign(f.runs, cfg);
        const cycle = structuredClone(f.input);
        cycle.workflow.generation.model = model;
        cycle.workflow.calibration.ticker = ticker;
        const mechanism =
          model === "sma_cross"
            ? "Directional persistence could survive modeled costs"
            : "Channel breakout returns could survive modeled costs";
        cycle.workflow.generation.hypothesis = mechanism;
        const hypothesis = {
          title: model + " " + ticker,
          family: model,
          mechanism,
          features: [model],
          entryRule: "Closed bar signal",
          exitRule: "Opposite signal",
          falsification: "Nonpositive returns after costs",
          requiredData: ["OHLCV"],
          author: "TEST_ONLY",
          modelVersion: null,
          promptVersion: "v1",
          sources: [prior],
          evidence: "USER_HYPOTHESIS",
        };
        pilot.candidates.push({ campaign: member.id, hypothesis, cycle });
      }
      const order = [];
      const invoke = async (w, j) => {
        order.push([w.generation.model, w.calibration.ticker]);
        const observed = {
          metrics: { net_profit: order.length === 2 ? -1 : 4 },
          equity: { reconciled: true, closed_trades: order.length === 1 ? 1 : 10, drawdown_percent: 1 },
        };
        return measuredWorkflow(f.runs, w, j, false, 100 * order.length, observed);
      };
      await assert.rejects(
        runCompoundResearchPilot(f.runs, { ...pilot, limits: { ...pilot.limits, optimization: 20 } }, invoke),
        /stage budget/,
      );
      const paused = await runCompoundResearchPilot(f.runs, pilot, invoke, 1);
      if (depth === 0) {
        assert.equal(paused.status, "HYPOTHESIS_DEPTH_EXHAUSTED");
        assert.equal(paused.history.length, 1);
        assert.equal((await campaignStatus(f.runs, pilot.candidates[2].campaign)).jobs.length, 0);
        assert.deepEqual(
          await runCompoundResearchPilot(f.runs, pilot, () => {
            throw Error("repeated dispatch");
          }),
          paused,
        );
        return;
      }
      assert.equal(paused.status, "PAUSED_AT_BOUNDARY", JSON.stringify(paused));
      const changed = structuredClone(pilot);
      changed.candidates.reverse();
      await assert.rejects(runCompoundResearchPilot(f.runs, changed, invoke), /immutable/);
      const done = await runCompoundResearchPilot(f.runs, pilot, invoke);
      assert.equal(done.status, "ITERATION_LIMIT", JSON.stringify(done));
      assert.deepEqual(order, [
        ["sma_cross", "SBER"],
        ["sma_cross", "LKOH"],
        ["price_channel", "LKOH"],
      ]);
      assert.deepEqual(
        done.history.map((h) => h.diagnosis),
        ["LOW_TRADE_COUNT", "RETURN_OR_DRAWDOWN_FAILURE", "NO_MEASURED_FAILURE"],
      );
      assert.equal(
        done.history.reduce((sum, h) => sum + h.passes, 0),
        36,
      );
      assert.equal(
        done.history.reduce((sum, h) => sum + h.invocations, 0),
        15,
      );
      const child = await campaignStatus(f.runs, done.history[1].campaign);
      assert.ok(child.hypotheses[0].body.sources.includes(done.history[0].experiment));
      assert.ok(child.hypotheses[0].body.sources.includes(done.history[0].scenario));
      assert.equal((await campaignStatus(f.runs, pilot.candidates[1].campaign)).jobs.length, 0);
      assert.deepEqual(
        await runCompoundResearchPilot(f.runs, pilot, () => {
          throw Error("repeated dispatch");
        }),
        done,
      );
    },
  );

async function adaptiveFixture(t) {
  const f = await fixture(t),
    cfg = structuredClone(f.cfg);
  cfg.name = "Adaptive TEST_ONLY";
  cfg.instruments = ["SBER", "LKOH"];
  cfg.protocol.dataset_pins.push(...cfg.protocol.dataset_pins.map((x) => ({ ...x, ticker: "LKOH" })));
  cfg.budget = {
    ...cfg.budget,
    maxHypotheses: 4,
    maxExperimentRuns: 16,
    maxBacktestPasses: 40,
    maxIterations: 4,
    maxHypothesisDepth: 2,
    deadlineUtc: new Date(Date.now() + 3600000 - 10000).toISOString(),
    stagePassLimits: { screening: 3, detailed: 24, development: 9, independent: 4 },
    independentReserve: { nativeInvocations: 1, queueIterations: 1, hypotheses: 1 },
  };
  const axes = { fast: { start: 10, stop: 11, step: 1 }, slow: { start: 30, stop: 30, step: 1 } };
  const spec = {
    config: cfg,
    datasets: cfg.instruments.map((ticker) => ({
      ticker,
      discovery: { path: f.input.discovery_dataset_path, version: did },
      development: { path: f.input.development_dataset_path, version: vid },
    })),
    families: [
      { model: "sma_cross", ...axes },
      { model: "price_channel", ...axes },
    ],
    capital: 10000,
    calibration_min_trades: 2,
    commission_stress_multiplier: 2,
    extra_slippage_steps: 1,
    maxIterations: 3,
  };
  return { f, spec };
}

test("ADR-0015 adaptive controller creates linked jobs lazily from settled measurements and pauses safely", async (t) => {
  const { f, spec } = await adaptiveFixture(t);
  const plan = await previewNativeAdaptive(f.runs, spec);
  assert.equal(plan.classification, "TEST_ONLY");
  await assert.rejects(prepareNativeAdaptive(f.runs, spec, "f".repeat(64)), /changed/);
  const campaign = await prepareNativeAdaptive(f.runs, spec, plan.preview_hash);
  assert.equal(campaign.steps.length, 0);
  let dispatched = 0;
  const invoke = async (w, j) => {
    dispatched++;
    const observed =
      dispatched === 1
        ? { metrics: { net_profit: 1 }, equity: { reconciled: true, closed_trades: 1, drawdown_percent: 1 } }
        : dispatched === 2
          ? {
              metrics: { net_profit: -1 },
              equity: { reconciled: true, closed_trades: 10, drawdown_percent: 1 },
            }
          : {
              metrics: { net_profit: 4 },
              equity: { reconciled: true, closed_trades: 10, drawdown_percent: 1 },
            };
    return measuredWorkflow(f.runs, w, j, false, 100 * dispatched, observed);
  };
  const paused = await runTestOnlyNativeAdaptive(f.runs, campaign.id, invoke, 1);
  assert.equal(paused.state, "PAUSED");
  assert.equal(paused.steps[0].result.diagnosis, "LOW_TRADE_COUNT");
  assert.equal(dispatched, 1);
  await assert.rejects(
    runArcCommand({}, f.runs, { operation: "generation-cycle-run", campaign: paused.steps[0].campaign }),
    /owning adaptive/,
  );
  await transitionNativeAdaptive(f.runs, campaign.id, "resume");
  const complete = await runTestOnlyNativeAdaptive(f.runs, campaign.id, invoke, 3);
  assert.equal(complete.state, "COMPLETED");
  assert.deepEqual(
    complete.steps.map((x) => [x.result.model, x.result.ticker, x.result.diagnosis]),
    [
      ["sma_cross", "SBER", "LOW_TRADE_COUNT"],
      ["sma_cross", "LKOH", "RETURN_OR_DRAWDOWN_FAILURE"],
      ["price_channel", "LKOH", "NO_MEASURED_FAILURE"],
    ],
  );
  assert.equal(complete.budget.used.passes, 36);
  assert.equal(complete.budget.used.nativeInvocations, 15);
  assert.equal(dispatched, 3);
  assert.equal((await nativeAdaptiveStatus(f.runs, campaign.id)).permits_admission, false);
  assert.equal(
    (await runArcCommand({}, f.runs, { operation: "native-adaptive-report", campaign: campaign.id })).state,
    "COMPLETED",
  );
  await assert.rejects(runTestOnlyNativeAdaptive(f.runs, campaign.id, invoke, 3), /not ready/);
  assert.equal(dispatched, 3);
});

for (const disposition of ["completed", "missing", "failed", "ambiguous", "changed"]) {
  test("ADR-0016 offline adaptive recovery with " + disposition + " workflow receipt", async (t) => {
    const { f, spec } = await adaptiveFixture(t);
    const plan = await previewNativeAdaptive(f.runs, spec);
    const campaign = await prepareNativeAdaptive(f.runs, spec, plan.preview_hash);
    let attempts = 0;
    await assert.rejects(
      runTestOnlyNativeAdaptive(f.runs, campaign.id, async (w, j) => {
        attempts++;
        if (disposition === "missing") throw Error("Fixture owner lost before receipt");
        if (disposition === "failed")
          await saveWorkflowReport(f.runs, native("workflow", 20), {
            arc_owner: { jobId: j.id, campaignId: j.campaignId },
            failure: { status: "failed" },
          });
        else {
          const wid = await measuredWorkflow(f.runs, w, j);
          const db = new DatabaseSync(join(dirname(f.runs), "experiments.sqlite"));
          try {
            if (disposition === "ambiguous")
              db.prepare(
                "INSERT INTO agent_report SELECT ?,created_at,body FROM agent_report WHERE id=?",
              ).run(native("workflow", 77), wid);
            if (disposition === "changed")
              db.prepare(
                "UPDATE agent_report SET body=json_set(body,'$.plan.control.min_trades',99) WHERE id=?",
              ).run(wid);
          } finally {
            db.close();
          }
        }
        throw Error("Fixture owner lost after external operation");
      }),
    );
    const pending = await nativeAdaptiveStatus(f.runs, campaign.id),
      childId = pending.steps[0].campaign;
    assert.equal(pending.state, "RECONCILIATION_REQUIRED");
    const before = await campaignStatus(f.runs, childId);
    assert.equal(before.jobs[0].state, "UNCERTAIN");
    assert.equal(before.budget.reservedPasses, 12);
    // A live or reused PID must block even a complete archive receipt.
    const db = new DatabaseSync(join(dirname(f.runs), "experiments.sqlite"));
    try {
      db.prepare("UPDATE arc_native_adaptive SET driver=? WHERE id=?").run(
        JSON.stringify({ pid: process.pid, token: "fixture" }),
        campaign.id,
      );
      await assert.rejects(recoverNativeAdaptive(f.runs, campaign.id), /driver may still exist/);
      const deadOwner = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
      assert.equal(deadOwner.status, 0);
      db.prepare("UPDATE arc_native_adaptive SET state='RUNNING',driver=? WHERE id=?").run(
        JSON.stringify({ pid: deadOwner.pid, token: "lost-fixture" }),
        campaign.id,
      );
      db.prepare("UPDATE arc_job SET state='RUNNING' WHERE id=?").run(before.jobs[0].id);
      db.prepare("UPDATE arc_campaign SET state='RUNNING' WHERE id=?").run(childId);
    } finally {
      db.close();
    }
    if (disposition === "completed") {
      const ready = await recoverNativeAdaptive(f.runs, campaign.id);
      assert.equal(ready.state, "PAUSED");
      assert.equal(ready.active_driver, false);
      assert.equal((await campaignStatus(f.runs, childId)).state, "COMPLETED");
      await recoverNativeAdaptive(f.runs, campaign.id);
      await transitionNativeAdaptive(f.runs, campaign.id, "resume");
      const done = await runTestOnlyNativeAdaptive(f.runs, campaign.id, () =>
        assert.fail("repeated dispatch"),
      );
      assert.equal(done.steps[0].result.child, childId);
      assert.equal(done.budget.used.passes, 12);
    } else {
      await assert.rejects(recoverNativeAdaptive(f.runs, campaign.id));
      await assert.rejects(transitionNativeAdaptive(f.runs, campaign.id, "resume"));
      const still = await campaignStatus(f.runs, childId);
      assert.equal(still.jobs[0].state, "UNCERTAIN");
      assert.equal(still.budget.reservedPasses, 12);
      assert.equal(still.budget.reservedInvocations, 5);
      const locked = new DatabaseSync(join(dirname(f.runs), "experiments.sqlite"));
      try {
        assert.equal(
          locked.prepare("SELECT job_id FROM arc_resource WHERE name='osengine'").get().job_id,
          still.jobs[0].id,
        );
      } finally {
        locked.close();
      }
    }
    assert.equal(attempts, 1);
  });
}
