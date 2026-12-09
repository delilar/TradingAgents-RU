import assert from "node:assert/strict";
import test from "node:test";
import {
  attachCostSizingFindings,
  buildCostSizingPlans,
  COST_SIZING_COMPARISON_VERSION,
  costSizingExecutor,
  evaluateCostSizingRun,
} from "../../dist/integrations/osengine/arc-cost-sizing.js";
import {
  CONSERVATIVE_FRICTION_VERSION,
  VERIFIED_CANDLE_ENGINE_SHA256,
} from "../../dist/integrations/osengine/execution-model.js";

const nativeModel = { version: "osengine-candle-native-v1", order_type: "Limit", native_slippage_steps: 0 };
function pool() {
  return {
    version: COST_SIZING_COMPARISON_VERSION,
    strategy: "TA_Gen_0123456789abcdef",
    strategyVersion: "sha256:" + "1".repeat(64),
    ticker: "SBER",
    timeframe: "Day",
    from: "2023-01-09",
    to: "2023-12-29",
    datasetVersion: "sha256:" + "2".repeat(64),
    engineVersion: "2.0.2.0+sha256:" + VERIFIED_CANDLE_ENGINE_SHA256,
    datasetPath: "C:/TEST_ONLY/SBER.txt",
    capital: 100000,
    commissionPercent: 0.05,
    nativeSlippageSteps: 0,
    parameters: { fast: 8, slow: 26 },
    sizing_limits: { ...limits },
    basePayload: {
      ticker: "SBER",
      from: "2023-01-09",
      to: "2023-12-29",
      capital: 100000,
      commission_percent: 0.05,
      slippage_steps: 0,
      fast: 8,
      slow: 26,
      execution_model: nativeModel,
    },
    sizing: [
      { id: "fixed100", version: "position-sizing-v1", model: { mode: "fixed_volume", target_shares: 100 } },
      {
        id: "capital10pct",
        version: "position-sizing-v1",
        model: { mode: "capital_percent", capital_fraction: 0.1 },
      },
    ],
    costs: [
      { id: "native", version: "native-actual-fills-v1", targetSteps: 0 },
      { id: "conservative3", version: CONSERVATIVE_FRICTION_VERSION, targetSteps: 3 },
    ],
    reuse: "TWO_PHYSICAL_RUNS_FOUR_FIXED_FILL_ANALYSIS_CELLS",
    classification: "DEVELOPMENT_RESEARCH_NOT_SEALED_HOLDOUT",
  };
}
const limits = {
  exchange_lot_shares: 10,
  max_position_value: 30000,
  max_aggregate_exposure: 50000,
  max_volume_fraction: 0.001,
  commission_fraction: 0.0005,
  slippage_steps: 0,
  tick_size: 0.01,
  fixed_order_fee: 0,
};
const policy = (sizing) => ({ schema_version: 1, model: sizing.model, limits });
function plans(p = pool()) {
  return buildCostSizingPlans(p, "h1", (s) => ({ ...p.basePayload, position_sizing: policy(s) }));
}
function evidence(p = pool()) {
  const rows = [
    {
      execution_id: "buy",
      position_ref: "p1",
      order_ref: "o1",
      position_symbol: "SBER",
      side: "Buy",
      time_native: "2023-02-01T10:00:00",
      native_quantity: 100,
      shares_quantity: 100,
      instrument_quantity: 100,
      lot_size: 1,
      money_per_price_unit: 1,
      price: 100,
    },
    {
      execution_id: "sell",
      position_ref: "p1",
      order_ref: "o2",
      position_symbol: "SBER",
      side: "Sell",
      time_native: "2023-03-01T10:00:00",
      native_quantity: 100,
      shares_quantity: 100,
      instrument_quantity: 100,
      lot_size: 1,
      money_per_price_unit: 1,
      price: 110,
    },
  ];
  const report = {
    cash_flows: [],
    positions: [
      {
        number: 1,
        bot_name: "TEST_ONLY",
        security_name: "SBER",
        direction: "Long",
        state: "Done",
        volume: 100,
        commission: 10.5,
        profit_abs: 989.5,
      },
    ],
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows,
      position_commissions: [
        {
          position_ref: "p1",
          number: 1,
          bot_name: "TEST_ONLY",
          symbol: "SBER",
          position_state: "Done",
          open_native_quantity: 0,
          max_native_quantity: 100,
          lot_size: 1,
          security_lot_size: 1,
          security_type: "Stock",
          money_per_price_unit: 1,
          position_commission_total: 10.5,
          commission_type: "Percent",
          commission_value: 0.05,
        },
      ],
    },
  };
  report.execution_export.orders = rows.map((row) => ({
    order_ref: row.order_ref,
    leg: row.side === "Buy" ? "open" : "close",
    side: row.side,
    requested_native_quantity: 100,
    executed_native_quantity: 100,
    lot_size: 1,
  }));
  const input = {
    schema_version: 1,
    model: p.sizing[0].model,
    context: {
      decision_at: "2023-01-31T10:00:00+03:00",
      equity: 100000,
      cash: 100000,
      reference_price: 100,
      native_shares_per_contract: 1,
      exchange_lot_shares: 10,
      max_position_value: p.sizing_limits.max_position_value,
      max_aggregate_exposure: p.sizing_limits.max_aggregate_exposure,
      current_aggregate_exposure: 0,
      existing_shares: 0,
      available_volume_shares: 1000000,
      max_volume_fraction: p.sizing_limits.max_volume_fraction,
      commission_fraction: 0.0005,
      slippage_steps: 0,
      tick_size: 0.01,
      fixed_order_fee: 0,
    },
    closed_bars: [],
  };
  const executionInputs = rows.map((r, i) => ({
    signal: { id: "s" + i, time: "2023-01-31T10:00:00+03:00" },
    order: {
      id: r.order_ref,
      signal_id: "s" + i,
      time: "2023-01-31T10:00:00+03:00",
      type: "Limit",
      side: r.side,
      limit_price: r.side === "Buy" ? 101 : 109,
    },
    trade: {
      id: r.execution_id,
      parent_order_id: r.order_ref,
      time: r.time_native + "+03:00",
      side: r.side,
      quantity_shares: 100,
      price: r.price,
      native_fee: r.price * 0.05,
      fee_provenance: "DERIVED_ENGINE_MODEL_RECONCILED",
    },
    reference: {
      price: r.price,
      time: r.time_native + "+03:00",
      source: "ACTUAL_MATCHED_NATIVE_CANDLE",
      quantity_unit_verified: true,
      money_per_price_unit: 1,
    },
    baseline: {
      steps: 0,
      proof: "MATCHED_NATIVE_LIMIT_CONFIG",
      engine_sha256: VERIFIED_CANDLE_ENGINE_SHA256,
    },
    tick_size: 0.01,
    target_slippage_steps: 0,
    target_commission_fraction: 0.0005,
  }));
  return {
    report,
    identity: {
      strategyVersion: p.strategyVersion,
      datasetVersion: p.datasetVersion,
      engineVersion: p.engineVersion,
      ticker: p.ticker,
      timeframe: p.timeframe,
      from: p.from,
      to: p.to,
    },
    moexRubleSharesVerified: true,
    sizingDecisions: [{ order_ref: "o1", input }],
    executionInputs,
  };
}
test("preregistered four cells reuse exactly two physical passes with policy in fingerprint identity", () => {
  const x = plans();
  assert.equal(x.plans.length, 2);
  assert.deepEqual(x.budget, {
    nativePasses: 2,
    physicalExperimentRuns: 2,
    deterministicRepricings: 2,
    analysisCells: 4,
    totalTasks: 4,
  });
  assert.notDeepEqual(x.plans[0].execution.position_sizing, x.plans[1].execution.position_sizing);
  assert.equal(x.plans[0].strategyVersion, x.plans[1].strategyVersion);
  assert.equal(x.plans[0].datasetVersion, x.plans[1].datasetVersion);
  const p = pool();
  assert.throws(() =>
    buildCostSizingPlans(p, "h1", (s) => ({ ...p.basePayload, fast: 12, position_sizing: policy(s) })),
  );
  assert.throws(() =>
    buildCostSizingPlans(p, "h1", (s) => ({
      ...p.basePayload,
      position_sizing: {
        ...policy(s),
        limits: { ...limits, max_position_value: s.id === "fixed100" ? 100000 : 90000 },
      },
    })),
  );
});
test("actual native sizing and fees reconcile before two fixed-fill cost cells are computed", () => {
  const p = pool(),
    r = evaluateCostSizingRun(p, "fixed100", evidence(p));
  assert.equal(r.status, "COMPUTED");
  assert.equal(r.cells.length, 2);
  assert.equal(r.actual_fills, 2);
  assert.equal(r.sizing_orders_verified, 1);
  assert.equal(r.cells[0].repriced.net_pnl_adjustment, 0);
  assert.ok(Math.abs(r.cells[1].repriced.net_pnl_adjustment + 6) < 1e-8);
});
test("ARC conservative cell keeps capped fills and reports modeled friction separately", () => {
  const p = pool(),
    e = evidence(p);
  for (const input of e.executionInputs) input.order.limit_price = input.trade.price;
  const r = evaluateCostSizingRun(p, "fixed100", e);
  assert.equal(r.status, "COMPUTED");
  const stress = r.cells[1];
  assert.equal(stress.cost_version, CONSERVATIVE_FRICTION_VERSION);
  assert.equal(stress.repriced.calibrated, false);
  assert.equal(stress.repriced.permits_accept, false);
  assert.equal(stress.repriced.incremental_slippage_cost, 0);
  assert.ok(Math.abs(stress.repriced.modelled_liquidity_friction - 6) < 1e-8);
  assert.ok(Math.abs(stress.repriced.net_pnl_adjustment + 6) < 1e-8);
  assert.deepEqual(
    stress.repriced.rows.map((row) => row.adjusted_price),
    [100, 110],
  );
});
test("six sizing modes preregister six passes and six repricings without changing source", () => {
  const p = pool();
  p.reuse = "N_PHYSICAL_RUNS_2N_FIXED_FILL_ANALYSIS_CELLS";
  p.sizing.push(
    ...[
      { id: "notional", model: { mode: "fixed_notional", target_notional: 10000 } },
      { id: "stop", model: { mode: "risk_stop", risk_fraction: 0.01, stop_distance: 5 } },
      { id: "atr", model: { mode: "atr_risk", risk_fraction: 0.01, atr_period: 14, atr_multiple: 2 } },
      {
        id: "vol",
        model: {
          mode: "volatility_normalized",
          target_annual_volatility: 0.15,
          vol_period: 20,
          periods_per_year: 252,
          capital_fraction: 0.1,
        },
      },
    ].map((s) => ({ ...s, version: "position-sizing-v1" })),
  );
  const r = plans(p);
  assert.equal(r.plans.length, 6);
  assert.deepEqual(r.budget, {
    nativePasses: 6,
    physicalExperimentRuns: 6,
    deterministicRepricings: 6,
    analysisCells: 12,
    totalTasks: 12,
  });
  assert.equal(new Set(r.plans.map((plan) => plan.strategyVersion)).size, 1);
  const bad = structuredClone(p);
  bad.sizing[1].id = bad.sizing[0].id;
  assert.throws(() => plans(bad));
  const duplicate = structuredClone(p);
  duplicate.sizing[1].model = duplicate.sizing[0].model;
  assert.throws(() => plans(duplicate));
});
test("zero-fill submitted orders cannot become falsely verified sizing", () => {
  const p = pool(),
    e = evidence(p);
  e.report.execution_export.orders.push({
    order_ref: "cancelled",
    leg: "open",
    side: "Buy",
    requested_native_quantity: 100,
    executed_native_quantity: 0,
    lot_size: 1,
  });
  const r = evaluateCostSizingRun(p, "fixed100", e);
  assert.equal(r.status, "NOT_APPLICABLE");
  assert.equal(r.reason, "UNFILLED_NATIVE_BUY_ORDER_SIZING_UNAVAILABLE");
});

