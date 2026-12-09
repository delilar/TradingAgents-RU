import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { arcTools } from "../../dist/integrations/osengine/arc-chat.js";
import { arcCommandInput, runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import {
  addHypothesis,
  arcFingerprint,
  campaignReport,
  campaignStatus,
  createBudgetGroup,
  createCampaign,
  createLinkedCampaign,
  planCampaign,
  runCampaign,
  sharedBudgetStatus,
  transitionCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import {
  NATIVE_MARKET_STRESS_MODEL,
  VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES,
  verifyNativeMarketStressMode,
} from "../../dist/integrations/osengine/execution-model.js";
import { getExperimentArtifact, listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import { hasFinalAdmission } from "../../dist/integrations/osengine/final-admission.js";
import { loadFinalEvidence } from "../../dist/integrations/osengine/final-evidence.js";
import { finalProtocol, prepareFinalCandidate } from "../../dist/integrations/osengine/final-registry.js";
import {
  assessFinalWorkflow,
  authorizeFinalWorkflow,
  freezeFinalWorkflow,
  planFinalWorkflow,
  runFinalWorkflow,
} from "../../dist/integrations/osengine/final-workflow.js";

const id = (prefix, n) => `${prefix}_${String(n).padStart(32, "0")}`,
  hash = (x) => `sha256:${arcFingerprint(x)}`,
  source = `sha256:${"a".repeat(64)}`,
  data = "b".repeat(64),
  engine = `2.0.2.0+sha256:${"c".repeat(64)}`;
const criteria = () => ({
  schema_version: 1,
  min_closed_trades: 50,
  max_drawdown_percent: 20,
  min_profit_factor: 1.2,
  min_annual_sharpe: 0.5,
  min_net_return: 0,
  min_excess_return: 0,
  min_psr: 0.95,
  min_dsr: 0.95,
  min_observations: 128,
  bootstrap: { expected_block_length: 4, replications: 100, seed: 123, min_mean_lower_bound: 0 },
  min_positive_wf_fraction: 0.6,
  min_parameter_positive_fraction: 0.6,
  require_pbo: false,
  max_pbo: 0.2,
  pbo_blocks: 4,
});
function config() {
  return {
    name: "TEST_ONLY final workflow",
    request: "TEST_ONLY full final queue on isolated synthetic archive",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "TEST_ONLY",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: { from: "2027-01-01", to: "2027-12-31" },
      data_source: "SYNTHETIC_TEST_ONLY",
      dataset_version: `sha256:${data}`,
      dataset_pins: [
        {
          ticker: "SBER",
          timeframe: "Day",
          from: "2027-01-01",
          to: "2027-12-31",
          dataset_version: `sha256:${data}`,
        },
      ],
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
      maxHypotheses: 2,
      // One validation queue job executes three independently charged native stress scenarios.
      maxExperimentRuns: 3,
      maxBacktestPasses: 3,
      maxIterations: 2,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 0,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}
function insert(db, run, kind, from, to) {
  db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    run,
    kind,
    "completed",
    "2026-12-07T00:00:00Z",
    "SBER",
    "MOEX",
    null,
    source,
    engine,
    "V2",
    from,
    to,
    "Day",
    "{}",
    "{}",
    "NEEDS_MORE_TESTING",
    null,
  );
}
function artifact(db, run, name, value) {
  const text = JSON.stringify(value);
  db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
    run,
    name,
    createHash("sha256").update(text).digest("hex"),
    text,
  );
}
async function fixture(fn, groupBudget) {
  const folder = await mkdtemp(join(tmpdir(), "arc-final-workflow-")),
    runs = join(folder, "runs");
  try {
    await listExperiments(runs);
    const group = groupBudget ? await createBudgetGroup(runs, "fixture-budget", groupBudget) : null;
    const c = group
      ? await createLinkedCampaign(runs, group.id, "independent", config(), "final")
      : await createCampaign(runs, config());
    const h = await addHypothesis(runs, c.id, {
      title: "TEST_ONLY final workflow",
      family: "trend",
      mechanism: "Synthetic control for fail-closed final lifecycle",
      features: ["EMA"],
      entryRule: "cross up",
      exitRule: "cross down",
      falsification: "No independent evidence",
      requiredData: ["OHLCV"],
      author: "TEST_ONLY",
      modelVersion: null,
      promptVersion: null,
      sources: [],
      evidence: "USER_HYPOTHESIS",
    });
    const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite")),
      dev = id("val", 1);
    insert(db, dev, "validation", "2023-01-01", "2023-12-31");
    artifact(db, dev, "summary.json", {
      status: "completed",
      ticker: "SBER",
      frozen: { fast: 5, slow: 20 },
      folds: [],
    });
    artifact(db, dev, "provenance.json", {
      strategy_version: source,
      engine_version: engine,
      mcp_api_version: "V2",
    });
    db.close();
    const execution = {
        capital: 100000,
        source: "osdata",
        dataset_path: "C:/TEST_ONLY/SBER.txt",
        long_only: true,
      },
      payload = {
        calibration_run: id("opt", 9),
        from: "2027-01-01",
        to: "2027-12-31",
        min_trades: 50,
        max_drawdown_percent: 20,
        commission_stress_multiplier: 2,
        extra_slippage_steps: 3,
      };
    const protocol = {
      version: "arc-final-protocol-v1",
      campaign: c.id,
      lineage: [c.id],
      candidates: [
        {
          id: "candidate",
          development_run: dev,
          strategy_version: source,
          parameters_hash: hash({ fast: 5, slow: 20 }),
          ticker: "SBER",
          timeframe: "Day",
          execution_hash: hash(execution),
          payload_hash: hash(payload),
        },
      ],
      holdout: {
        instruments: ["SBER"],
        from: "2027-01-01",
        to: "2027-12-31",
        dataset_hashes: { SBER: `sha256:${data}` },
      },
      criteria: criteria(),
      budget: { max_native_passes: 3, max_analysis_tasks: 1 },
      classification: "TEST_ONLY",
    };
    const plan = {
      hypothesisId: h.id,
      kind: "validation",
      strategy: "IntersectionOfTwoEma",
      strategyVersion: source,
      ticker: "SBER",
      timeframe: "Day",
      from: "2027-01-01",
      to: "2027-12-31",
      datasetVersion: `sha256:${data}`,
      engineVersion: engine,
      parameters: { fast: 5, slow: 20 },
      execution,
      commissionPercent: 0.05,
      slippageSteps: 1,
      estimatedPasses: 3,
      payload,
    };
    await fn({ runs, c, protocol, plan, group });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("final authorization/run/assessment are operator commands and absent from chat capabilities", () => {
  const names = arcTools({}, "C:/TEST_ONLY/no-io").map((t) => t.name);
  for (const operation of [
    "final-freeze",
    "final-plan",
    "final-authorize",
    "final-run",
    "final-assess",
    "final-status",
  ])
    assert.equal(arcCommandInput.parse({ operation }).operation, operation);
  for (const operation of ["final_authorize", "final_run", "final_assess"])
    assert.ok(!names.includes(`research_${operation}_campaign`));
  assert.ok(names.includes("research_final_status_campaign"));
});
test("preflight requires matching loaded engine, opt-in and Candle data before starting the tester", () => {
  const config = {
    candle_market_slippage_model: NATIVE_MARKET_STRESS_MODEL,
    engine_sha256: VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES[0],
    tester_data_type: "Candle",
  };
  assert.doesNotThrow(() => verifyNativeMarketStressMode(config, true));
  assert.throws(() => verifyNativeMarketStressMode({ ...config, engine_sha256: "a".repeat(64) }, true));
  assert.throws(() =>
    verifyNativeMarketStressMode(
      { ...config, candle_market_slippage_model: "LEGACY_CANDLE_MARKET_NO_SLIPPAGE" },
      true,
    ),
  );
  assert.doesNotThrow(() => verifyNativeMarketStressMode({ ...config, tester_data_type: "Tick" }, false));
  assert.throws(() => verifyNativeMarketStressMode({ ...config, tester_data_type: "Tick" }, true));
});
test("final freeze refuses weaker thresholds and unpinned holdout before mutation", () =>
  fixture(async (x) => {
    for (const change of [
      (p) => (p.criteria.min_closed_trades = 1),
      (p) => (p.criteria.min_profit_factor = 1),
      (p) => (p.criteria.max_drawdown_percent = 30),
      (p) => (p.holdout.to = "2028-01-01"),
    ]) {
      const bad = structuredClone(x.protocol);
      change(bad);
      await assert.rejects(freezeFinalWorkflow(x.runs, x.c.id, bad));
    }
    const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"));
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_final_cohort'").get(), undefined);
    db.close();
  }));
test("unverifiable RESEARCH sampling and trial design preserves the reserved-for-future holdout", () =>
  fixture(async (x) => {
    // This is a TEST_ONLY filesystem exercising the RESEARCH protocol guard.
    // No real market observations or native process are used.
    Object.assign(x.protocol, {
      classification: "RESEARCH",
      evidence_policy_version: "arc-final-evidence-v3",
      parameter_evidence_policy: "last-development-is-axis-step-v1",
      benchmark_policy: { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" },
      statistical_policy: { version: "arc-psr-global-trials-v1", excess_return_reference: "ZERO_PER_PERIOD" },
      native_slippage_policy: NATIVE_MARKET_STRESS_MODEL,
    });
    x.plan.payload.native_slippage_policy = NATIVE_MARKET_STRESS_MODEL;
    x.protocol.candidates[0].payload_hash = hash(x.plan.payload);
    const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
    assert.equal(frozen.readiness.status, "INSUFFICIENT_DATA");
    assert.ok(frozen.readiness.reason_codes.includes("VERIFIABLE_REAL_SAMPLING_DESIGN_UNAVAILABLE"));
    assert.ok(
      frozen.readiness.reason_codes.includes("VERIFIED_GLOBAL_TRIAL_SCOPE_AND_INDEPENDENCE_UNAVAILABLE"),
    );
    const plan = {
      ...x.plan,
      execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
    };
    await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
    await assert.rejects(
      authorizeFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash }),
      /Holdout retained/,
    );
    const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"));
    try {
      assert.equal(
        db.prepare("SELECT state FROM arc_final_cohort WHERE id=?").get(frozen.id).state,
        "FROZEN",
      );
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM arc_data_exposure WHERE purpose='SEALED_FINAL'").get().n,
        0,
      );
    } finally {
      db.close();
    }
    const status = await runArcCommand({}, x.runs, {
      operation: "final-status",
      campaign: x.c.id,
      input: { cohort: frozen.id },
    });
    assert.equal(status.state, "FROZEN");
    assert.deepEqual(status.readiness, frozen.readiness);
  }));
test("v4 RESEARCH without approved independent authority remains frozen before requesting market receipts", () =>
  fixture(async (x) => {
    Object.assign(x.protocol, {
      classification: "RESEARCH",
      evidence_policy_version: "arc-final-evidence-v4",
      parameter_evidence_policy: "last-development-is-axis-step-v1",
      benchmark_policy: { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" },
      statistical_policy: { version: "arc-psr-global-trials-v1", excess_return_reference: "ZERO_PER_PERIOD" },
      native_slippage_policy: NATIVE_MARKET_STRESS_MODEL,
    });
    x.plan.payload.native_slippage_policy = NATIVE_MARKET_STRESS_MODEL;
    x.protocol.candidates[0].payload_hash = hash(x.plan.payload);
    const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
    assert.equal(frozen.readiness.status, "INSUFFICIENT_DATA");
    const plan = {
      ...x.plan,
      execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
    };
    await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
    await assert.rejects(
      authorizeFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash }),
      /Holdout retained/,
    );
    const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"));
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) n FROM arc_data_exposure WHERE purpose='SEALED_FINAL'").get().n,
        0,
      );
    } finally {
      db.close();
    }
  }));
