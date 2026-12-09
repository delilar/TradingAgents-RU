import assert from "node:assert/strict";
import test from "node:test";
import { auditNativeEquity } from "../../dist/integrations/osengine/native-equity.js";
import { auditTerminalPendingNativeV1 } from "../../dist/integrations/osengine/terminal-pending.js";

const dates = ["2024-01-01", "2024-01-02", "2024-01-03"];
const time = (i) => dates[i] + "T00:00:00";
const cutoff = time(2);
const options = {
  capital: 1000,
  ticker: "SBER",
  timeframe: "Day",
  time_zone: "Europe/Moscow",
  timestamp_basis: "bar_start",
  candles: dates.map((date, i) => ({ date, time: "000000", prices: [100, 120, 90, 100 + i, 1000] })),
};
const units = {
  quantity_unit: "NATIVE_TESTER_LOTS",
  lot_size: 1,
  price_step: 0.01,
  price_step_cost: 0.01,
  money_per_price_unit: 1,
};
function fixture() {
  const common = { bot_name: "bot", security_name: "SBER.txt", direction: "Long" };
  const positions = [
    {
      ...common,
      number: 1,
      state: "Done",
      open_time: time(0),
      close_time: time(1),
      entry_price: 100,
      close_price: 110,
      volume: 1,
      commission: 0.21,
      profit_abs: 9.79,
    },
    {
      ...common,
      number: 2,
      state: "Opening",
      open_time: cutoff,
      close_time: cutoff,
      entry_price: 102,
      close_price: 0,
      volume: 0,
      commission: 0,
      profit_abs: 0,
    },
  ];
  const position_commissions = positions.map((p) => ({
    position_ref: "p" + p.number,
    number: p.number,
    bot_name: "bot",
    symbol: "SBER.txt",
    position_state: p.state,
    open_native_quantity: 0,
    max_native_quantity: p.volume,
    lot_size: 1,
    security_lot_size: 1,
    security_type: "None",
    price_step: 0.01,
    price_step_cost: 0.01,
    money_per_price_unit: 1,
    position_commission_total: p.commission,
    commission_provenance: "NATIVE_POSITION_COMMISSION_TOTAL_NOT_PER_FILL",
    commission_type: "Percent",
    commission_value: 0.1,
  }));
  const orders = [0, 1, 2].map((i) => ({
    ...units,
    position_ref: i === 2 ? "p2" : "p1",
    position_number_native: i === 2 ? 2 : 1,
    bot_name: "bot",
    position_symbol: "SBER.txt",
    leg: i === 1 ? "close" : "open",
    side: i === 1 ? "Sell" : "Buy",
    order_number_user_native: i + 1,
    order_number_market_native: String(i),
    order_ref: "o" + i,
    time_create_native: time(i),
    time_create_kind: "Unspecified",
    security_lot_size: 1,
    security_type: "None",
    type_order: "Market",
    is_stop_or_profit: false,
    state: i === 2 ? "Active" : "Done",
    price: [100, 110, 102][i],
    requested_native_quantity: 1,
    executed_native_quantity: i === 2 ? 0 : 1,
    requested_instrument_quantity: 1,
    executed_instrument_quantity: i === 2 ? 0 : 1,
    requested_shares_quantity: null,
    executed_shares_quantity: null,
  }));
  const rows = orders.slice(0, 2).map((o, i) => ({
    ...o,
    execution_id: "e" + i,
    trade_number_native: "t" + i,
    trade_parent_order_native: o.order_number_market_native,
    trade_position_native: "1",
    symbol: "SBER.txt",
    time_native: time(i),
    date_time_kind: "Unspecified",
    native_quantity: 1,
    signed_native_quantity: i === 0 ? 1 : -1,
    instrument_quantity: 1,
    shares_quantity: null,
    signed_shares_quantity: null,
    commission: null,
    fee_provenance: "POSITION_CUMULATIVE_ONLY",
  }));
  return {
    tester_settings: { time_start: time(0), time_end: cutoff, start_portfolio: 1000 },
    cash_flows: [],
    statistics_full: { profit_abs: 9.79, commission: 0.21 },
    positions,
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      issues: [],
      orders_provenance: "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED",
      requested_end_native: cutoff,
      cutoff_native: dates[2] + "T00:01:00",
      cutoff_date_time_kind: "Unspecified",
      cash_flows: [],
      commission_currency: null,
      rows,
      orders,
      position_commissions,
    },
  };
}

