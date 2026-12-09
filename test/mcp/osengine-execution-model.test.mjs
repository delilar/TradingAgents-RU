import assert from "node:assert/strict";
import test from "node:test";
import {
  CONSERVATIVE_FRICTION_VERSION,
  conservativeRepriceExecutions,
  repriceExecution,
  repriceExecutions,
  VERIFIED_CANDLE_ENGINE_SHA256,
} from "../../dist/integrations/osengine/execution-model.js";

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);
function fixture() {
  return {
    signal: { id: "s1", time: "2040-01-01T00:00:00+03:00" },
    order: {
      id: "o1",
      signal_id: "s1",
      time: "2040-01-01T00:00:00+03:00",
      type: "Market",
      side: "Buy",
      limit_price: null,
    },
    trade: {
      id: "t1",
      parent_order_id: "o1",
      time: "2040-01-02T00:00:00+03:00",
      side: "Buy",
      quantity_shares: 10,
      price: 100,
      native_fee: 0.5,
      fee_provenance: "DERIVED_ENGINE_MODEL_RECONCILED",
    },
    reference: {
      price: 100,
      time: "2040-01-02T00:00:00+03:00",
      source: "ACTUAL_MATCHED_NATIVE_CANDLE",
      quantity_unit_verified: true,
      money_per_price_unit: 1,
    },
    baseline: { steps: 0, proof: "PINNED_CANDLE_MARKET_ZERO", engine_sha256: VERIFIED_CANDLE_ENGINE_SHA256 },
    tick_size: 0.01,
    target_slippage_steps: 3,
    target_commission_fraction: 0.0005,
  };
}
test("market conservative price and fee replacement uses incremental costs once", () => {
  const r = repriceExecution(fixture());
  assert.equal(r.status, "COMPUTED");
  near(r.adjusted_price, 100.03);
  near(r.incremental_slippage_cost, 0.3);
  near(r.replacement_commission, 0.50015);
  near(r.incremental_commission, 0.00015);
  near(r.net_pnl_adjustment, -0.30015);
});
test("already slipped limit uses target minus verified baseline, never full target twice", () => {
  const x = fixture();
  x.order.type = "Limit";
  x.order.limit_price = 101;
  x.trade.price = 100.02;
  x.trade.native_fee = 0.5001;
  x.baseline = { ...x.baseline, steps: 2, proof: "MATCHED_NATIVE_LIMIT_CONFIG" };
  x.target_slippage_steps = 5;
  const r = repriceExecution(x);
  assert.equal(r.status, "COMPUTED");
  near(r.adjusted_price, 100.05);
  near(r.incremental_slippage_cost, 0.3);
  near(r.incremental_commission, 0.00015);
});
test("buy and sell fill stress worsens matched roundtrip exactly once", () => {
  const buy = fixture(),
    sell = fixture();
  sell.signal.id = "s2";
  sell.order = { ...sell.order, id: "o2", signal_id: "s2", side: "Sell" };
  sell.trade = { ...sell.trade, id: "t2", parent_order_id: "o2", side: "Sell", price: 110, native_fee: 0.55 };
  sell.reference.price = 110;
  const r = repriceExecutions([buy, sell]);
  assert.equal(r.status, "COMPUTED");
  near(r.incremental_slippage_cost, 0.6);
  near(r.incremental_commission, 0);
  near(r.net_pnl_adjustment, -0.6);
});
test("unknown baseline or engine or unmatched native reference cannot support correction", () => {
  for (const change of [
    (x) => (x.baseline.steps = null),
    (x) => (x.baseline.proof = "UNVERIFIED"),
    (x) => (x.baseline.engine_sha256 = "0".repeat(64)),
    (x) => (x.reference = null),
    (x) => (x.trade.price = 100.02),
  ]) {
    const x = fixture();
    change(x);
    assert.equal(repriceExecution(x).status, "NOT_APPLICABLE");
  }
});
test("signal/order/fill linkage and chronology are verified", () => {
  for (const change of [
    (x) => (x.order.signal_id = "wrong"),
    (x) => (x.trade.parent_order_id = "wrong"),
    (x) => (x.trade.side = "Sell"),
    (x) => (x.order.time = x.trade.time),
    (x) => (x.signal.time = "2041-01-01T00:00:00Z"),
    (x) => (x.reference.time = x.order.time),
  ]) {
    const x = fixture();
    change(x);
    assert.equal(repriceExecution(x).status, "NOT_APPLICABLE");
  }
});
test("native or stressed limit violation is refused without optimistic clipping", () => {
  const x = fixture();
  x.order.type = "Limit";
  x.order.limit_price = 100;
  x.baseline.proof = "MATCHED_NATIVE_LIMIT_CONFIG";
  assert.match(repriceExecution(x).reason, /STRESSED_LIMIT/);
  x.trade.price = 100.01;
  x.baseline.steps = 1;
  assert.match(repriceExecution(x).reason, /NATIVE_LIMIT/);
});
test("fee-only change replaces native fees and does not subtract their full amount again", () => {
  const x = fixture();
  x.target_slippage_steps = 0;
  x.target_commission_fraction = 0.001;
  const r = repriceExecution(x);
  near(r.incremental_slippage_cost, 0);
  near(r.replacement_commission, 1);
  near(r.incremental_commission, 0.5);
  near(r.net_pnl_adjustment, -0.5);
});
test("unknown fees keep price sensitivity explicit and aggregate incomplete", () => {
  const x = fixture();
  x.trade.native_fee = null;
  x.trade.fee_provenance = "UNVERIFIED";
  const r = repriceExecution(x);
  assert.equal(r.status, "PRICE_ONLY");
  assert.equal(r.net_pnl_adjustment, null);
  assert.equal(repriceExecutions([x]).net_pnl_adjustment, null);
  assert.equal(repriceExecutions([]).status, "NOT_APPLICABLE");
});
test("already adjusted records, duplicate executions and invalid data cannot be silently reused", () => {
  const x = fixture();
  x.trade.applied_model_version = "prior";
  assert.equal(repriceExecution(x).reason, "EXECUTION_ALREADY_ADJUSTED");
  assert.throws(() => repriceExecutions([fixture(), fixture()]));
  const y = fixture();
  y.tick_size = 0;
  assert.throws(() => repriceExecution(y));
});

