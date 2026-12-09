import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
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
  developmentDataAllowed,
  recordDataExposure,
} from "../../dist/integrations/osengine/data-exposure.js";
import { saveWorkflowReport } from "../../dist/integrations/osengine/experiment-store.js";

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
  return { runs, id: c.id, hypId: hyp.id, input };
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
    const done = await runArcGenerationCycle(f.runs, f.id, async (w, j) => {
      const p = j.plan,
        wid = native("workflow", 1),
        initial = native("ta", 1),
        opt = native("opt", 2),
        val = native("val", 3);
      const ids = [native("ta", 4), native("ta", 5), native("ta", 6)];
      const generated = {
        id: p.parameters.generated_id,
        class_name: p.strategy,
        source_sha256: p.strategyVersion.slice(7),
        execution: "HISTORICAL_ONLY",
        status: "registered",
      };
      await saveWorkflowReport(f.runs, wid, {
        plan: w,
        arc_owner: { campaignId: f.id, jobId: j.id },
        result: { status: "completed", generated, initial, calibration: opt, validation: val },
      });
      const wrong = native("workflow", 2);
      await saveWorkflowReport(f.runs, wrong, {
        plan: w,
        arc_owner: { campaignId: f.id, jobId: "job_other" },
        result: { status: "completed", generated, initial, calibration: opt, validation: val },
      });
      await assert.rejects(reconcileArcGenerationCycle(f.runs, p, wrong, j.id), /workflow reservation owner/);
      const db = new DatabaseSync(join(dirname(f.runs), "experiments.sqlite"));
      try {
        function archive(id, kind, window, files, parent = null) {
          db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
            id,
            kind,
            "completed",
            new Date().toISOString(),
            "SBER",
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
        const data = (ver) => ({ ticker: "SBER", timeframe: "Day", sha256: ver.slice(7) });
        const spec = (win, fast, commission, slippage) => ({
          ticker: "SBER",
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
            { name: "fast SMA period", value: fast },
            { name: "slow SMA period", value: 30 },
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
              verdict: none ? "NEEDS_MORE_TESTING" : "ACCEPT",
              scenarios: none ? [] : ids.map((run, i) => ({ run, name: names[i], status: "completed" })),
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
    });
    assert.equal(done.state, "COMPLETED", JSON.stringify(done.jobs));
    assert.equal(done.budget.actualPasses, none ? 5 : 12);
    assert.equal(done.budget.actualInvocations, none ? 2 : 5);
    assert.equal(JSON.parse(done.jobs[0].result).verdict, "NEEDS_MORE_TESTING");
  });