test("proven cancelled orders verify requested sizing without creating fills or costs", () => {
  const p = pool(),
    e = evidence(p),
    x = e.report.execution_export;
  x.orders_provenance = "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED";
  for (const order of x.orders)
    Object.assign(order, {
      position_ref: "p1",
      position_number_native: 1,
      bot_name: "TEST_ONLY",
      position_symbol: "SBER",
      state: "Done",
    });
  e.report.positions.push({
    number: 2,
    bot_name: "TEST_ONLY",
    security_name: "SBER",
    direction: "None",
    state: "OpeningFail",
    volume: 0,
    profit_abs: 0,
    commission: 0,
  });
  x.position_commissions.push({
    position_ref: "cancelled",
    number: 2,
    bot_name: "TEST_ONLY",
    symbol: "SBER",
    position_state: "OpeningFail",
    open_native_quantity: 0,
    max_native_quantity: 0,
    lot_size: 1,
    security_lot_size: 1,
    security_type: "Stock",
    money_per_price_unit: 1,
    position_commission_total: 0,
    commission_type: "None",
    commission_value: 0,
  });
  x.orders.push({
    order_ref: "cancelled-order",
    position_ref: "cancelled",
    position_number_native: 2,
    bot_name: "TEST_ONLY",
    position_symbol: "SBER",
    leg: "open",
    side: "Buy",
    state: "Cancel",
    requested_native_quantity: 100,
    executed_native_quantity: 0,
    lot_size: 1,
  });
  e.sizingDecisions.push({
    order_ref: "cancelled-order",
    input: structuredClone(e.sizingDecisions[0].input),
  });
  const r = evaluateCostSizingRun(p, "fixed100", e);
  assert.equal(r.status, "COMPUTED", r.reason);
  assert.equal(r.actual_fills, 2);
  assert.equal(r.sizing_orders_verified, 2);
  assert.equal(r.filled_sizing_orders_verified, 1);
  assert.equal(r.cancelled_zero_fill_orders_verified, 1);
  assert.ok(Math.abs(r.cells[1].repriced.net_pnl_adjustment + 6) < 1e-8);
  const absent = structuredClone(e);
  absent.sizingDecisions.pop();
  assert.equal(evaluateCostSizingRun(p, "fixed100", absent).status, "NOT_APPLICABLE");
  const wrong = structuredClone(e);
  wrong.sizingDecisions[1].input.model.target_shares = 200;
  assert.equal(evaluateCostSizingRun(p, "fixed100", wrong).status, "NOT_APPLICABLE");
  const unknown = structuredClone(e);
  unknown.report.execution_export.orders.at(-1).state = "Active";
  assert.equal(evaluateCostSizingRun(p, "fixed100", unknown).status, "NOT_APPLICABLE");
});
test("unknown sizing and mismatched native quantity or archive identity never become valid comparison", () => {
  const p = pool();
  for (const change of [
    (e) => (e.sizingDecisions = []),
    (e) => (e.sizingDecisions[0].input.context.cash = 1),
    (e) => (e.executionInputs[0].trade.quantity_shares = 10),
    (e) => (e.identity.datasetVersion = "sha256:" + "9".repeat(64)),
    (e) => e.executionInputs.pop(),
  ]) {
    const e = evidence(p);
    change(e);
    assert.equal(evaluateCostSizingRun(p, "fixed100", e).status, "NOT_APPLICABLE");
  }
});
test("injected ARC executor uses one native pass, analysis survives recovery without repeating native execution", async () => {
  const p = pool(),
    comparison = plans(p);
  let calls = 0;
  const executor = costSizingExecutor(
    p,
    async () => {
      calls++;
      return { experimentId: "ta_TEST_ONLY", actualPasses: 1, verdict: "NEEDS_MORE_TESTING" };
    },
    async () => evidence(p),
  );
  const result = await executor({ id: "j1", campaignId: "c1", plan: comparison.plans[0] });
  assert.equal(calls, 1);
  assert.equal(result.actualPasses, 1);
  assert.equal(result.findings[0].comparison.cells.length, 2);
  assert.equal(result.findings[0].resource_usage.deterministic_repricings, 1);
  const recovered = attachCostSizingFindings(
    p,
    "fixed100",
    { experimentId: "ta_TEST_ONLY", actualPasses: 1, verdict: "NEEDS_MORE_TESTING" },
    evidence(p),
  );
  assert.deepEqual(recovered, result);
  assert.equal(calls, 1);
  assert.notEqual(result.verdict, "ACCEPT");
  assert.deepEqual(attachCostSizingFindings(p, "fixed100", recovered, evidence(p)), recovered);
});

test("frozen limits and native prior-fill capital cannot be replaced by invented sizing context", () => {
  const p = pool();
  for (const change of [
    (e) => (e.sizingDecisions[0].input.context.cash = 90000),
    (e) => (e.sizingDecisions[0].input.context.equity = 90000),
    (e) => (e.sizingDecisions[0].input.context.max_position_value = 40000),
    (e) => (e.sizingDecisions[0].input.context.max_volume_fraction = 0.01),
    (e) => (e.sizingDecisions[0].input.context.native_shares_per_contract = 10),
  ]) {
    const e = evidence(p);
    change(e);
    assert.equal(evaluateCostSizingRun(p, "fixed100", e).status, "NOT_APPLICABLE");
  }
  const other = structuredClone(p);
  other.sizing_limits.max_position_value = 40000;
  assert.notEqual(
    plans(p).poolHash,
    buildCostSizingPlans(other, "h1", (s) => ({
      ...other.basePayload,
      position_sizing: { ...policy(s), limits: other.sizing_limits },
    })).poolHash,
  );
});