test("uncertain final errors remain sealed before an archive ID exists and retain native reservation", () =>
  fixture(async (x) => {
    const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
    const plan = {
      ...x.plan,
      execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
    };
    await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
    await authorizeFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash });
    let calls = 0;
    const result = await runFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id }, async () => {
      calls++;
      throw Error("SEALED_ERROR_PRICE_12345");
    });
    assert.equal(result.state, "UNCERTAIN");
    assert.equal(result.budget.reservedPasses, 3);
    const status = await campaignStatus(x.runs, x.c.id);
    assert.equal(status.jobs[0].experiment_id, null);
    assert.equal(status.jobs[0].state, "UNCERTAIN");
    assert.ok(!JSON.stringify(status).includes("SEALED_ERROR_PRICE_12345"));
    assert.ok(!(await campaignReport(x.runs, x.c.id, "json")).includes("SEALED_ERROR_PRICE_12345"));
    await assert.rejects(
      runFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id }, async () => {
        calls++;
        throw Error("replay forbidden");
      }),
      /reconciliation/,
    );
    assert.equal(calls, 1);
  }));
test("supporting policies require an explicit version and cannot replace the campaign benchmark", () =>
  fixture(async (x) => {
    const cash = { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" };
    assert.equal(finalProtocol.safeParse({ ...x.protocol, benchmark_policy: cash }).success, false);
    assert.equal(
      finalProtocol.safeParse({
        ...x.protocol,
        evidence_policy_version: "arc-final-evidence-v2",
        benchmark_policy: cash,
      }).success,
      false,
    );
    const wrong = {
      ...x.protocol,
      evidence_policy_version: "arc-final-evidence-v2",
      parameter_evidence_policy: "last-development-is-axis-step-v1",
      benchmark_policy: {
        schema_version: 1,
        kind: "BUY_AND_HOLD",
        currency: "RUB",
        capital_fraction: 1,
        lot_size: 10,
        commission_fraction: 0.0005,
        slippage_steps: 1,
        tick_size: 0.01,
        entry: "FIRST_AVAILABLE_MARK",
        terminal: "MARK_TO_MARKET",
        dividend_policy: "NET_CASH_AND_VERIFIED_RECEIVABLES",
      },
    };
    await assert.rejects(freezeFinalWorkflow(x.runs, x.c.id, wrong), /benchmark differs/);
  }));
function finalFixture(linked) {
  const limits = linked
    ? {
        ...config().budget,
        stagePassLimits: { screening: 0, detailed: 0, development: 0, independent: 3 },
        independentReserve: { nativeInvocations: 3, queueIterations: 1, hypotheses: 1 },
      }
    : undefined;
  return (fn) => fixture(fn, limits);
}
for (const [version, linked] of [
  [1, false],
  [2, false],
  [3, false],
  [1, true],
])
  test(`whole ${linked ? "shared" : "legacy"} final workflow v${version} uses three-pass queue and fails closed on insufficient evidence`, () =>
    finalFixture(linked)(async (x) => {
      const supporting = version >= 2;
      if (supporting)
        Object.assign(x.protocol, {
          evidence_policy_version: `arc-final-evidence-v${version}`,
          parameter_evidence_policy: "last-development-is-axis-step-v1",
          benchmark_policy: { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" },
        });
      if (version === 3) {
        assert.equal(finalProtocol.safeParse(x.protocol).success, false);
        x.protocol.statistical_policy = {
          version: "arc-psr-global-trials-v1",
          excess_return_reference: "ZERO_PER_PERIOD",
        };
        x.protocol.native_slippage_policy = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
        await assert.rejects(
          freezeFinalWorkflow(x.runs, x.c.id, {
            ...x.protocol,
            classification: "RESEARCH",
            conditional_execution_model: "osengine-causal-conditional-v2.1",
          }),
          /development-only/,
        );
        assert.equal(
          finalProtocol.safeParse({ ...x.protocol, evidence_policy_version: "arc-final-evidence-v2" })
            .success,
          false,
        );
        x.plan.payload.native_slippage_policy = x.protocol.native_slippage_policy;
        x.protocol.candidates[0].payload_hash = hash(x.plan.payload);
      }
      const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
      const plan = {
        ...x.plan,
        execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
      };
      if (version === 3) {
        const { native_slippage_policy, ...oldPayload } = plan.payload;
        await assert.rejects(
          planFinalWorkflow(x.runs, x.c.id, {
            cohort: frozen.id,
            plans: [{ ...plan, payload: oldPayload }],
          }),
          /slippage policy/,
        );
      }
      await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
      await assert.rejects(
        runArcCommand({}, x.runs, { operation: "start", campaign: x.c.id }),
        /final validation/,
      );
      await assert.rejects(
        runFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id }, async () => {
          throw Error("unauthorized dispatch");
        }),
        /authorization/,
      );
      await authorizeFinalWorkflow(x.runs, x.c.id, {
        cohort: frozen.id,
        protocol_hash: frozen.protocol_hash,
      });
      let calls = 0;
      if (linked) {
        const pledged = await sharedBudgetStatus(x.runs, x.group.id);
        assert.deepEqual(
          [pledged.native.reservedPasses, pledged.native.reservedInvocations, pledged.native.runs],
          [3, 3, 1],
        );
      }
      const result = await runFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id }, async () => {
        calls++;
        if (linked) {
          const pending = await sharedBudgetStatus(x.runs, x.group.id);
          assert.deepEqual(
            [pending.native.reservedPasses, pending.native.reservedInvocations, pending.native.runs],
            [3, 3, 1],
          );
        }
        const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"));
        db.prepare("INSERT INTO dataset VALUES(?,?)").run(`sha256:${data}`, data);
        const scenarios = [];
        for (const [index, name] of ["base", "higher_commission", "higher_slippage"].entries()) {
          const run = id("ta", 10 + index);
          insert(db, run, "backtest", plan.from, plan.to);
          db.prepare("INSERT INTO experiment_dataset VALUES(?,?,?)").run(run, `sha256:${data}`, "{}");
          const fee = name === "higher_commission" ? 0.1 : 0.05,
            commission = (210 * fee) / 100,
            net = 10 - commission;
          const report = {
            statistics_full: { profit_abs: net, commission },
            positions: [
              {
                number: 1,
                bot_name: "TEST_ONLY",
                security_name: "SBER",
                direction: "Long",
                state: "Done",
                volume: 1,
                entry_price: 100,
                profit_abs: net,
                commission,
              },
            ],
            cash_flows: [],
            execution_export: {
              schema_version: 1,
              provenance: "OSENGINE_MYTRADES",
              complete: true,
              cutoff_native: "2027-12-31T00:00:00",
              requested_end_native: "2027-12-31T00:00:00",
              rows: [100, 110].map((price, i) => ({
                execution_id: `e${i}`,
                position_ref: "p1",
                order_ref: `o${i}`,
                position_symbol: "SBER",
                side: i ? "Sell" : "Buy",
                time_native: `2027-01-0${i + 1}T00:00:00`,
                native_quantity: 1,
                shares_quantity: 1,
                instrument_quantity: 1,
                lot_size: 1,
                money_per_price_unit: 1,
                price,
              })),
              position_commissions: [
                {
                  position_ref: "p1",
                  number: 1,
                  bot_name: "TEST_ONLY",
                  symbol: "SBER",
                  position_state: "Done",
                  open_native_quantity: 0,
                  max_native_quantity: 1,
                  lot_size: 1,
                  security_lot_size: 1,
                  security_type: "Stock",
                  money_per_price_unit: 1,
                  position_commission_total: commission,
                  commission_type: "Percent",
                  commission_value: fee,
                },
              ],
            },
          };
          artifact(db, run, "request.json", {
            spec: {
              ticker: "SBER",
              from: plan.from,
              to: plan.to,
              capital: 100000,
              fast: 5,
              slow: 20,
              timeframe: "Day",
              commission_percent: fee,
              slippage_steps: name === "higher_slippage" ? 4 : 1,
            },
          });
          artifact(db, run, "dataset.json", {
            sha256: data,
            source: "MoexDataServer",
            board: "TQBR",
            calendar_verified: false,
            quality: { calendar: { status: "unverified" }, corporate_actions: { coverage: "partial" } },
          });
          artifact(db, run, "provenance.json", {
            strategy_version: source,
            engine_version: engine,
            mcp_api_version: "V2",
          });
          artifact(db, run, "ostester-report.json", report);
          const times = ["2027-01-01T00:00:00.000Z", "2027-01-02T00:00:00.000Z", "2027-12-30T21:00:00.000Z"];
          artifact(db, run, "independent-equity.json", {
            status: "COMPUTED",
            equity_complete: true,
            native_reconciled: true,
            commission_reconciled: true,
            accounting_identity_reconciled: true,
            confirmed_drawdown: null,
            cutoff: "2027-12-30T21:00:00.000Z",
            points: times.map((time, i) => ({ time, equity: 100000 + (i ? net : 0) })),
            metrics: { returns: [0, net / 100000, 0], net_return: net / 100000 },
          });
          if (supporting)
            artifact(db, run, "calendar.json", {
              symbol: "SBER",
              timeframe: "Day",
              from: plan.from,
              to: plan.to,
              cutoff: times.at(-1),
              status: "VERIFIED",
              expected_times: times,
            });
          scenarios.push({ name, status: "completed", run });
        }
        const validation = id("val", 20);
        insert(db, validation, "validation", plan.from, plan.to);
        db.prepare("INSERT INTO experiment_dataset VALUES(?,?,?)").run(validation, `sha256:${data}`, "{}");
        artifact(db, validation, "summary.json", { status: "completed", scenarios });
        db.close();
        return {
          experimentId: validation,
          actualPasses: 3,
          verdict: "NEEDS_MORE_TESTING",
          findings: [{ secret: "DO_NOT_EXPOSE_SEALED_STATISTICS" }],
        };
      });
      assert.equal(calls, 1);
      assert.equal(result.state, "CONSUMED");
      assert.equal(result.budget.actualPasses, 3);
      if (linked) {
        const settled = await sharedBudgetStatus(x.runs, x.group.id);
        assert.deepEqual(
          [
            settled.native.actualPasses,
            settled.native.reservedPasses,
            settled.native.actualInvocations,
            settled.native.runs,
          ],
          [3, 0, 3, 1],
        );
      }
      assert.equal(result.budget.reservedPasses, 0);
      const assessment = await assessFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id });
      assert.equal(assessment.outcomes[0].status, "INSUFFICIENT_DATA");
      assert.equal(assessment.outcomes[0].certificate, null);
      const loaded = await loadFinalEvidence(x.runs, frozen.id, "candidate");
      if (version === 3) {
        assert.equal(loaded.evidence.statistical_evidence_version, 3);
        assert.equal(loaded.bindings.psr_evidence.reconstruction_matches, true);
        assert.equal(loaded.bindings.psr_evidence.assumptions_verified, null);
        assert.ok(loaded.bindings.psr_evidence.reason_codes.includes("PERIODS_PER_YEAR_UNVERIFIED"));
        assert.equal(
          loaded.bindings.trial_diagnostics.registry_snapshot_hash,
          loaded.evidence.trials.registry_snapshot_hash,
        );
        assert.equal(loaded.evidence.trials.effective_independent_trials, null);
        assert.equal(loaded.bindings.native_slippage.identity_verified, false);
        assert.equal(loaded.evidence.stress.find((s) => s.kind === "SLIPPAGE").identity_verified, false);
      } else {
        assert.ok(!Object.hasOwn(loaded.bindings, "trial_diagnostics"));
        assert.ok(!Object.hasOwn(loaded.evidence, "statistical_evidence_version"));
      }
      if (supporting) {
        assert.equal(loaded.evidence.benchmark.net_return, 0);
        assert.equal(loaded.evidence.benchmark.matched_periods, true);
        assert.equal(loaded.evidence.parameter_neighbour_returns, null);
        assert.equal(loaded.bindings.supporting_evidence.parameters.status, "INSUFFICIENT_DATA");
        assert.equal(loaded.bindings.supporting_evidence.benchmark.status, "COMPUTED");
        assert.ok(loaded.bindings.artifacts.some((a) => a.name === "calendar.json" && a.hash !== "MISSING"));
      } else {
        assert.equal(loaded.evidence.benchmark, null);
        assert.ok(!Object.hasOwn(loaded.bindings, "supporting_evidence"));
      }
      assert.equal(await hasFinalAdmission(x.runs, id("val", 20)), false);
      await assert.rejects(
        getExperimentArtifact(x.runs, id("ta", 10), "ostester-report.json"),
        /Sealed final/,
      );
      assert.ok(
        !JSON.stringify(await campaignStatus(x.runs, x.c.id)).includes("DO_NOT_EXPOSE_SEALED_STATISTICS"),
      );
      const replay = await runFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id }, async () => {
        calls++;
        throw Error("must not repeat");
      });
      assert.equal(replay.state, "CONSUMED");
      assert.equal(calls, 1);
      if (supporting) {
        const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"));
        db.prepare("UPDATE artifact SET body='{}' WHERE run_id=? AND name='calendar.json'").run(id("ta", 10));
        db.close();
        await assert.rejects(loadFinalEvidence(x.runs, frozen.id, "candidate"), /damaged/);
      }
    }));

