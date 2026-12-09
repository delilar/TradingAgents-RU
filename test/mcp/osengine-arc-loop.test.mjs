import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  campaignStatus,
  createCampaign,
  transitionCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import { prepareResearchLoop, runResearchLoop } from "../../dist/integrations/osengine/arc-loop.js";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";

const config = () => ({
  name: "TEST_ONLY research loop",
  request: "Исследуй трендовые стратегии и причины неудач",
  mode: "STRATEGY_DISCOVERY",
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
    dataset_version: "TEST_ONLY",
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
    maxHypotheses: 3,
    maxExperimentRuns: 3,
    maxBacktestPasses: 3,
    maxIterations: 3,
    maxWallTimeHours: 1,
    maxHypothesisDepth: 2,
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
});
const catalog = () => ({
  transform: "SWITCH_STRATEGY_FAMILY_ON_MEASURED_FAILURE",
  proposals: ["IntersectionOfTwoEma", "CountertrendBollinger"].map((strategy, i) => {
    const fast = 10,
      slow = i ? 2 : 20;
    return {
      mechanism: i
        ? "Mean reversion after band excursions may diversify a failed trend signal"
        : "Price persistence may produce returns after a trend crossover",
      falsification: "Net development returns fail after modeled execution costs",
      evidenceIds: [`ta_${String(i + 1).padStart(32, "0")}`],
      plan: {
        kind: "screening",
        strategy,
        strategyVersion: "TEST_ONLY",
        ticker: "SBER",
        timeframe: "Day",
        from: "2021-01-01",
        to: "2022-12-31",
        datasetVersion: "TEST_ONLY",
        engineVersion: "TEST_ONLY",
        parameters: { fast, slow },
        execution: { capital: 100000, long_only: true },
        commissionPercent: 0.05,
        slippageSteps: 1,
        estimatedPasses: 1,
        payload: {
          ticker: "SBER",
          strategy,
          from: "2021-01-01",
          to: "2022-12-31",
          timeframe: "Day",
          fast,
          slow,
          capital: 100000,
          commission_percent: 0.05,
          slippage_steps: 1,
          source: "osdata",
        },
      },
    };
  }),
});
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-loop-")),
    runs = join(folder, "runs");
  try {
    await listExperiments(runs);
    const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
    for (const p of catalog().proposals) {
      db.prepare("INSERT INTO strategy VALUES(?)").run(p.plan.strategy);
      db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        p.evidenceIds[0],
        "backtest",
        "completed",
        "2026-01-01T00:00:00Z",
        "SBER",
        "MOEX",
        p.plan.strategy,
        null,
        null,
        null,
        "2020-01-01",
        "2020-12-31",
        "Day",
        JSON.stringify(p.plan.parameters),
        '{"net_profit":-1}',
        null,
        null,
      );
    }
    db.close();
    await fn(runs);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
const rejected = (n) => ({
  experimentId: `ta_${String(n + 10).padStart(32, "0")}`,
  actualPasses: 1,
  verdict: "REJECT",
  findings: [{ type: "EXPERIMENTAL_OBSERVATION", metrics: { net_profit: -10, trades: 2 } }],
});

test("automatic loop preregisters reviewed pool, creates reasoned child and completes without ACCEPT", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const done = await runResearchLoop(runs, c.id, catalog(), async (job) => {
      calls++;
      const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
      assert.equal(
        JSON.parse(db.prepare("SELECT blueprint FROM arc_loop WHERE campaign_id=?").get(c.id).blueprint)
          .proposals.length,
        2,
      );
      db.close();
      return rejected(calls);
    });
    assert.equal(calls, 2);
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(done.loop.cursor, 2);
    assert.equal(done.loop.status, "EXHAUSTED_REVIEWED_POOL");
    assert.equal(done.campaign.hypotheses[1].parentId, done.campaign.hypotheses[0].id);
    assert.match(done.campaign.hypotheses[1].body.evolutionReason, /measured limitations/);
    assert.equal(done.campaign.budget.actualPasses, 2);
    const repeated = await runResearchLoop(runs, c.id, catalog(), async () => {
      throw Error("No repeat");
    });
    assert.equal(repeated.campaign.jobs.length, 2);
  }));
test("automatic loop refuses blueprint enlargement and unobserved parameter guesses", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      input = catalog();
    await prepareResearchLoop(runs, c.id, input);
    const changed = structuredClone(input);
    changed.proposals[1].mechanism += " changed";
    await assert.rejects(prepareResearchLoop(runs, c.id, changed), /immutable/);
    const c2 = await createCampaign(runs, config()),
      guessed = catalog();
    guessed.proposals[0].plan.parameters.fast = 11;
    guessed.proposals[0].plan.payload.fast = 11;
    await assert.rejects(prepareResearchLoop(runs, c2.id, guessed), /archived scalar/);
  }));
