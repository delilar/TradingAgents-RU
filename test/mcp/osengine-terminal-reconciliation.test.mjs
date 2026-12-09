import assert from "node:assert/strict";
import test from "node:test";
import { auditTerminalReconciliation } from "../../dist/integrations/osengine/terminal-reconciliation.js";

// Minimal numeric evidence extracted from real archived ta_d2175c5d37564c36a8b5f5fbec0b55f0.
const fixture = () => ({
  raw: {
    statistics_full: { profit_abs: -23.18936 },
    cash_flows: [],
    positions: [
      {
        number: 1,
        bot_name: "r",
        security_name: "SBERP.txt",
        direction: "Long",
        state: "Done",
        entry_price: 300,
        profit_abs: -22.99381,
        commission: 1.51381,
      },
      {
        number: 6,
        bot_name: "r",
        security_name: "SBERP.txt",
        direction: "Long",
        state: "Open",
        entry_price: 291.1,
        profit_abs: -0.19555,
        commission: 0.14555,
      },
    ],
    execution_export: {
      complete: true,
      cutoff_native: "2025-09-26T23:01:00",
      requested_end_native: "2025-09-26T23:00:00",
      position_commissions: [
        {
          number: 6,
          bot_name: "r",
          symbol: "SBERP.txt",
          position_state: "Open",
          open_native_quantity: 1,
          max_native_quantity: 1,
          lot_size: 1,
          money_per_price_unit: 1,
          position_commission_total: 0.14555,
        },
      ],
    },
  },
  independent: {
    status: "COMPUTED",
    equity_complete: true,
    native_reconciled: false,
    net_pnl: -22.95936,
    realized_pnl: -23.13936,
    fees: 1.65936,
    fee_basis: "VERIFIED_PERCENT_MODEL",
    cutoff: "2025-09-26T20:00:00Z",
    points: [{ time: "2025-09-26T20:00:00Z", equity: 99977.04064, unrealized_pnl: 0.18 }],
  },
  context: {
    ticker: "SBERP",
    timeframe: "Hour1",
    time_zone: "Europe/Moscow",
    timestamp_basis: "bar_start",
    candles: [
      { date: "2025-09-26", time: "220000", prices: [291.66, 291.74, 291.28, 291.28, 13179] },
      { date: "2025-09-26", time: "230000", prices: [291.29, 291.64, 291.05, 291.05, 24141] },
    ],
  },
});
test("terminal rule explains real 23 kopek delta without admitting future candle", () => {
  const f = fixture(),
    before = JSON.stringify(f);
  const result = auditTerminalReconciliation(f.raw, f.independent, f.context);
  assert.equal(result.status, "EXPLAINED_NONCAUSAL_TERMINAL_MARK");
  assert.ok(Math.abs(result.delta + 0.23) < 1e-8);
  assert.equal(result.native_reconciled, false);
  assert.equal(result.primary_metrics_changed, false);
  assert.equal(result.components[0].terminal_close_causally_available, false);
  assert.equal(result.components[0].terminal_bar_available_at, "2025-09-26T21:00:00.000Z");
  assert.equal(JSON.stringify(f), before);
});
test("terminal attribution rejects fee mismatch and absent terminal candle evidence", () => {
  const f = fixture();
  f.independent.fees += 0.1;
  assert.equal(auditTerminalReconciliation(f.raw, f.independent, f.context).status, "UNEXPLAINED");
  const g = fixture();
  g.context.candles.pop();
  assert.equal(auditTerminalReconciliation(g.raw, g.independent, g.context).status, "UNEXPLAINED");
});
test("native implied close is insufficient without exact position inventory and full independent equity", () => {
  const f = fixture();
  f.raw.execution_export.position_commissions[0].open_native_quantity = 2;
  assert.equal(auditTerminalReconciliation(f.raw, f.independent, f.context).status, "UNEXPLAINED");
  const g = fixture();
  g.independent.equity_complete = false;
  assert.equal(auditTerminalReconciliation(g.raw, g.independent, g.context).status, "UNEXPLAINED");
});

test("terminal rule refuses simplistic attribution after a partial close", () => {
  const f = fixture();
  f.raw.execution_export.position_commissions[0].max_native_quantity = 2;
  assert.equal(auditTerminalReconciliation(f.raw, f.independent, f.context).status, "UNEXPLAINED");
});

function withUnfilledProof() {
  const f = fixture(),
    e = f.raw.execution_export;
  e.schema_version = 1;
  e.provenance = "OSENGINE_MYTRADES";
  e.orders_provenance = "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED";
  e.rows = [];
  f.raw.positions.push({
    number: 7,
    bot_name: "r",
    security_name: "SBERP.txt",
    direction: "Long",
    state: "OpeningFail",
    entry_price: 0,
    volume: 0,
    profit_abs: 0,
    commission: 0,
  });
  e.position_commissions.push({
    position_ref: "unfilled:7",
    number: 7,
    bot_name: "r",
    symbol: "SBERP.txt",
    position_state: "OpeningFail",
    open_native_quantity: 0,
    max_native_quantity: 0,
    position_commission_total: 0,
  });
  e.orders = [
    {
      order_ref: "unfilled:7:order",
      position_ref: "unfilled:7",
      position_number_native: 7,
      bot_name: "r",
      position_symbol: "SBERP.txt",
      leg: "open",
      side: "Buy",
      state: "Cancel",
      requested_native_quantity: 100,
      executed_native_quantity: 0,
    },
  ];
  return f;
}
test("terminal attribution reuses zero-executed cancelled-order proof without changing primary evidence", () => {
  const f = withUnfilledProof(),
    before = JSON.stringify(f);
  const result = auditTerminalReconciliation(f.raw, f.independent, f.context);
  assert.equal(result.status, "EXPLAINED_NONCAUSAL_TERMINAL_MARK");
  assert.equal(result.ignored_unfilled_count, 1);
  assert.equal(result.ignored_unfilled[0].orders[0].order_ref, "unfilled:7:order");
  assert.equal(result.native_reconciled, false);
  assert.equal(result.primary_metrics_changed, false);
  assert.equal(JSON.stringify(f), before);
});
test("terminal attribution keeps failed-order fees and unknown executions unexplained", () => {
  const fee = withUnfilledProof();
  fee.raw.positions.at(-1).commission = 0.01;
  assert.equal(auditTerminalReconciliation(fee.raw, fee.independent, fee.context).status, "UNEXPLAINED");
  const unknown = withUnfilledProof();
  delete unknown.raw.execution_export.orders[0].executed_native_quantity;
  assert.equal(
    auditTerminalReconciliation(unknown.raw, unknown.independent, unknown.context).status,
    "UNEXPLAINED",
  );
  const trades = withUnfilledProof();
  trades.raw.execution_export.rows = [{ position_ref: "unfilled:7", order_ref: "unfilled:7:order" }];
  assert.equal(
    auditTerminalReconciliation(trades.raw, trades.independent, trades.context).status,
    "UNEXPLAINED",
  );
});
