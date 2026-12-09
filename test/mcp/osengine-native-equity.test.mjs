import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  auditNativeEquity,
  nativeEquityEvidence,
  nativeMoscowTimestamp,
  normalizeNativeExecutions,
} from "../../dist/integrations/osengine/native-equity.js";

const report = {
  positions: [{ state: "Open", direction: "Long", volume: 1, profit_abs: 1, commission: 1 }],
  cash_flows: [],
  statistics_full: { profit_abs: 1, commission: 1 },
};
const executions = {
  provenance: "OSENGINE_MYTRADES",
  complete: true,
  quantity_unit: "SHARES",
  commission_currency: "RUB",
  fills: [
    {
      id: "t1",
      time: "2024-01-01T10:00:00.0000000",
      symbol: "SBER",
      side: "Buy",
      quantity: 1,
      price: 10,
      commission: 1,
    },
  ],
};
test("native dates explicitly interpreted as Moscow independent of process timezone", () => {
  assert.equal(nativeMoscowTimestamp("2024-01-01T10:00:00.1234567"), "2024-01-01T07:00:00.123Z");
  assert.equal(nativeMoscowTimestamp("2024-01-01T10:00:00+03:00"), "2024-01-01T07:00:00.000Z");
  assert.throws(() => nativeMoscowTimestamp("2024-01-01"), /DateTime/);
});
test("aggregate native position cannot substitute for missing executions", () => {
  const result = nativeEquityEvidence(report, 100, []);
  assert.equal(result.status, "NOT_APPLICABLE");
  assert.equal(result.aggregate.net_matches, true);
  assert.equal(result.net_pnl, null);
});
test("exact normalized execution yields open marked PnL and independent native reconciliation", () => {
  const result = nativeEquityEvidence(
    report,
    100,
    [{ time: "2024-01-01T10:05:00", available_at: "2024-01-01T10:05:00", prices: { SBER: 12 } }],
    executions,
  );
  assert.equal(result.equity_complete, true);
  assert.equal(result.realized_pnl, -1);
  assert.equal(result.unrealized_pnl, 2);
  assert.equal(result.native_reconciled, true);
  const missing = nativeEquityEvidence(
    report,
    100,
    [{ time: "2024-01-01T10:05:00", available_at: "2024-01-01T10:05:00", prices: {} }],
    executions,
  );
  assert.equal(missing.net_pnl, null);
  assert.equal(missing.native_reconciled, null);
  assert.throws(
    () =>
      nativeEquityEvidence(
        report,
        100,
        [{ time: "2024-01-01T10:05:00", available_at: "2024-01-01T10:10:00", prices: { SBER: 12 } }],
        executions,
      ),
    /future/,
  );
  assert.equal(
    nativeEquityEvidence(report, 100, [], {
      ...executions,
      fills: [{ ...executions.fills[0], commission: null }],
    }).status,
    "NOT_APPLICABLE",
  );
});

test("native candle mark end must precede cutoff for daily and intraday", () => {
  const bars = [{ date: "2024-01-01", time: "000000", prices: [10, 12, 9, 11, 100] }];
  const noFuture = auditNativeEquity(
    { ...report, tester_settings: { time_end: "2024-01-01T12:00:00" } },
    { capital: 100, ticker: "SBER", timeframe: "Day", candles: bars },
  );
  assert.equal(noFuture.available_marks, 0);
  assert.equal(noFuture.excluded_incomplete_bars, 1);
  const closed = auditNativeEquity(report, {
    capital: 100,
    ticker: "SBER",
    timeframe: "Day",
    candles: bars,
    cutoff: "2024-01-02T00:00:00",
  });
  assert.equal(closed.available_marks, 1);
  const intra = auditNativeEquity(report, {
    capital: 100,
    ticker: "SBER",
    timeframe: "Hour1",
    candles: [{ ...bars[0], time: "100000" }],
    cutoff: "2024-01-01T10:30:00",
  });
  assert.equal(intra.available_marks, 0);
});

