// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  createAllocationFixture,
  previewTestOnlyFinalAllocation,
  runAllocation,
} from "../../dist/integrations/osengine/allocation.js";
import { addHypothesis, arcFingerprint, createCampaign } from "../../dist/integrations/osengine/arc-core.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import {
  hasFinalAdmission,
  issueFinalAdmission,
  requireFinalAdmission,
} from "../../dist/integrations/osengine/final-admission.js";
import { registerSyntheticStatisticalDesign } from "../../dist/integrations/osengine/final-trials.js";
import { reconstructV4Corporate } from "../../dist/integrations/osengine/final-v4-corporate.js";
import {
  attachFinalV4MarketEvidence,
  verifyV4EventFreeAllocationEvaluation,
} from "../../dist/integrations/osengine/final-v4-source.js";
import {
  assessFinalWorkflow,
  authorizeFinalWorkflow,
  freezeFinalWorkflow,
  planFinalWorkflow,
  prepareFinalV4Commitment,
  runFinalWorkflow,
} from "../../dist/integrations/osengine/final-workflow.js";
import { auditNativeEquity, nativeMoscowTimestamp } from "../../dist/integrations/osengine/native-equity.js";
import { auditNativeFillCoverage } from "../../dist/integrations/osengine/native-slippage-evidence.js";
import { nativeArchive, parameterFixture } from "./helpers/final-v4-fixtures.mjs";

// Fixture key is public by design; the production trust resolver will never
// recognize this authority for RESEARCH.
const privateKey = createPrivateKey({
  key: Buffer.from("302e020100300506032b657004220420" + "1f".repeat(32), "hex"),
  format: "der",
  type: "pkcs8",
});
const receipt = (body) => ({
  authority: "TEST_ONLY_ED25519_FIXTURE_V1",
  body,
  signature: sign(null, Buffer.from("TradingAgents/FINAL-V4/" + arcFingerprint(body)), privateKey).toString(
    "base64",
  ),
});
const sourceRefs = [
  { issuer: "TEST_ONLY", document: "independent fixture manifest", sha256: "a".repeat(64) },
];
const hash = (x) => `sha256:${arcFingerprint(x)}`;
const from = "2030-01-01",
  day = (i) => new Date(Date.parse(from + "T00:00:00Z") + i * 86400000).toISOString().slice(0, 10),
  to = day(160);
const nativeTime = (i) => day(i) + "T00:00:00";
const cutoff = nativeMoscowTimestamp(nativeTime(160));
const criteria = {
  schema_version: 1,
  min_closed_trades: 3,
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
};
const cash = { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" };
function archivedNative(steps, fee, run, provenance) {
  const x = nativeArchive(steps, run),
    old = x.report.execution_export;
  const source = x.report.robots[0].sources[0];
  x.provenance = provenance;
  Object.assign(x.request.spec, { capital: 100000, fast: 10, slow: 32, from, to, commission_percent: fee });
  Object.assign(x.dataset, { requested_from: from, requested_to: to, corporate_adjustments: "not_applied" });
  x.dataset.quality = {
    ...x.dataset.quality,
    market_metadata: {
      listing: {
        identity: {
          exchange: "MOEX",
          engine: "stock",
          market: "shares",
          board: "TQBR",
          ticker: "SBER",
          isin: "RU0009029540",
        },
      },
    },
  };
  Object.assign(x.report.tester_settings, {
    time_start: nativeTime(0),
    time_end: nativeTime(160),
    start_portfolio: 100000,
  });
  Object.assign(old, { requested_end_native: nativeTime(160), cutoff_native: nativeTime(160) });
  x.report.robots[0].parameters.find((p) => p.name === "fast EMA1 period").value = "10";
  x.report.robots[0].parameters.find((p) => p.name === "slow EMA2 period").value = "32";
  source.commission_value = fee;
  x.market.candles = Array.from({ length: 161 }, (_, i) => {
    // Independent synthetic market fixture. Every fourth closing trade has a
    // different price; sufficiently many losses keep PF finite.
    const group = Math.floor(i / 4),
      price = i % 4 === 2 ? (group % 5 === 0 ? 98 : 115) : 100;
    return { date: day(i), time: "000000", prices: [price, price, price, price, 100] };
  });
  const orderTemplate = old.orders,
    rowTemplate = old.rows,
    meta = old.position_commissions[0],
    pos = x.report.positions[0];
  old.orders = [];
  old.rows = [];
  old.position_commissions = [];
  x.report.positions = [];
  for (let n = 0; n < 40; n++) {
    const refs = [0, 1].map((leg) => `p${n}-o${leg}`),
      number = n + 1,
      positionRef = `p${n}`;
    for (const leg of [0, 1]) {
      const eventNumber = n * 2 + leg + 1,
        marketNumber = String(eventNumber),
        fillDay = n * 4 + 1 + leg,
        bar = x.market.candles[fillDay];
      const px = bar.prices[0] + (leg ? -1 : 1) * steps * 0.01;
      const identity = {
        order_ref: refs[leg],
        position_ref: positionRef,
        position_number_native: number,
        order_number_user_native: eventNumber,
        order_number_market_native: marketNumber,
      };
      old.orders.push({
        ...orderTemplate[leg],
        ...identity,
        time_create_native: nativeTime(fillDay - 1),
        price: bar.prices[0],
      });
      old.rows.push({
        ...rowTemplate[leg],
        ...identity,
        execution_id: refs[leg] + "-fill",
        trade_number_native: marketNumber,
        trade_parent_order_native: marketNumber,
        trade_position_native: String(number),
        time_native: nativeTime(fillDay),
        price: px,
      });
    }
    const [buy, sell] = old.rows.slice(-2),
      commission = ((buy.price + sell.price) * 10 * fee) / 100,
      profit = (sell.price - buy.price) * 10 - commission;
    old.position_commissions.push({
      ...meta,
      position_ref: positionRef,
      number,
      position_commission_total: commission,
      commission_value: fee,
    });
    x.report.positions.push({ ...pos, number, profit_abs: profit, commission });
  }
  x.report.statistics_full = {
    profit_abs: x.report.positions.reduce((s, p) => s + p.profit_abs, 0),
    commission: x.report.positions.reduce((s, p) => s + p.commission, 0),
  };
  return x;
}
function insert(db, run, kind, start, end, provenance) {
  db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
    run,
    kind,
    "completed",
    "2029-01-01T00:00:00Z",
    "SBER",
    "MOEX",
    null,
    provenance.strategy_version,
    provenance.engine_version,
    "V2",
    start,
    end,
    "Day",
    "{}",
    "{}",
    "NEEDS_MORE_TESTING",
    null,
  );
}
function artifact(db, run, name, value) {
  const body = JSON.stringify(value);
  db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
    run,
    name,
    createHash("sha256").update(body).digest("hex"),
    body,
  );
}