test("insufficient parent final headroom prevents authorization and sealed exposure", () =>
  fixture(
    async (x) => {
      const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
      const plan = {
        ...x.plan,
        execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
      };
      await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
      await assert.rejects(
        authorizeFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash }),
        /whole frozen queue/,
      );
      assert.equal((await sharedBudgetStatus(x.runs, x.group.id)).used.passes, 0);
      const db = new DatabaseSync(join(dirname(x.runs), "experiments.sqlite"), { readOnly: true });
      try {
        assert.equal(
          db.prepare("SELECT state FROM arc_final_cohort WHERE id=?").get(frozen.id).state,
          "FROZEN",
        );
        assert.equal(
          db.prepare("SELECT COUNT(*) AS n FROM arc_data_exposure WHERE purpose='SEALED_FINAL'").get().n,
          0,
        );
      } finally {
        db.close();
      }
    },
    { ...config().budget, maxExperimentRuns: 2 },
  ));

test("cancelling a linked final before dispatch releases its pledge without enabling a worker claim", () =>
  fixture(async (x) => {
    const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
    const plan = {
      ...x.plan,
      execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
    };
    const [job] = await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [plan] });
    await authorizeFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash });
    assert.equal((await sharedBudgetStatus(x.runs, x.group.id)).used.passes, 3);
    await assert.rejects(
      prepareFinalCandidate(x.runs, frozen.id, "candidate", job.id),
      /active ARC dispatch/,
    );
    await transitionCampaign(x.runs, x.c.id, "cancel");
    const status = await sharedBudgetStatus(x.runs, x.group.id);
    assert.equal(status.used.passes, 0);
    assert.equal(status.used.queueIterations, 0);
    await assert.rejects(
      prepareFinalCandidate(x.runs, frozen.id, "candidate", job.id),
      /active ARC dispatch/,
    );
  }, config().budget));