test("versioned terminal pending proof ignores no money: complete native cash/identity, unfilled order separately disclosed", () => {
  const raw = fixture(),
    before = structuredClone(raw);
  const previous = auditNativeEquity(raw, { ...options, moexRubleSharesVerified: true });
  assert.equal(previous.status, "NOT_APPLICABLE");
  const result = auditTerminalPendingNativeV1(raw, options);
  assert.equal(result.status, "COMPUTED", result.reason);
  assert.equal(result.rule_version, "OSENGINE_TERMINAL_PENDING_NATIVE_V1");
  assert.equal(result.market_units_certified, false);
  assert.equal(result.market_currency_certified, false);
  assert.equal(result.currency_unit, "NATIVE_TESTER_CURRENCY");
  assert.equal(result.equity.quantity_basis, "VERIFIED_NATIVE_TESTER_INSTRUMENT_UNITS");
  assert.equal(result.native_order_count, 3);
  assert.equal(result.pending_order_count, 1);
  assert.equal(result.native_execution_count, 2);
  assert.equal(result.position_count, 2);
  assert.equal(result.money_position_count, 1);
  const p = result.pending_orders[0];
  assert.equal(p.requested_native_quantity, 1);
  assert.equal(p.unfilled_native_quantity, 1);
  assert.equal(p.executed_native_quantity, 0);
  assert.equal(p.requested_notional_native, 102);
  assert.equal(p.cash_effect_native, 0);
  assert.equal(p.equity_effect_native, 0);
  assert.equal(p.fees_native, 0);
  assert.equal(p.inventory_native, 0);
  assert.equal(p.shares_quantity, null);
  assert.equal(result.equity.cash, 1009.79);
  assert.equal(result.equity.market_value, 0);
  assert.equal(result.equity.points.at(-1).equity, 1009.79);
  assert.ok(Math.abs(result.equity.fees - 0.21) < 1e-8);
  assert.ok(Math.abs(result.equity.net_pnl - 9.79) < 1e-8);
  assert.equal(result.equity.accounting_identity_reconciled, true);
  assert.equal(result.equity.excluded_incomplete_bars, 1);
  assert.equal(result.terminal_reconciliation.status, "IDENTICAL");
  assert.equal(result.terminal_reconciliation.delta, 0);
  assert.deepEqual(raw, before);
  assert.deepEqual(auditNativeEquity(raw, { ...options, moexRubleSharesVerified: true }), previous);
});

const negatives = {
  "missing order": (r) => r.execution_export.orders.pop(),
  "incomplete coverage flag": (r) => (r.execution_export.complete = false),
  "orphaned fill": (r) => (r.execution_export.rows[0].order_ref = "missing"),
  "duplicate fill IDs": (r) =>
    (r.execution_export.rows[1].execution_id = r.execution_export.rows[0].execution_id),
  "fill before order": (r) => (r.execution_export.rows[0].time_native = "2023-12-31T00:00:00"),
  "unsupported sub-millisecond precision": (r) =>
    (r.execution_export.rows[1].time_native = "2024-01-02T00:00:00.0000001"),
  "invalid calendar date": (r) => (r.execution_export.orders[2].time_create_native = "2024-01-33T00:00:00"),
  "fill after cutoff": (r) => (r.execution_export.rows[1].time_native = "2024-01-03T00:00:30"),
  "foreign fill identity": (r) => (r.execution_export.rows[0].bot_name = "another"),
  "missing filled trade": (r) => r.execution_export.rows.pop(),
  "partially executed active order": (r) => (r.execution_export.orders[2].executed_native_quantity = 0.5),
  "pending shares claim": (r) => (r.execution_export.orders[2].requested_shares_quantity = 10),
  "pending quantity mismatch": (r) => (r.execution_export.orders[2].requested_instrument_quantity = 10),
  "pending leg inconsistent": (r) => (r.execution_export.orders[2].leg = "close"),
  "pending timestamp not terminal": (r) => (r.execution_export.orders[2].time_create_native = time(1)),
  "snapshot before requested end": (r) => (r.execution_export.cutoff_native = time(1)),
  "wrong linked position": (r) => (r.execution_export.orders[2].position_number_native = 1),
  "pending position with inventory": (r) =>
    (r.execution_export.position_commissions[1].open_native_quantity = 1),
  "pending position with fees": (r) => (r.positions[1].commission = 1),
  "missing pending position": (r) => r.positions.pop(),
  "position profit mismatch": (r) => (r.positions[0].profit_abs = 10),
  "aggregate fee mismatch": (r) => (r.statistics_full.commission = 0.211),
  "entry fill price mismatch": (r) => (r.positions[0].entry_price = 99),
  "cash movement": (r) => r.execution_export.cash_flows.push({ amount: 1 }),
  "unknown market currency claim": (r) => (r.execution_export.commission_currency = "RUB"),
};
for (const [name, mutate] of Object.entries(negatives))
  test("fails closed: " + name, () => {
    const raw = fixture();
    mutate(raw);
    const result = auditTerminalPendingNativeV1(raw, options);
    assert.equal(result.status, "NOT_APPLICABLE", name);
    assert.equal(result.equity, null);
    assert.equal(result.terminal_reconciliation, null);
  });
