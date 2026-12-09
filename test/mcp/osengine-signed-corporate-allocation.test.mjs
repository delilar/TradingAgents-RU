// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import test from "node:test";
import { previewTestOnlySignedCorporateAllocation } from "../../dist/integrations/osengine/allocation.js";
import { arcFingerprint } from "../../dist/integrations/osengine/arc-fingerprint.js";
import { nativeArchive } from "./helpers/final-v4-fixtures.mjs";

const key = createPrivateKey({
  key: Buffer.from("302e020100300506032b657004220420" + "1f".repeat(32), "hex"),
  format: "der",
  type: "pkcs8",
});
const signed = (body) => ({
  authority: "TEST_ONLY_ED25519_FIXTURE_V1",
  body,
  signature: sign(null, Buffer.from("TradingAgents/FINAL-V4/" + arcFingerprint(body)), key).toString(
    "base64",
  ),
});
const protocol = "c".repeat(64),
  refs = [
    {
      issuer: "TEST_ONLY",
      document: "synthetic scoped archive and exchange statement",
      sha256: "d".repeat(64),
    },
  ];
const day = (start, i) =>
  new Date(Date.parse(start + "T00:00:00Z") + 86400000 * i).toISOString().slice(0, 10);
const stamp = (date, time) => date + "T" + time + "+03:00";
function interval(ticker, evaluation) {
  const a = ticker === "SBER",
    isin = a ? "RU0009029540" : "RU0007661625",
    candidate = ticker,
    symbol = ticker + ".txt";
  const start = evaluation ? "2030-06-03" : "2030-01-07",
    days = evaluation ? 4 : 91,
    date = (i) => day(start, i),
    last = date(days - 1);
  const run = "ta_" + (evaluation ? (a ? "1" : "2") : a ? "3" : "4").repeat(32),
    archive = nativeArchive(0, run),
    identity = { exchange: "MOEX", engine: "stock", market: "shares", board: "TQBR", ticker, isin };
  Object.assign(archive.dataset, {
    ticker,
    name: symbol,
    requested_from: start,
    requested_to: last,
    corporate_adjustments: "not_applied",
    quality: { market_metadata: { listing: { identity } } },
  });
  Object.assign(archive.request.spec, {
    ticker,
    from: start,
    to: last,
    capital: 10000,
    commission_percent: 1,
  });
  const prices = Array.from({ length: days }, (_, i) =>
    evaluation ? (i === 0 ? 100 : a ? 55 : 220) : 100 + (a ? (i * 7) % 17 : (i * 13) % 23),
  );
  Object.assign(archive.market, {
    ticker,
    candles: prices.map((px, i) => ({ date: date(i), time: "000000", prices: [px, px, px, px, 1000] })),
  });
  const currentLot = (i) => (evaluation && i > 0 ? (a ? 2 : 5) : 1);
  const report = archive.report,
    ex = report.execution_export;
  Object.assign(report.tester_settings, { time_start: start + "T00:00:00", time_end: last + "T23:59:59" });
  Object.assign(ex, {
    cash_flows: [],
    cutoff_native: last + "T23:59:59.0000000",
    requested_end_native: last + "T23:59:59",
  });
  const opening = 10,
    closing = evaluation ? (a ? 20 : 5) : 10,
    buyTime = a ? "10:01:00" : "10:02:00",
    sellTime = a ? "15:01:00" : "15:02:00";
  const ledgerRows = [
    { i: 0, qty: opening, time: buyTime },
    { i: days - 1, qty: closing, time: sellTime },
  ];
  const liquidity = [];
  for (const [j, { i, qty, time }] of ledgerRows.entries()) {
    const lot = currentLot(i),
      r = ex.rows[j],
      o = ex.orders[j],
      native = qty / lot;
    Object.assign(r, {
      symbol,
      position_symbol: symbol,
      time_native: date(i) + "T" + time + ".0000000",
      native_quantity: native,
      signed_native_quantity: j === 0 ? native : -native,
      lot_size: lot,
      shares_quantity: qty,
      signed_shares_quantity: j === 0 ? qty : -qty,
      price: prices[i],
    });
    Object.assign(o, {
      position_symbol: symbol,
      time_create_native: date(i) + "T09:30:00",
      lot_size: lot,
      security_lot_size: lot,
      requested_native_quantity: native,
      executed_native_quantity: native,
      requested_shares_quantity: qty,
      executed_shares_quantity: qty,
    });
    liquidity.push({
      execution_id: r.execution_id,
      observed_at: stamp(date(i), "09:45:00"),
      available_at: stamp(date(i), "09:46:00"),
      cumulative_session_shares: 500,
    });
  }
  const fee = (closing * prices.at(-1) + opening * prices[0]) / 100,
    profit = closing * prices.at(-1) - opening * prices[0] - fee;
  Object.assign(ex.position_commissions[0], {
    symbol,
    commission_type: "Percent",
    commission_value: 1,
    position_commission_total: fee,
    max_native_quantity: opening,
    lot_size: 1,
    security_lot_size: 1,
  });
  Object.assign(report.positions[0], {
    security_name: symbol,
    open_time: start + "T" + buyTime,
    close_time: last + "T" + sellTime,
    entry_price: prices[0],
    close_price: prices.at(-1),
    commission: fee,
    profit_abs: profit,
    volume: opening,
  });
  Object.assign(report.statistics_full, { profit_abs: profit, commission: fee });
  const events = [],
    taxes = [];
  if (evaluation) {
    events.push({
      id: "R",
      kind: a ? "SPLIT" : "CONSOLIDATION",
      available_at: stamp(date(0), "08:00:00"),
      effective_at: stamp(date(1), "08:00:00"),
      new_shares: a ? 2 : 1,
      old_shares: a ? 1 : 2,
    });
    events.push({
      id: "D",
      kind: "DIVIDEND",
      available_at: stamp(date(0), "08:00:00"),
      entitlement_at: stamp(date(1), "14:00:00"),
      payment_at: stamp(date(a ? 2 : 5), "09:00:00"),
      net_per_share: a ? 4 : 8,
    });
  } else {
    // An actual cash entitlement changes calibration returns while the raw close remains unchanged.
    events.push({
      id: "D",
      kind: "DIVIDEND",
      available_at: stamp(date(0), "08:00:00"),
      entitlement_at: stamp(date(6), "14:00:00"),
      payment_at: stamp(date(12), "09:00:00"),
      net_per_share: a ? 4 : 8,
    });
  }
  taxes.push({
    event_id: "D",
    gross_per_share: a ? 5 : 10,
    tax_fraction: 0.2,
    rounding: "NET_PER_SHARE_NO_ROUNDING",
    basis: "fixture",
    payment_basis: "VERIFIED_RECEIPT_OR_UNPAID_RECEIVABLE",
  });
  const body = {
    kind: "FINAL_V4_MARKET",
    classification: "TEST_ONLY",
    protocol_hash: protocol,
    candidate_id: candidate,
    identity,
    dataset_hash: archive.dataset.sha256,
    market_snapshot_hash: arcFingerprint(archive.market),
    period_from: stamp(start, "00:00:00"),
    cutoff: stamp(last, "23:59:59"),
    periods_per_year: 365,
    ...(evaluation ? { evaluation_run: run } : {}),
    price_basis: "RAW_UNADJUSTED",
    coverage_method: "INDEPENDENT_COMPLETE_REGISTRY_AND_SESSION_RECONCILIATION",
    marks: prices.map((price, i) => ({
      bar_start: stamp(date(i), "00:00:00"),
      bar_close: stamp(date(i), "18:00:00"),
      available_at: stamp(date(i), "18:00:01"),
      time: stamp(date(i), "23:59:59"),
      price,
    })),
    events,
    taxes,
    sources: refs,
    portfolio_execution: {
      model: "DATED_MYTRADES_SHARED_CASH_V2",
      currency: "RUB",
      volume_unit: "SHARES",
      archive_hash: arcFingerprint(archive),
      sector: a ? "Bank" : "Gas",
      dated_lots: prices.map((_, i) => ({ date: date(i), shares_per_lot: currentLot(i) })),
      liquidity,
    },
  };
  return { archive, receipt: signed(body) };
}
function fixture() {
  return {
    classification: "TEST_ONLY",
    protocol_hash: protocol,
    candidates: ["SBER", "GAZP"].map((id) => ({
      id,
      calibration: interval(id, false),
      evaluation: interval(id, true),
    })),
    settings: {
      period: "week",
      correlation: "pearson",
      covariance: "sample",
      linkage: "average",
      min_correlation: 0,
    },
    limits: {
      capital: 100000,
      max_position_fraction: 0.5,
      max_symbol_fraction: 0.5,
      max_sector_fraction: 0.5,
      max_volume_fraction: 0.1,
      max_concurrent: 2,
    },
  };
}
function resign(x) {
  x.receipt.body.portfolio_execution.archive_hash = arcFingerprint(x.archive);
  x.receipt = signed(x.receipt.body);
}
test("signed v4 multi-candidate HRP compounds marked total returns and replays one funded cash account across splits, dated lots, dividends and both fees", () => {
  const f = fixture(),
    r = previewTestOnlySignedCorporateAllocation(f);
  assert.equal(r.classification, "TEST_ONLY");
  assert.equal(r.permits_allocation, false);
  assert.equal(r.permits_admission, false);
  assert.equal(r.reconciled, true);
  assert.equal(r.shared.corporate.model, "DATED_EXECUTION_SHARED_CASH_V2");
  assert.equal(r.periods.length, 13);
  const firstCal = f.candidates[0].calibration.archive.market.candles[6].prices[3];
  assert.ok(
    Math.abs(r.calibration_returns[0].returns[0] - (10 * (firstCal - 100) - 10 + 40) / 10000) < 1e-12,
  );
  assert.deepEqual(
    r.shared.corporate.funded_fills.map((p) => [p.quantity, p.fee]),
    [
      [10, 10],
      [10, 10],
      [-20, 11],
      [-5, 11],
    ],
  );
  assert.deepEqual(
    r.shared.corporate.balances.map((b) => [b.cash, b.dividend_receivable, b.dividend_cash_received]),
    [
      [97980, 0, 0],
      [97980, 120, 0],
      [98060, 40, 80],
      [100238, 40, 80],
    ],
  );
  assert.equal(r.shared.final_equity, 100278);
  assert.deepEqual(
    r.reports[0].points.map((p) => p.shares),
    [10, 20, 20, 0],
  );
  assert.deepEqual(
    r.reports[1].points.map((p) => p.shares),
    [10, 5, 5, 0],
  );
  assert.deepEqual(previewTestOnlySignedCorporateAllocation(f), r);
});
test("causal liquidity scales the archived entry and rebase exit with their own fees and entitlements", () => {
  const f = fixture(),
    c = f.candidates[0].evaluation;
  c.receipt.body.portfolio_execution.liquidity[0].cumulative_session_shares = 40;
  resign(c);
  const r = previewTestOnlySignedCorporateAllocation(f),
    fills = r.shared.corporate.funded_fills.filter((x) => x.instrument === "SBER");
  assert.deepEqual(
    fills.map((x) => x.quantity),
    [4, -8],
  );
  assert.equal(fills[0].fee, 4);
  assert.ok(Math.abs(fills[1].fee - 4.4) < 1e-10);
  assert.equal(r.shared.corporate.cash_received, 32);
});
const negatives = [
  [
    "duplicated nested native cash flows",
    (c) => c.archive.report.execution_export.cash_flows.push({ amount: 80 }),
    /too_big|Too big/,
  ],
  [
    "missing native cash-flow register",
    (c) => {
      delete c.archive.report.execution_export.cash_flows;
    },
    /cash_flows/,
  ],
  [
    "inconsistent journal entry time",
    (c) => {
      c.archive.report.positions[0].open_time = "2030-06-03T10:00:59";
    },
    /journal timestamps/,
  ],
  [
    "inconsistent journal exit time",
    (c) => {
      c.archive.report.positions[0].close_time = "2030-06-06T14:59:59";
    },
    /journal timestamps/,
  ],
  [
    "inconsistent journal entry price",
    (c) => {
      c.archive.report.positions[0].entry_price += 1;
    },
    /journal timestamps or prices/,
  ],
  [
    "inconsistent journal exit price",
    (c) => {
      c.archive.report.positions[0].close_price -= 1;
    },
    /journal timestamps or prices/,
  ],
  [
    "opposite signed native quantity",
    (c) => {
      c.archive.report.execution_export.rows[1].signed_native_quantity *= -1;
    },
    /dated order/,
  ],
  [
    "opposite signed share quantity",
    (c) => {
      c.archive.report.execution_export.rows[0].signed_shares_quantity *= -1;
    },
    /dated order/,
  ],
  [
    "nonzero native fractional second",
    (c) => {
      c.archive.report.execution_export.rows[0].time_native = "2030-06-03T10:01:00.0000001";
    },
    /Whole-second/,
  ],
  [
    "foreign native scope",
    (c) => {
      c.archive.report.execution_export.cutoff_native = "2030-05-01T23:59:59";
    },
    /Native engine/,
  ],
  ["absent dated lot", (c) => c.receipt.body.portfolio_execution.dated_lots.pop(), /Incomplete dated/],
  [
    "native dated order disagrees",
    (c) => {
      c.archive.report.execution_export.orders[1].security_lot_size = 1;
    },
    /dated order/,
  ],
  [
    "partial or duplicate execution",
    (c) => c.archive.report.execution_export.rows.push(c.archive.report.execution_export.rows[0]),
    /Duplicate/,
  ],
  [
    "unmatched exit quantity",
    (c) => {
      c.receipt.body.events[0].new_shares = 3;
    },
    /Rebased exit/,
  ],
  [
    "replayed dividend already in native flows",
    (c) => c.archive.report.cash_flows.push({ amount: 80 }),
    /too_big|Too big/,
  ],
  [
    "wrong execution fee",
    (c) => {
      c.archive.report.positions[0].commission++;
    },
    /fee or native/,
  ],
  [
    "double corporate event",
    (c) => c.receipt.body.events.push(c.receipt.body.events[0]),
    /Rebased exit|Duplicate/,
  ],
  [
    "future liquidity",
    (c) => {
      c.receipt.body.portfolio_execution.liquidity[0].available_at = stamp("2030-06-03", "10:01:00");
    },
    /Pre-fill/,
  ],
  [
    "wrong receipt scope",
    (c) => {
      c.receipt.body.evaluation_run = "ta_" + "9".repeat(32);
    },
    /evaluation run/,
  ],
  [
    "adjusted data",
    (c) => {
      c.archive.dataset.corporate_adjustments = "applied";
    },
    /not_applied/,
  ],
  [
    "missing independent registration",
    (c) => {
      delete c.receipt.body.portfolio_execution;
    },
    /unverified/,
  ],
  [
    "unsupported same-time cross-account event",
    (c) => {
      c.receipt.body.events[1].entitlement_at = stamp("2030-06-03", "10:02:00");
    },
    /simultaneity/,
  ],
];
for (const [label, change, expected] of negatives)
  test("signed corporate portfolio rejects " + label, () => {
    const f = fixture(),
      c = f.candidates[0].evaluation;
    change(c);
    if (c.receipt.body.portfolio_execution) resign(c);
    else c.receipt = signed(c.receipt.body);
    assert.throws(() => previewTestOnlySignedCorporateAllocation(f), expected);
  });