test("explicit friction model keeps at-limit native fill unchanged and charges separate liquidity friction", () => {
  const x = fixture();
  x.order.type = "Limit";
  x.order.limit_price = 100;
  x.baseline.proof = "MATCHED_NATIVE_LIMIT_CONFIG";
  const r = conservativeRepriceExecutions([x]);
  assert.equal(r.status, "COMPUTED");
  assert.equal(r.model_version, CONSERVATIVE_FRICTION_VERSION);
  assert.equal(r.calibrated, false);
  assert.equal(r.permits_accept, false);
  const row = r.rows[0];
  near(row.adjusted_price, 100);
  near(row.replacement_commission, 0.5);
  near(row.incremental_commission, 0);
  near(row.incremental_slippage_cost, 0);
  near(row.modelled_liquidity_friction, 0.3);
  near(row.net_pnl_adjustment, -0.3);
  assert.equal(row.cost_basis, "MODELLED_FIXED_FILL_LIQUIDITY_FRICTION_NOT_NATIVE_SLIPPAGE");
  assert.equal(repriceExecution(x).status, "NOT_APPLICABLE");
});
test("liquidity friction charges only target-minus-native baseline and replaces fee once", () => {
  const x = fixture();
  x.order.type = "Limit";
  x.order.limit_price = 100;
  x.baseline.proof = "MATCHED_NATIVE_LIMIT_CONFIG";
  x.baseline.steps = 2;
  x.reference.price = 99.98;
  x.target_slippage_steps = 5;
  x.target_commission_fraction = 0.001;
  const r = conservativeRepriceExecutions([x]);
  assert.equal(r.status, "COMPUTED");
  near(r.modelled_liquidity_friction, 0.3);
  near(r.incremental_commission, 0.5);
  near(r.net_pnl_adjustment, -0.8);
  near(r.rows[0].adjusted_price, 100);
});
test("friction wrapper uses verified adverse prices where legal, without extra friction on top", () => {
  const r = conservativeRepriceExecutions([fixture()]);
  assert.equal(r.status, "COMPUTED");
  near(r.rows[0].adjusted_price, 100.03);
  near(r.incremental_slippage_cost, 0.3);
  near(r.modelled_liquidity_friction, 0);
  near(r.net_pnl_adjustment, -0.30015);
});
test("friction does not rescue impossible native fills, unknown fees or baselines, or adjusted records", () => {
  for (const change of [
    (x) => {
      x.trade.price = 100.01;
      x.baseline.steps = 1;
    },
    (x) => (x.trade.native_fee = null),
    (x) => (x.trade.fee_provenance = "UNVERIFIED"),
    (x) => (x.baseline.steps = null),
    (x) => (x.trade.applied_model_version = "prior"),
    (x) => (x.reference = null),
  ]) {
    const x = fixture();
    x.order.type = "Limit";
    x.order.limit_price = 100;
    x.baseline.proof = "MATCHED_NATIVE_LIMIT_CONFIG";
    change(x);
    const r = conservativeRepriceExecutions([x]);
    assert.equal(r.status, "NOT_APPLICABLE");
    assert.equal(r.net_pnl_adjustment, null);
  }
  assert.throws(() => conservativeRepriceExecutions([fixture(), fixture()]));
  assert.equal(conservativeRepriceExecutions([]).status, "NOT_APPLICABLE");
});
