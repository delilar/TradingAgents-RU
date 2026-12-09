import assert from "node:assert/strict";
import test from "node:test";
import {
  auditNativeEquity,
  nativeEquityEvidence,
  normalizeNativeExecutions,
} from "../../dist/integrations/osengine/native-equity.js";
import { financialMetrics, markToMarket } from "../../dist/integrations/osengine/quant-foundation.js";

const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
function nativeFixture({ closed = false, feeRate = 0 } = {}) {
  const trades = [
    ["Buy", 4, 100],
    ["Sell", 3, 110],
    ["Buy", 2, 120],
    ["Sell", closed ? 3 : 1, 130],
  ];
  const rows = trades.map(([side, quantity, price], i) => ({
    execution_id: `e${i}`,
    position_ref: "p1",
    position_symbol: "SBER",
    order_ref: `o${i}`,
    side,
    time_native: `2024-01-0${i + 1}T10:00:00`,
    native_quantity: quantity,
    shares_quantity: quantity,
    lot_size: 1,
    money_per_price_unit: 1,
    price,
  }));
  const commission = trades.reduce((sum, [, qty, price]) => sum + (qty * price * feeRate) / 100, 0),
    profit = closed ? 80 - commission : 70 - commission;
  return {
    positions: [
      {
        number: 1,
        bot_name: "r",
        security_name: "SBER",
        direction: "Long",
        state: closed ? "Done" : "Open",
        volume: 6,
        commission,
        profit_abs: profit,
      },
    ],
    cash_flows: [],
    statistics_full: { profit_abs: profit, commission },
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows,
      position_commissions: [
        {
          position_ref: "p1",
          number: 1,
          bot_name: "r",
          symbol: "SBER",
          position_state: closed ? "Done" : "Open",
          open_native_quantity: closed ? 0 : 2,
          max_native_quantity: 6,
          lot_size: 1,
          security_lot_size: 1,
          security_type: "Stock",
          money_per_price_unit: 1,
          position_commission_total: commission,
          commission_type: feeRate ? "Percent" : "None",
          commission_value: feeRate,
        },
      ],
    },
  };
}
test("native MaxVolume is cumulative executed entries, not peak inventory after scale-out and re-entry", () => {
  const raw = nativeFixture(),
    normal = normalizeNativeExecutions(raw, "SBER", true);
  assert.ok(normal.executions);
  const inventory = normal.position_inventories[0];
  assert.equal(inventory.total_open_native_quantity, 6);
  assert.equal(inventory.peak_native_inventory, 4);
  assert.equal(inventory.open_native_quantity, 2);
  raw.execution_export.position_commissions[0].max_native_quantity = 4;
  raw.positions[0].volume = 4;
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
});
test("actual partial fills are summed; a desired requested quantity cannot substitute for executions", () => {
  const raw = nativeFixture({ closed: true, feeRate: 0.1 }),
    normal = normalizeNativeExecutions(raw, "SBER", true);
  assert.ok(normal.executions);
  near(normal.closed_net_pnl[0], 78.64);
  const buy = raw.execution_export.rows[0];
  buy.native_quantity = 2;
  buy.shares_quantity = 2;
  raw.execution_export.rows.splice(1, 0, {
    ...buy,
    execution_id: "e0-partial2",
    native_quantity: 2,
    shares_quantity: 2,
  });
  assert.ok(normalizeNativeExecutions(raw, "SBER", true).executions);
  raw.execution_export.rows.splice(1, 1);
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
});
test("partial-close native aggregate commission disagreement is reported rather than allocated to fictitious fills", () => {
  const raw = nativeFixture({ feeRate: 0.1 });
  // Native CommissionTotal applies cumulative opening volume to the average closing price.
  raw.positions[0].commission = 1.33;
  raw.execution_export.position_commissions[0].position_commission_total = 1.33;
  const normalized = normalizeNativeExecutions(raw, "SBER", true);
  assert.equal(normalized.executions, null);
  assert.match(normalized.reason, /commission does not reconcile/);
});
test("dynamic weighted basis reconciles cash plus actual remaining holdings and realized plus unrealized", () => {
  const raw = nativeFixture(),
    normalized = normalizeNativeExecutions(raw, "SBER", true),
    marks = [{ time: "2024-01-04T11:00:00", available_at: "2024-01-04T11:00:00", prices: { SBER: 125 } }];
  raw.positions[0].profit_abs = 70;
  raw.statistics_full.profit_abs = 70;
  const result = nativeEquityEvidence(raw, 2000, marks, normalized.executions),
    last = result.points.at(-1),
    holding = last.holdings[0];
  near(result.realized_pnl, 46 + 2 / 3);
  near(result.unrealized_pnl, 23 + 1 / 3);
  near(result.cash, 1820);
  near(result.market_value, 250);
  near(last.equity, 2070);
  assert.equal(holding.quantity, 2);
  near(holding.cost_basis, 226 + 2 / 3);
  near(holding.average_price, 113 + 1 / 3);
  assert.equal(result.accounting_identity_reconciled, true);
  assert.equal(result.native_reconciled, true);
});
test("multiasset ledger expenses entry fees immediately and keeps weighted remaining basis on partial close", () => {
  const fills = [
    { time: "2024-01-01T10:00:00Z", symbol: "SBER", quantity: 4, price: 100, fee: 0.4 },
    { time: "2024-01-01T10:00:01Z", symbol: "GAZP", quantity: 10, price: 20, fee: 0.2 },
    { time: "2024-01-02T10:00:00Z", symbol: "SBER", quantity: -2, price: 110, fee: 0.22 },
  ];
  const ledger = markToMarket(
      1000,
      fills,
      [{ time: "2024-01-02T11:00:00Z", prices: { SBER: 90, GAZP: 21 } }],
      9.18,
    ),
    point = ledger.points[0];
  near(point.cash, 619.18);
  near(point.market_value, 390);
  near(point.cost_basis, 400);
  near(point.fees_to_date, 0.82);
  near(point.realized_pnl, 19.18);
  near(point.unrealized_pnl, -10);
  near(point.equity, 1009.18);
  near(point.cash + point.holdings.reduce((sum, h) => sum + h.market_value, 0), point.equity);
  near(point.realized_pnl + point.unrealized_pnl, point.equity - 1000);
  assert.equal(ledger.reconciled, true);
});
test("daily drawdown includes initial capital and interim marked losses for dynamically sized holdings", () => {
  const fills = [
    { time: "2024-01-01T10:00:00Z", symbol: "SBER", quantity: 1, price: 100, fee: 0 },
    { time: "2024-01-03T10:00:00Z", symbol: "SBER", quantity: 1, price: 80, fee: 0 },
  ];
  const marks = [100, 80, 90].map((price, i) => ({
      time: `2024-01-0${i + 1}T20:00:00Z`,
      prices: { SBER: price },
    })),
    ledger = markToMarket(1000, fills, marks);
  assert.deepEqual(
    ledger.points.map((p) => p.equity),
    [1000, 980, 1000],
  );
  near(financialMetrics([1000, ...ledger.points.map((p) => p.equity)], 252).max_drawdown, 0.02);
});
test("missing last mark leaves unrealized/equity unknown and does not manufacture zero drawdown", () => {
  const ledger = markToMarket(
    1000,
    [{ time: "2024-01-01T10:00:00Z", symbol: "SBER", quantity: 2, price: 100, fee: 0.2 }],
    [
      { time: "2024-01-01T20:00:00Z", prices: { SBER: 100 } },
      { time: "2024-01-02T20:00:00Z", prices: {} },
    ],
  );
  assert.equal(ledger.net_pnl, null);
  assert.equal(ledger.unrealized_pnl, null);
  assert.equal(ledger.reconciled, false);
  assert.equal(financialMetrics([1000, ...ledger.points.map((p) => p.equity)], 252).status, "NOT_APPLICABLE");
});
test("fills after final causal mark do not leak terminal closed trades, fees or profit factor", () => {
  const raw = nativeFixture({ closed: true, feeRate: 0.1 });
  const audit = auditNativeEquity(raw, {
    capital: 2000,
    ticker: "SBER",
    timeframe: "Day",
    cutoff: "2024-01-02T00:00:00",
    candles: [{ date: "2024-01-01", time: "000000", prices: [100, 100, 100, 100, 1000] }],
    moexRubleSharesVerified: true,
  });
  assert.equal(audit.unprocessed_fills, 3);
  assert.equal(audit.realized_pnl, null);
  assert.equal(audit.unrealized_pnl, null);
  assert.equal(audit.net_pnl, null);
  assert.equal(audit.fees, null);
  assert.equal(audit.metrics.profit_factor, null);
  assert.equal(audit.metrics.closed_trades, null);
  assert.equal(audit.confirmed_drawdown, null);
});
test("unmodeled dividends and other native cash movements fail closed for dynamic equity", () => {
  const raw = nativeFixture(),
    executions = normalizeNativeExecutions(raw, "SBER", true).executions;
  for (const flow of [
    { type: "dividend", amount: 10 },
    { type: "deposit", amount: 100 },
    { type: "unknown" },
  ]) {
    const result = nativeEquityEvidence({ ...raw, cash_flows: [flow] }, 2000, [], executions);
    assert.equal(result.status, "NOT_APPLICABLE");
    assert.equal(result.net_pnl, null);
    assert.equal(result.fees, null);
    assert.match(result.reason, /cash/);
  }
});