test("signed corporate portfolio rejects untrusted signatures, altered archives and production classification", () => {
  const f = fixture(),
    c = f.candidates[0].evaluation;
  c.archive.report.positions[0].commission++;
  assert.throws(() => previewTestOnlySignedCorporateAllocation(f), /unverified/);
  c.archive.report.positions[0].commission--;
  c.receipt.body.sources[0].issuer = "altered";
  assert.throws(() => previewTestOnlySignedCorporateAllocation(f), /unverified/);
  f.classification = "RESEARCH";
  assert.throws(() => previewTestOnlySignedCorporateAllocation(f), /TEST_ONLY/);
});
test("funded fractional reverse split and unfundable exit volume fail closed", () => {
  const f = fixture(),
    b = f.candidates[1].evaluation;
  b.receipt.body.portfolio_execution.liquidity[0].cumulative_session_shares = 90;
  resign(b);
  assert.throws(() => previewTestOnlySignedCorporateAllocation(f), /fractional shares/);
  b.receipt.body.portfolio_execution.liquidity[0].cumulative_session_shares = 500;
  b.receipt.body.portfolio_execution.liquidity[1].cumulative_session_shares = 1;
  resign(b);
  assert.throws(() => previewTestOnlySignedCorporateAllocation(f), /incomplete/);
});