test("ongoing linked native dispatch prevents final authorization until its actual usage settles", () =>
  fixture(
    async (x) => {
      const frozen = await freezeFinalWorkflow(x.runs, x.c.id, x.protocol);
      const finalPlan = {
        ...x.plan,
        execution: { ...x.plan.execution, final_cohort: frozen.id, final_candidate: "candidate" },
      };
      await planFinalWorkflow(x.runs, x.c.id, { cohort: frozen.id, plans: [finalPlan] });
      const childConfig = config();
      delete childConfig.protocol.dataset_pins;
      const child = await createLinkedCampaign(x.runs, x.group.id, "research", childConfig);
      const original = await campaignStatus(x.runs, x.c.id);
      const hyp = await addHypothesis(x.runs, child.id, original.hypotheses[0].body);
      await planCampaign(x.runs, child.id, [
        {
          ...x.plan,
          ...childConfig.protocol.discovery,
          hypothesisId: hyp.id,
          kind: "screening",
          estimatedPasses: 1,
          execution: {},
          payload: {},
        },
      ]);
      const args = { cohort: frozen.id, protocol_hash: frozen.protocol_hash };
      const research = await runCampaign(x.runs, child.id, async () => {
        await assert.rejects(authorizeFinalWorkflow(x.runs, x.c.id, args), /Reconcile shared operations/);
        return { experimentId: id("ta", 99), actualPasses: 1, actualInvocations: 1, verdict: "REJECT" };
      });
      assert.equal(research.state, "COMPLETED");
      assert.equal((await authorizeFinalWorkflow(x.runs, x.c.id, args)).state, "AUTHORIZED");
      assert.equal((await sharedBudgetStatus(x.runs, x.group.id)).native.reservedPasses, 3);
    },
    { ...config().budget, maxBacktestPasses: 4, maxExperimentRuns: 4 },
  ));