function withFailedUnfilled() {
  const raw = nativeFixture({ closed: true, feeRate: 0.1 });
  raw.execution_export.orders_provenance = "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED";
  raw.execution_export.orders = raw.execution_export.rows.map((row) => ({
    order_ref: row.order_ref,
    position_ref: row.position_ref,
    position_number_native: 1,
    bot_name: "r",
    position_symbol: "SBER",
    leg: row.side === "Buy" ? "open" : "close",
    side: row.side,
    state: "Done",
    requested_native_quantity: row.native_quantity,
    executed_native_quantity: row.native_quantity,
  }));
  raw.positions.push({
    number: 2,
    bot_name: "r",
    security_name: "SBER",
    direction: "None",
    state: "OpeningFail",
    volume: 0,
    profit_abs: 0,
    commission: 0,
  });
  raw.execution_export.position_commissions.push({
    position_ref: "failed",
    number: 2,
    bot_name: "r",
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
  raw.execution_export.orders.push({
    order_ref: "failed-order",
    position_ref: "failed",
    position_number_native: 2,
    bot_name: "r",
    position_symbol: "SBER",
    leg: "open",
    side: "Buy",
    state: "Fail",
    requested_native_quantity: 2,
    executed_native_quantity: 0,
  });
  return raw;
}
test("proven zero-executed OpeningFail remains a rejected order fact without invalidating filled equity", () => {
  const raw = withFailedUnfilled(),
    normalized = normalizeNativeExecutions(raw, "SBER", true);
  assert.ok(normalized.executions);
  assert.equal(normalized.executions.fills.length, 4);
  assert.equal(normalized.ignored_unfilled_count, 1);
  assert.equal(normalized.ignored_unfilled[0].orders[0].requested_native_quantity, 2);
  const result = nativeEquityEvidence(
    raw,
    2000,
    [{ time: "2024-01-04T11:00:00", available_at: "2024-01-04T11:00:00", prices: {} }],
    normalized.executions,
  );
  near(result.net_pnl, 78.64);
  assert.equal(result.aggregate.closed_trades, 1);
  assert.equal(result.ignored_unfilled_count, 1);
  assert.equal(result.native_reconciled, true);
  assert.equal(normalized.closed_net_pnl.length, 1);
});
test("zero-executed failure requires native order coverage; any fee, fill or unknown state prevents exclusion", () => {
  const changes = [
    (raw) => {
      raw.positions[1].commission = 0.01;
    },
    (raw) => {
      raw.positions[1].profit_abs = 0.01;
    },
    (raw) => {
      raw.execution_export.position_commissions[1].max_native_quantity = 1;
    },
    (raw) => {
      raw.execution_export.orders.at(-1).executed_native_quantity = 0.5;
    },
    (raw) => {
      raw.execution_export.orders.at(-1).state = "Active";
    },
    (raw) => {
      raw.positions[1].state = "ClosingFail";
    },
    (raw) => {
      raw.execution_export.position_commissions.pop();
    },
    (raw) => {
      raw.execution_export.orders.pop();
    },
    (raw) => {
      delete raw.positions[1].profit_abs;
    },
    (raw) => {
      delete raw.execution_export.orders_provenance;
    },
    (raw) => {
      raw.execution_export.complete = false;
    },
    (raw) => {
      raw.execution_export.rows.push({
        ...raw.execution_export.rows[0],
        execution_id: "hidden",
        order_ref: "failed-order",
        position_ref: "failed",
      });
    },
  ];
  for (const change of changes) {
    const raw = withFailedUnfilled();
    change(raw);
    const normalized = normalizeNativeExecutions(raw, "SBER", true);
    assert.equal(normalized.executions, null);
    assert.equal(nativeEquityEvidence(raw, 2000, [], null).status, "NOT_APPLICABLE");
  }
});