test("native percent turnover fees require verified share units and reconciliation per position", () => {
  const raw = {
    positions: [
      {
        number: 1,
        bot_name: "robot",
        security_name: "SBER.txt",
        direction: "Long",
        state: "Open",
        volume: 2,
        commission: 1,
      },
    ],
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows: [
        {
          execution_id: "e1",
          position_ref: "p1",
          position_symbol: "SBER.txt",
          side: "Buy",
          time_native: "2024-01-01T10:00:00",
          native_quantity: 2,
          shares_quantity: 20,
          lot_size: 10,
          money_per_price_unit: 1,
          price: 100,
        },
      ],
      position_commissions: [
        {
          position_ref: "p1",
          number: 1,
          bot_name: "robot",
          position_state: "Open",
          open_native_quantity: 2,
          max_native_quantity: 2,
          symbol: "SBER.txt",
          lot_size: 10,
          security_lot_size: 10,
          security_type: "Stock",
          money_per_price_unit: 1,
          position_commission_total: 1,
          commission_type: "Percent",
          commission_value: 0.05,
        },
      ],
    },
  };
  assert.equal(normalizeNativeExecutions(raw, "SBER", false).executions, null);
  const normalized = normalizeNativeExecutions(raw, "SBER", true);
  assert.equal(normalized.fee_basis, "VERIFIED_PERCENT_MODEL");
  assert.equal(normalized.executions.fills[0].quantity, 20);
  assert.equal(normalized.executions.fills[0].commission, 1);
  raw.execution_export.position_commissions[0].position_commission_total = 2;
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
  raw.execution_export.position_commissions[0].position_commission_total = 1;
  raw.execution_export.position_commissions[0].security_lot_size = 1;
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
});

test("complete flag cannot conceal a missing entire native position or zero-cost fill history", () => {
  const raw = {
    positions: [
      {
        number: 1,
        bot_name: "r",
        security_name: "SBER",
        direction: "Long",
        state: "Open",
        volume: 1,
        commission: 0,
      },
    ],
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows: [],
      position_commissions: [],
    },
  };
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
  raw.execution_export.position_commissions = [
    {
      position_ref: "p",
      number: 1,
      bot_name: "r",
      symbol: "SBER",
      position_state: "Open",
      open_native_quantity: 1,
      max_native_quantity: 1,
      lot_size: 1,
      security_lot_size: 1,
      security_type: "Stock",
      money_per_price_unit: 1,
      position_commission_total: 0,
      commission_type: "None",
      commission_value: 0,
    },
  ];
  assert.match(normalizeNativeExecutions(raw, "SBER", true).reason, /volumes/);
});

test("unspecified native security type resolves only with verified MOEX share dataset and instrument units", () => {
  const raw = {
    positions: [
      {
        number: 1,
        bot_name: "r",
        security_name: "SBER.txt",
        direction: "Long",
        state: "Open",
        volume: 1,
        commission: 0.1,
      },
    ],
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows: [
        {
          execution_id: "e",
          position_ref: "p",
          position_symbol: "SBER.txt",
          side: "Buy",
          time_native: "2024-01-01T10:00:00",
          native_quantity: 1,
          shares_quantity: null,
          instrument_quantity: 1,
          lot_size: 1,
          money_per_price_unit: 1,
          price: 100,
        },
      ],
      position_commissions: [
        {
          position_ref: "p",
          number: 1,
          bot_name: "r",
          symbol: "SBER.txt",
          position_state: "Open",
          open_native_quantity: 1,
          max_native_quantity: 1,
          lot_size: 1,
          security_lot_size: 1,
          security_type: "None",
          money_per_price_unit: 1,
          position_commission_total: 0.1,
          commission_type: "Percent",
          commission_value: 0.1,
        },
      ],
    },
  };
  assert.equal(normalizeNativeExecutions(raw, "SBER", false).executions, null);
  const result = normalizeNativeExecutions(raw, "SBER", true);
  assert.equal(result.executions.fills[0].quantity, 1);
  assert.equal(result.quantity_basis, "VERIFIED_MOEX_SHARE_DATASET_NATIVE_LOT");
  raw.execution_export.rows[0].instrument_quantity = 10;
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
});