test("v4 authenticates raw total return, reconstructs archive and produces only a TEST_ONLY admission preview", async () => {
  const folder = await mkdtemp(join(tmpdir(), "final-v4-")),
    runs = join(folder, "runs");
  try {
    await listExperiments(runs);
    const dev = parameterFixture(),
      source = dev.selection.strategy_version;
    const engine = nativeArchive(1, "unused").provenance.engine_version,
      provenance = { strategy_version: source, engine_version: engine, mcp_api_version: "V2" };
    const data = nativeArchive(1, "unused").dataset.sha256,
      development = dev.development.summary.run,
      calibration = dev.optimizer.summary.run;
    const c = await createCampaign(runs, {
      name: "TEST_ONLY v4 lifecycle",
      request: "Synthetic isolated full evidence reconstruction",
      mode: "HYPOTHESIS_VALIDATION",
      market: "MOEX",
      instruments: ["SBER"],
      timeframes: ["Day"],
      protocol: {
        id: "TEST_ONLY_V4",
        version: 1,
        discovery: { from: "2020-01-01", to: "2022-12-31" },
        development: { from: "2026-01-01", to: "2026-12-31" },
        holdout: { from, to },
        data_source: "SYNTHETIC_TEST_ONLY",
        dataset_version: `sha256:${data}`,
        dataset_pins: [{ ticker: "SBER", timeframe: "Day", from, to, dataset_version: `sha256:${data}` }],
        engine_version: engine,
        commission_percent: 0.05,
        slippage_steps: 1,
        benchmark: "cash",
        min_closed_trades: 3,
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
    });
    const h = await addHypothesis(runs, c.id, {
      title: "TEST_ONLY v4 complete fixture",
      family: "trend",
      mechanism: "Synthetic isolated archive evidence",
      features: ["EMA"],
      entryRule: "open",
      exitRule: "close",
      falsification: "Missing authentic source",
      requiredData: ["OHLCV"],
      author: "TEST_ONLY",
      modelVersion: null,
      promptVersion: null,
      sources: [],
      evidence: "USER_HYPOTHESIS",
    });
    const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
    try {
      insert(db, development, "validation", dev.development.plan.from, dev.development.plan.to, provenance);
      const summary = {
        ...dev.development.summary,
        folds: dev.development.summary.folds.map((f) => ({ ...f, forward: { net_profit: 1000 } })),
      };
      artifact(db, development, "summary.json", summary);
      artifact(db, development, "plan.json", dev.development.plan);
      artifact(db, development, "provenance.json", provenance);
      insert(
        db,
        calibration,
        "optimization",
        dev.optimizer.request.from,
        dev.optimizer.request.to,
        provenance,
      );
      for (const [name, value] of Object.entries({
        "request.json": dev.optimizer.request,
        "optimizer-config.json": dev.optimizer.config,
        "osoptimizer-report.json": dev.optimizer.report,
        "summary.json": dev.optimizer.summary,
        "dataset.json": dev.optimizer.dataset,
        "provenance.json": provenance,
      }))
        artifact(db, calibration, name, value);
    } finally {
      db.close();
    }
    await registerSyntheticStatisticalDesign(runs, {
      generator: "TEST_ONLY_SHA256_COUNTER_UNIFORM_V1",
      seed: "1".repeat(64),
      first_period_end: "2020-01-01T00:00:00Z",
      observations_per_trial: 256,
      trial_count: 2,
    });
    const marker = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
    const execution = {
      capital: 100000,
      source: "osdata",
      dataset_path: "C:/TEST_ONLY/SBER.txt",
      long_only: true,
    };
    const payload = {
      calibration_run: calibration,
      from,
      to,
      min_trades: 3,
      max_drawdown_percent: 20,
      commission_stress_multiplier: 2,
      extra_slippage_steps: 3,
      native_slippage_policy: marker,
    };
    const protocol = {
      version: "arc-final-protocol-v1",
      campaign: c.id,
      lineage: [c.id],
      candidates: [
        {
          id: "candidate",
          development_run: development,
          strategy_version: source,
          parameters_hash: hash({ fast: 10, slow: 32 }),
          ticker: "SBER",
          timeframe: "Day",
          execution_hash: hash(execution),
          payload_hash: hash(payload),
        },
      ],
      holdout: { instruments: ["SBER"], from, to, dataset_hashes: { SBER: `sha256:${data}` } },
      criteria,
      budget: { max_native_passes: 3, max_analysis_tasks: 1 },
      classification: "TEST_ONLY",
      evidence_policy_version: "arc-final-evidence-v4",
      parameter_evidence_policy: "last-development-is-axis-step-v1",
      benchmark_policy: cash,
      statistical_policy: { version: "arc-psr-global-trials-v1", excess_return_reference: "ZERO_PER_PERIOD" },
      native_slippage_policy: marker,
    };
    const pre = await prepareFinalV4Commitment(runs, c.id, protocol);
    protocol.v4_preparation = receipt({
      kind: "FINAL_V4_PREPARATION",
      classification: "TEST_ONLY",
      protocol_commitment: pre.protocol_commitment,
      trial_registry_hash: pre.trial_registry_hash,
      trial_panel_hash: pre.trial_panel_hash,
      applicable_model: "INDEPENDENT_PREDECLARED_TRIALS_AND_PSR_OBSERVATIONS_V1",
      sources: sourceRefs,
    });
    const frozen = await freezeFinalWorkflow(runs, c.id, protocol);
    assert.equal(frozen.readiness.status, "TEST_ONLY", JSON.stringify(frozen.readiness));
    const plan = {
      hypothesisId: h.id,
      kind: "validation",
      strategy: "IntersectionOfTwoEma",
      strategyVersion: source,
      ticker: "SBER",
      timeframe: "Day",
      from,
      to,
      datasetVersion: `sha256:${data}`,
      engineVersion: engine,
      parameters: { fast: 10, slow: 32 },
      execution: { ...execution, final_cohort: frozen.id, final_candidate: "candidate" },
      commissionPercent: 0.05,
      slippageSteps: 1,
      estimatedPasses: 3,
      payload,
    };
    await planFinalWorkflow(runs, c.id, { cohort: frozen.id, plans: [plan] });
    await authorizeFinalWorkflow(runs, c.id, { cohort: frozen.id, protocol_hash: frozen.protocol_hash });
    const validation = "val_" + "9".repeat(32),
      scenarios = [],
      archives = [];
    const result = await runFinalWorkflow(runs, c.id, { cohort: frozen.id }, async () => {
      const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
      try {
        db.prepare("INSERT INTO dataset VALUES(?,?)").run(`sha256:${data}`, data);
        for (const [i, name] of ["base", "higher_commission", "higher_slippage"].entries()) {
          const run = "ta_" + String(i + 1).repeat(32),
            x = archivedNative(
              name === "higher_slippage" ? 4 : 1,
              name === "higher_commission" ? 0.1 : 0.05,
              run,
              provenance,
            );
          archives.push(x);
          const coverage = auditNativeFillCoverage(x);
          assert.equal(coverage.verified, true, JSON.stringify(coverage));
          const equity = auditNativeEquity(x.report, {
            capital: 100000,
            ticker: "SBER",
            timeframe: "Day",
            candles: x.market.candles,
            moexRubleSharesVerified: true,
          });
          assert.equal(equity.native_reconciled, true, JSON.stringify(equity.reason));
          insert(db, run, "backtest", from, to, provenance);
          db.prepare("INSERT INTO experiment_dataset VALUES(?,?,?)").run(run, `sha256:${data}`, "{}");
          for (const [filename, value] of Object.entries({
            "request.json": x.request,
            "ostester-report.json": x.report,
            "independent-equity.json": equity,
            "dataset.json": x.dataset,
            "market-observations.json": x.market,
            "provenance.json": provenance,
          }))
            artifact(db, run, filename, value);
          scenarios.push({ name, status: "completed", run });
        }
        insert(db, validation, "validation", from, to, provenance);
        db.prepare("INSERT INTO experiment_dataset VALUES(?,?,?)").run(validation, `sha256:${data}`, "{}");
        artifact(db, validation, "summary.json", { status: "completed", scenarios });
      } finally {
        db.close();
      }
      return { experimentId: validation, actualPasses: 3, verdict: "NEEDS_MORE_TESTING", findings: [] };
    });
    assert.equal(result.state, "CONSUMED");
    await assert.rejects(assessFinalWorkflow(runs, c.id, { cohort: frozen.id }), /receipts/);
    const market = archives[0].market;
    const entitlement = new Date(Date.parse(nativeMoscowTimestamp(nativeTime(1))) + 3600000).toISOString();
    const body = {
      kind: "FINAL_V4_MARKET",
      classification: "TEST_ONLY",
      protocol_hash: frozen.protocol_hash,
      candidate_id: "candidate",
      identity: {
        exchange: "MOEX",
        engine: "stock",
        market: "shares",
        board: "TQBR",
        ticker: "SBER",
        isin: "RU0009029540",
      },
      dataset_hash: data,
      market_snapshot_hash: arcFingerprint(market),
      period_from: nativeMoscowTimestamp(nativeTime(0)),
      cutoff,
      periods_per_year: 365,
      marks: market.candles.slice(0, -1).map((bar, i) => ({
        bar_start: nativeMoscowTimestamp(nativeTime(i)),
        bar_close: nativeMoscowTimestamp(nativeTime(i + 1)),
        time: nativeMoscowTimestamp(nativeTime(i + 1)),
        available_at: nativeMoscowTimestamp(nativeTime(i + 1)),
        price: bar.prices[3],
      })),
      price_basis: "RAW_UNADJUSTED",
      coverage_method: "INDEPENDENT_COMPLETE_REGISTRY_AND_SESSION_RECONCILIATION",
      events: [
        {
          id: "D1",
          kind: "DIVIDEND",
          available_at: nativeMoscowTimestamp(nativeTime(0)),
          entitlement_at: entitlement,
          payment_at: new Date(Date.parse(entitlement) + 3600000).toISOString(),
          net_per_share: 1,
        },
      ],
      taxes: [
        {
          event_id: "D1",
          gross_per_share: 1.25,
          tax_fraction: 0.2,
          rounding: "NET_PER_SHARE_NO_ROUNDING",
          basis: "Fixture jurisdiction assumption",
          payment_basis: "VERIFIED_RECEIPT_OR_UNPAID_RECEIVABLE",
        },
      ],
      sources: sourceRefs,
    };
    const signed = receipt(body);
    const scope = {
      ticker: "SBER",
      from,
      to,
      timeframe: "Day",
      capital: 100000,
      datasetHash: data,
      cutoff,
      classification: "TEST_ONLY",
      protocolHash: frozen.protocol_hash,
      candidateId: "candidate",
      archivedIdentity: body.identity,
    };
    const early = structuredClone(body);
    early.marks[0].available_at = nativeMoscowTimestamp(nativeTime(0));
    assert.equal(
      reconstructV4Corporate(receipt(early), market, scope, [], cash).reason,
      "V4_EXACT_CAUSAL_RAW_MARK_MAPPING_UNVERIFIED",
    );
    const wrong = structuredClone(body);
    wrong.identity.isin = "RU0007661625";
    assert.equal(
      reconstructV4Corporate(receipt(wrong), market, scope, [], cash).reason,
      "V4_EXACT_ARCHIVED_INSTRUMENT_IDENTITY_REQUIRED",
    );
    const altered = structuredClone(signed);
    altered.body.events[0].net_per_share = 2;
    await assert.rejects(
      attachFinalV4MarketEvidence(runs, c.id, {
        cohort: frozen.id,
        candidate_id: "candidate",
        receipt: altered,
      }),
      /does not match/,
    );
    await attachFinalV4MarketEvidence(runs, c.id, {
      cohort: frozen.id,
      candidate_id: "candidate",
      receipt: signed,
    });
    // Eventful training cannot silently pass to the legacy closed-native evaluator.
    await assert.rejects(
      verifyV4EventFreeAllocationEvaluation(runs, frozen.id, "candidate", "ta_" + "3".repeat(32)),
      /event-free/,
    );
    // Validly signed intraday marks still must respect the exact bar duration.
    const intraday = {
      ...structuredClone(market),
      timeframe: "Hour1",
      candles: [{ date: from, time: "100000", prices: [100, 100, 100, 100, 100] }],
    };
    const hourStart = from + "T10:00:00+03:00",
      hourEnd = from + "T11:00:00+03:00";
    const intradayBody = {
      ...body,
      market_snapshot_hash: arcFingerprint(intraday),
      periods_per_year: 365 * 8,
      cutoff: hourEnd,
      events: [],
      taxes: [],
      marks: [
        {
          bar_start: hourStart,
          bar_close: hourEnd,
          time: hourEnd,
          available_at: from + "T10:00:01+03:00",
          price: 100,
        },
      ],
    };
    assert.equal(
      reconstructV4Corporate(
        receipt(intradayBody),
        intraday,
        { ...scope, timeframe: "Hour1", cutoff: hourEnd },
        [],
        cash,
      ).reason,
      "V4_EXACT_CAUSAL_RAW_MARK_MAPPING_UNVERIFIED",
    );
    intradayBody.marks[0].available_at = hourEnd;
    intradayBody.marks[0].bar_close = from + "T10:30:00+03:00";
    assert.equal(
      reconstructV4Corporate(
        receipt(intradayBody),
        intraday,
        { ...scope, timeframe: "Hour1", cutoff: hourEnd },
        [],
        cash,
      ).reason,
      "V4_EXACT_CAUSAL_RAW_MARK_MAPPING_UNVERIFIED",
    );
    const assessment = await assessFinalWorkflow(runs, c.id, { cohort: frozen.id });
    assert.equal(assessment.outcomes[0].status, "ACCEPT", JSON.stringify(assessment.outcomes[0].reasons));
    assert.equal(assessment.outcomes[0].certificate, null);
    assert.equal(assessment.outcomes[0].test_preview.permits_allocation, false);
    await assert.rejects(issueFinalAdmission(runs, { cohort_id: frozen.id, candidate_id: "candidate" }));
    assert.equal(await hasFinalAdmission(runs, validation), false);
    await assert.rejects(requireFinalAdmission(runs, validation), /certificate/);
    const allocationFixture = createAllocationFixture();
    const handoff = await previewTestOnlyFinalAllocation(runs, {
      cohort_id: frozen.id,
      candidate_id: "candidate",
      settings: { ...allocationFixture.settings, period: "week" },
    });
    assert.equal(handoff.binding_preview.binding_preview.validation_run, validation);
    assert.equal(handoff.classification, "TEST_ONLY");
    assert.equal(handoff.permits_allocation, false);
    assert.ok(handoff.allocation.weights[validation] > 0);
    assert.ok(handoff.allocation.weights.TEST_ONLY_reference > 0);
    await assert.rejects(
      runAllocation(
        {},
        {
          source: "archived",
          engine: "osengine",
          settings: allocationFixture.settings,
          limits: allocationFixture.limits,
          candidates: [
            { validation_run: validation, test_run: "ta_" + "c".repeat(32), lot_size: 10 },
            { validation_run: "val_" + "d".repeat(32), test_run: "ta_" + "e".repeat(32), lot_size: 10 },
          ],
        },
        runs,
      ),
      /certificate/,
    );
    const testAllocation = await runAllocation({}, allocationFixture, runs);
    assert.equal(testAllocation.source, "synthetic");
    assert.equal(testAllocation.status, "completed");
    // The same signed test-only market source cannot certify a research scope.
    assert.equal(
      reconstructV4Corporate(
        signed,
        market,
        {
          ticker: "SBER",
          from,
          to,
          timeframe: "Day",
          capital: 100000,
          datasetHash: data,
          cutoff,
          classification: "RESEARCH",
          protocolHash: frozen.protocol_hash,
          candidateId: "candidate",
        },
        [],
        cash,
      ).status,
      "INSUFFICIENT_DATA",
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