test("fails closed without exact completed terminal candle, on invalid mark or on inconsistent start capital", () => {
  const raw = fixture();
  assert.equal(
    auditTerminalPendingNativeV1(raw, { ...options, candles: [options.candles[0], options.candles[2]] })
      .status,
    "NOT_APPLICABLE",
  );
  const candles = structuredClone(options.candles);
  candles[1].prices[3] = 0;
  assert.equal(auditTerminalPendingNativeV1(raw, { ...options, candles }).status, "NOT_APPLICABLE");
  assert.equal(auditTerminalPendingNativeV1(raw, { ...options, capital: 1001 }).status, "NOT_APPLICABLE");
});

test("classified Stock lot10 reconciles only native instrument units, with lot-scaled turnover and explicitly reported shares", () => {
  const raw = fixture();
  const e = raw.execution_export;
  for (const m of e.position_commissions) {
    m.lot_size = 10;
    m.security_lot_size = 10;
    m.security_type = "Stock";
    m.position_commission_total *= 10;
  }
  for (const o of e.orders) {
    o.lot_size = 10;
    o.security_lot_size = 10;
    o.security_type = "Stock";
    o.requested_instrument_quantity *= 10;
    o.executed_instrument_quantity *= 10;
    o.requested_shares_quantity = o.requested_instrument_quantity;
    o.executed_shares_quantity = o.executed_instrument_quantity;
  }
  for (const f of e.rows) {
    f.lot_size = 10;
    f.instrument_quantity *= 10;
    f.shares_quantity = f.instrument_quantity;
    f.signed_shares_quantity = f.signed_native_quantity * 10;
  }
  raw.positions[0].commission = 2.1;
  raw.positions[0].profit_abs = 97.9;
  raw.statistics_full.commission = 2.1;
  raw.statistics_full.profit_abs = 97.9;
  const result = auditTerminalPendingNativeV1(raw, options);
  assert.equal(result.status, "COMPUTED", result.reason);
  assert.equal(result.equity.cash, 1097.9);
  assert.ok(Math.abs(result.equity.fees - 2.1) < 1e-8);
  assert.equal(result.pending_orders[0].requested_native_quantity, 1);
  assert.equal(result.pending_orders[0].unfilled_instrument_quantity, 10);
  assert.equal(result.pending_orders[0].requested_notional_native, 1020);
  assert.equal(result.pending_orders[0].reported_native_shares_quantity, 10);
  assert.equal(result.pending_orders[0].shares_quantity, null);
  assert.equal(result.market_units_certified, false);
  for (const change of [
    (r) => (r.execution_export.orders[2].security_lot_size = 1),
    (r) => (r.execution_export.rows[0].shares_quantity = 1),
    (r) => (r.execution_export.rows[0].signed_shares_quantity = -10),
    (r) => (r.execution_export.orders[2].requested_shares_quantity = 1),
    (r) => (r.execution_export.orders[2].money_per_price_unit = 10),
    (r) => (r.execution_export.position_commissions[1].price_step_cost = 0.1),
    (r) => (r.statistics_full.profit_abs = 9.79),
    (r) => (r.execution_export.position_commissions[0].position_commission_total = 0.21),
  ]) {
    const tampered = structuredClone(raw);
    change(tampered);
    const unavailable = auditTerminalPendingNativeV1(tampered, options);
    assert.equal(unavailable.status, "NOT_APPLICABLE", unavailable.reason);
  }
});