test("closed net trade returns are reconstructed from executed turnover for PF and reconciled individually", () => {
  const positions = [
    {
      number: 1,
      bot_name: "r",
      security_name: "SBER",
      direction: "Long",
      state: "Done",
      volume: 1,
      commission: 0.21,
      profit_abs: 9.79,
    },
    {
      number: 2,
      bot_name: "r",
      security_name: "SBER",
      direction: "Long",
      state: "Done",
      volume: 1,
      commission: 0.19,
      profit_abs: -10.19,
    },
  ];
  const position_commissions = positions.map((p) => ({
    position_ref: `p${p.number}`,
    number: p.number,
    bot_name: "r",
    symbol: "SBER",
    position_state: "Done",
    open_native_quantity: 0,
    max_native_quantity: 1,
    lot_size: 1,
    security_lot_size: 1,
    security_type: "Stock",
    money_per_price_unit: 1,
    position_commission_total: p.commission,
    commission_type: "Percent",
    commission_value: 0.1,
  }));
  const rows = positions.flatMap((p) =>
    [100, p.number === 1 ? 110 : 90].map((price, i) => ({
      execution_id: `e${p.number}-${i}`,
      position_ref: `p${p.number}`,
      position_symbol: "SBER",
      side: i ? "Sell" : "Buy",
      time_native: `2024-01-0${i + 1}T10:00:00`,
      native_quantity: 1,
      shares_quantity: 1,
      lot_size: 1,
      money_per_price_unit: 1,
      price,
    })),
  );
  const raw = {
    positions,
    cash_flows: [],
    statistics_full: { profit_abs: -0.4 },
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows,
      position_commissions,
    },
  };
  const normalized = normalizeNativeExecutions(raw, "SBER", true);
  assert.equal(normalized.closed_net_pnl.length, 2);
  assert.ok(Math.abs(normalized.closed_net_pnl[0] - 9.79) < 1e-10);
  assert.ok(Math.abs(normalized.closed_net_pnl[1] + 10.19) < 1e-10);
  const audit = auditNativeEquity(raw, {
    capital: 1000,
    ticker: "SBER",
    timeframe: "Day",
    candles: [
      { date: "2024-01-01", time: "000000", prices: [100, 100, 100, 100, 1] },
      { date: "2024-01-02", time: "000000", prices: [100, 100, 100, 100, 1] },
    ],
    cutoff: "2024-01-03T00:00:00",
    moexRubleSharesVerified: true,
  });
  assert.equal(audit.metrics.closed_trades, 2);
  assert.ok(Math.abs(audit.metrics.profit_factor - 9.79 / 10.19) < 1e-10);
  raw.positions[0].profit_abs = 8;
  assert.equal(normalizeNativeExecutions(raw, "SBER", true).executions, null);
});

test("matching net PnL cannot hide contradictory native commission totals", () => {
  const result = nativeEquityEvidence(
    { ...report, statistics_full: { profit_abs: 1, commission: 2 } },
    100,
    [{ time: "2024-01-01T10:05:00", available_at: "2024-01-01T10:05:00", prices: { SBER: 12 } }],
    executions,
  );
  assert.equal(result.net_pnl, 1);
  assert.equal(result.commission_reconciled, false);
  assert.equal(result.native_reconciled, false);
});

test("zero executed Done positions are not counted as closed trades or zero-return wins", () => {
  const raw = {
    positions: [
      {
        number: 1,
        bot_name: "r",
        security_name: "SBER",
        direction: "Long",
        state: "Done",
        volume: 0,
        profit_abs: 0,
        commission: 0,
      },
    ],
    cash_flows: [],
    statistics_full: { profit_abs: 0, commission: 0 },
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      rows: [],
      position_commissions: [
        {
          position_ref: "p1",
          number: 1,
          bot_name: "r",
          symbol: "SBER",
          position_state: "Done",
          open_native_quantity: 0,
          max_native_quantity: 0,
          lot_size: 1,
          security_lot_size: 1,
          security_type: "Stock",
          money_per_price_unit: 1,
          position_commission_total: 0,
          commission_type: "None",
          commission_value: 0,
        },
      ],
    },
  };
  const normalized = normalizeNativeExecutions(raw, "SBER", true);
  assert.deepEqual(normalized.closed_net_pnl, []);
  const result = nativeEquityEvidence(
    raw,
    100,
    [{ time: "2024-01-01T10:05:00", available_at: "2024-01-01T10:05:00", prices: {} }],
    normalized.executions,
  );
  assert.equal(result.aggregate.closed_trades, 0);
  assert.equal(result.aggregate.ignored_unfilled_positions, 1);
});
