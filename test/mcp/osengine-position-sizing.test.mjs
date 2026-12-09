import assert from "node:assert/strict";
import test from "node:test";
import {
  calculatePositionSizing,
  positionSizingSchema,
} from "../../dist/integrations/osengine/position-sizing.js";

const base = () => ({
  schema_version: 1,
  model: { mode: "fixed_volume", target_shares: 60 },
  context: {
    decision_at: "2025-01-05T00:00:00Z",
    equity: 10000,
    cash: 10000,
    reference_price: 100,
    native_shares_per_contract: 1,
    exchange_lot_shares: 10,
    max_position_value: 10000,
    max_aggregate_exposure: 10000,
    current_aggregate_exposure: 0,
    existing_shares: 0,
    available_volume_shares: 10000,
    max_volume_fraction: 0.1,
    commission_fraction: 0,
    slippage_steps: 0,
    tick_size: 0.01,
    fixed_order_fee: 0,
  },
  closed_bars: [],
});
const bars = () =>
  [100, 102, 100, 104].map((close, i) => ({
    start: `2025-01-0${i + 1}T00:00:00Z`,
    closed_at: `2025-01-0${i + 2}T00:00:00Z`,
    open: close,
    high: close + 2,
    low: close - 2,
    close,
    volume: 1000,
  }));
test("all six declared sizing modes produce bounded target holdings", () => {
  const cases = [
    { mode: "fixed_volume", target_shares: 60 },
    { mode: "fixed_notional", target_notional: 2500 },
    { mode: "capital_percent", capital_fraction: 0.3 },
    { mode: "risk_stop", risk_fraction: 0.01, stop_distance: 5 },
    { mode: "atr_risk", risk_fraction: 0.01, atr_period: 2, atr_multiple: 1 },
    {
      mode: "volatility_normalized",
      target_annual_volatility: 0.1,
      vol_period: 3,
      periods_per_year: 252,
      capital_fraction: 1,
    },
  ];
  const results = cases.map((model) => calculatePositionSizing({ ...base(), model, closed_bars: bars() }));
  assert.deepEqual(
    results.slice(0, 4).map((r) => r.shares),
    [60, 20, 30, 20],
  );
  for (const r of results) {
    assert.equal(r.status, "SIZED");
    assert.equal(r.shares % 10, 0);
    assert.equal(r.native_contracts, r.shares);
    assert.equal(r.exchange_lots, r.shares / 10);
    assert.ok(r.estimated_cash_debit <= 10000);
  }
  assert.ok(results[4].risk.atr > 0);
  assert.ok(results[5].risk.annual_volatility > 0);
});
test("lot conversion uses common quantum; missing lot or liquidity stays unavailable", () => {
  const x = base();
  x.context.native_shares_per_contract = 6;
  x.context.exchange_lot_shares = 10;
  assert.equal(calculatePositionSizing(x).lot_quantum_shares, 30);
  assert.equal(calculatePositionSizing(x).native_contracts, 10);
  x.context.exchange_lot_shares = null;
  assert.equal(calculatePositionSizing(x).shares, null);
  x.context.exchange_lot_shares = 10;
  x.context.available_volume_shares = null;
  assert.equal(calculatePositionSizing(x).status, "UNAVAILABLE");
});
test("fee affordability, exposure and existing holdings reduce incremental order", () => {
  const x = base();
  x.model.target_shares = 100;
  x.context.cash = 1000;
  x.context.commission_fraction = 0.01;
  x.context.slippage_steps = 10;
  x.context.tick_size = 0.1;
  assert.equal(calculatePositionSizing(x).shares, 0);
  x.context.cash = 10000;
  x.context.current_aggregate_exposure = 9500;
  assert.equal(calculatePositionSizing(x).shares, 0);
  x.context.current_aggregate_exposure = 4000;
  x.context.existing_shares = 40;
  x.model.target_shares = 60;
  assert.equal(calculatePositionSizing(x).shares, 20);
});
test("risk sizing includes roundtrip costs; future or unclosed ATR data cannot size", () => {
  const x = base();
  x.model = { mode: "risk_stop", risk_fraction: 0.01, stop_distance: 5 };
  x.context.commission_fraction = 0.01;
  const r = calculatePositionSizing(x);
  assert.equal(r.shares, 10);
  assert.ok(r.risk.estimated_total_stop_loss <= 100);
  x.model = { mode: "atr_risk", risk_fraction: 0.01, atr_period: 2, atr_multiple: 1 };
  x.closed_bars = bars();
  x.context.decision_at = "2025-01-04T12:00:00Z";
  assert.equal(calculatePositionSizing(x).status, "UNAVAILABLE");
});
test("zero volatility insufficient history and arbitrary configuration fail safely", () => {
  const x = base();
  x.model = {
    mode: "volatility_normalized",
    target_annual_volatility: 0.1,
    vol_period: 3,
    periods_per_year: 252,
    capital_fraction: 1,
  };
  assert.equal(calculatePositionSizing(x).status, "UNAVAILABLE");
  x.closed_bars = bars().map((b) => ({ ...b, open: 100, high: 100, low: 100, close: 100 }));
  assert.equal(calculatePositionSizing(x).status, "UNAVAILABLE");
  assert.throws(() => positionSizingSchema.parse({ ...base(), liveTrading: true }));
});