test("automatic loop stops rather than claiming non-failure proves a reason to evolve", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const done = await runResearchLoop(runs, c.id, catalog(), async () => {
      calls++;
      return {
        ...rejected(1),
        verdict: "NEEDS_MORE_TESTING",
        findings: [{ metrics: { net_profit: 20, trades: 100 } }],
      };
    });
    assert.equal(calls, 1);
    assert.equal(done.loop.status, "STOPPED_NO_MEASURED_FAILURE");
    assert.equal(done.campaign.state, "COMPLETED");
  }));
test("ambiguous external work remains paused and never triggers another hypothesis", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const first = await runResearchLoop(runs, c.id, catalog(), async () => {
      calls++;
      throw Error("Disconnected");
    });
    assert.equal(first.campaign.state, "PAUSED");
    const next = await runResearchLoop(runs, c.id, catalog(), async () => {
      calls++;
      return rejected(2);
    });
    assert.equal(next.loop.status, "RECONCILIATION_REQUIRED");
    assert.equal(calls, 1);
    assert.equal((await campaignStatus(runs, c.id)).hypotheses.length, 1);
  }));
test("automatic loop critic rejects unknown evidence and sealed development windows", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      bad = catalog();
    bad.proposals[0].evidenceIds = ["not-archived"];
    await assert.rejects(prepareResearchLoop(runs, c.id, bad), /critic/);
    await recordDataExposure(runs, {
      campaign: "sealed-test",
      actor: "independent",
      instrument: "SBER",
      from: "2021-01-01",
      to: "2022-12-31",
      purpose: "SEALED_FINAL",
      evidence: "TEST_ONLY",
    });
    await assert.rejects(prepareResearchLoop(runs, c.id, catalog()), /sealed/);
  }));

test("automatic loop honors external pause and recovers settled cursor after restart without repetition", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config());
    let calls = 0;
    const paused = await runResearchLoop(runs, c.id, catalog(), async () => {
      calls++;
      await transitionCampaign(runs, c.id, "pause");
      return rejected(calls);
    });
    assert.equal(paused.campaign.state, "PAUSED");
    assert.equal(paused.loop.cursor, 0);
    assert.equal(calls, 1);
    const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
    db.prepare("UPDATE arc_campaign SET state='PAUSING' WHERE id=?").run(c.id);
    db.close();
    const done = await runResearchLoop(runs, c.id, catalog(), async () => rejected(++calls));
    assert.equal(done.campaign.state, "COMPLETED");
    assert.equal(calls, 2);
    assert.equal(done.loop.cursor, 2);
  }));

test("loop uses exact partition pin while collection label cannot substitute for candle hash", () =>
  fixture(async (runs) => {
    const cfg = config(),
      hash = `sha256:${"a".repeat(64)}`;
    cfg.protocol.dataset_version = "frozen-collection-v1";
    cfg.protocol.dataset_pins = [
      { ticker: "SBER", timeframe: "Day", from: "2021-01-01", to: "2022-12-31", dataset_version: hash },
    ];
    const c = await createCampaign(runs, cfg),
      input = catalog();
    for (const p of input.proposals) p.plan.datasetVersion = hash;
    assert.equal(
      (await prepareResearchLoop(runs, c.id, input)).blueprint.proposals[0].plan.datasetVersion,
      hash,
    );
    const c2 = await createCampaign(runs, cfg),
      bad = catalog();
    for (const p of bad.proposals) p.plan.datasetVersion = "frozen-collection-v1";
    await assert.rejects(prepareResearchLoop(runs, c2.id, bad), /frozen research protocol/);
  }));

for (const sparse of [false, true])
  test("measured pilot changes actual next plan after " + (sparse ? "sparse trades" : "net loss"), () =>
    fixture(async (runs) => {
      const cfg = config();
      cfg.instruments.push("LKOH");
      const c = await createCampaign(runs, cfg);
      const input = catalog();
      input.transform = "MEASURED_CONSTRAINT_V2";
      const fork = structuredClone(input.proposals[0]);
      fork.plan.ticker = "LKOH";
      fork.plan.payload.ticker = "LKOH";
      input.proposals.push(fork);
      const order = [];
      const invoke = async (job) => {
        order.push([job.plan.strategy, job.plan.ticker]);
        return {
          ...rejected(order.length),
          verdict: "NEEDS_MORE_TESTING",
          findings: [
            {
              metrics: {
                net_profit: order.length === 1 && !sparse ? -2 : 5,
                trades: order.length === 1 && sparse ? 1 : 100,
              },
            },
          ],
        };
      };
      const done = await runResearchLoop(runs, c.id, input, invoke);
      assert.equal(done.loop.status, "STOPPED_NO_MEASURED_FAILURE");
      assert.deepEqual(order, [
        ["IntersectionOfTwoEma", "SBER"],
        sparse ? ["IntersectionOfTwoEma", "LKOH"] : ["CountertrendBollinger", "SBER"],
      ]);
      assert.equal(done.campaign.hypotheses[1].body.sources.includes(rejected(1).experimentId), true);
    }),
  );
