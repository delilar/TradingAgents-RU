// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { replayTestOnlyDividendPortfolio } from "../../dist/integrations/osengine/allocation-corporate-replay.js";

const dates = ["2030-01-01", "2030-01-02", "2030-01-03"];
const stamp = (date, time) => date + "T" + time + "+03:00";
const identity = (ticker, isin) => ({
  exchange: "MOEX",
  engine: "stock",
  market: "shares",
  board: "TQBR",
  ticker,
  isin,
});
const event = (id, net, payment) => ({
  kind: "DIVIDEND",
  id,
  available_at: stamp(dates[0], "00:00:00"),
  entitlement_at: stamp(dates[1], "12:00:00"),
  payment_at: payment,
  net_per_share: net,
});
function fixture() {
  const a = identity("SBER", "RU0009029540"),
    b = identity("GAZP", "RU0007661625"),
    from = stamp(dates[0], "00:00:00"),
    to = stamp(dates[2], "23:59:59");
  const c = (identity, events) => ({
    identity,
    from,
    to,
    price_basis: "RAW_UNADJUSTED",
    coverage: { identity, from, to, status: "COMPLETE", source_ref: "a".repeat(64) },
    events,
    marks: dates.map((d) => ({ time: stamp(d, "23:59:59"), available_at: stamp(d, "18:30:00"), price: 100 })),
  });
  return {
    classification: "TEST_ONLY",
    source: "SYNTHETIC_CORPORATE_REPLAY_FIXTURE",
    trades: [a, b].map((x) => ({
      id: x.ticker,
      instrument: x.ticker,
      open: dates[0] + "T10:00:00",
      close: dates[1] + "T16:00:00",
      entry_price: 100,
      exit_price: 100,
      cost_per_share: 1,
      lot_size: 1,
    })),
    quotes: [a, b].flatMap((x) =>
      dates.map((date) => ({ instrument: x.ticker, date, close: 100, volume_shares: 1000 })),
    ),
    weights: { SBER: 0.5, GAZP: 0.5 },
    limits: {
      capital: 1000,
      max_position_fraction: 0.5,
      max_symbol_fraction: 0.5,
      max_volume_fraction: 0.1,
      max_concurrent: 2,
    },
    corporate: [
      c(a, [event("A", 10, stamp(dates[2], "14:00:00"))]),
      c(b, [event("B", 5, stamp("2030-01-04", "14:00:00"))]),
    ],
  };
}
test("shared dividend replay respects funded holdings, paid cash, unpaid receivables and independent equity", () => {
  const f = fixture(),
    r = replayTestOnlyDividendPortfolio(f);
  assert.equal(r.classification, "TEST_ONLY");
  assert.equal(r.permits_admission, false);
  assert.equal(r.reconciled, true);
  assert.equal(r.shared.status, "COMPLETE");
  assert.deepEqual(
    r.shared.filled.map((x) => x.shares),
    [4, 4],
  );
  assert.equal(r.shared.cash, 1032);
  assert.equal(r.shared.corporate.receivable, 20);
  assert.equal(r.shared.corporate.cash_received, 40);
  assert.equal(r.shared.final_equity, 1052);
  assert.deepEqual(
    r.shared.equity_curve.map((x) => x.equity),
    [992, 1052, 1052],
  );
  assert.equal(r.reports[0].points.at(-1).dividend_cash_received, 40);
  assert.equal(r.reports[1].points.at(-1).dividend_receivable, 20);
  assert.deepEqual(replayTestOnlyDividendPortfolio(f), r);
});
test("no dividend entitlement after liquidation, unsupported splits and incomplete scope fail closed", () => {
  const f = fixture();
  f.trades[0].close = dates[1] + "T11:00:00";
  assert.equal(replayTestOnlyDividendPortfolio(f).shared.corporate.cash_received, 0);
  const split = fixture();
  split.corporate[0].events = [
    {
      kind: "SPLIT",
      id: "S",
      available_at: stamp(dates[0], "00:00:00"),
      effective_at: stamp(dates[1], "12:00:00"),
      new_shares: 2,
      old_shares: 1,
    },
  ];
  assert.throws(() => replayTestOnlyDividendPortfolio(split), /dividends only/);
  const collision = fixture();
  collision.corporate[0].events[0].entitlement_at = stamp(dates[1], "16:00:00");
  assert.throws(() => replayTestOnlyDividendPortfolio(collision), /simultaneity/);
  const incomplete = fixture();
  incomplete.corporate.pop();
  assert.throws(() => replayTestOnlyDividendPortfolio(incomplete), /Every traded instrument/);
  const adjusted = fixture();
  adjusted.corporate[0].price_basis = "ADJUSTED";
  assert.throws(() => replayTestOnlyDividendPortfolio(adjusted), /raw shared/);
  const wrongClass = fixture();
  wrongClass.classification = "RESEARCH";
  assert.throws(() => replayTestOnlyDividendPortfolio(wrongClass));
});

test("paid dividends fund later positions; unreceived receivables never become spendable cash", () => {
  const f = fixture();
  for (const t of f.trades) {
    t.entry_price = 10;
    t.exit_price = 10;
    t.cost_per_share = 0;
  }
  f.trades[0].exit_price = 2;
  f.trades[1].close = dates[2] + "T16:00:00";
  f.trades.push({
    ...f.trades[0],
    open: dates[2] + "T15:00:00",
    close: dates[2] + "T17:00:00",
    entry_price: 10,
    exit_price: 10,
  });
  for (const q of f.quotes) q.close = q.instrument === "SBER" && q.date === dates[1] ? 2 : 10;
  for (const c of f.corporate)
    for (let i = 0; i < dates.length; i++)
      c.marks[i].price = c.identity.ticker === "SBER" && i === 1 ? 2 : 10;
  f.corporate[0].events = [event("A", 5, stamp(dates[2], "14:00:00"))];
  f.corporate[1].events = [];
  const paid = replayTestOnlyDividendPortfolio(f);
  const unpaid = structuredClone(f);
  unpaid.corporate[0].events[0].payment_at = stamp("2030-01-04", "14:00:00");
  const awaiting = replayTestOnlyDividendPortfolio(unpaid);
  assert.equal(paid.shared.filled.find((x) => x.trade === 2).shares, 35);
  assert.equal(awaiting.shared.filled.find((x) => x.trade === 2).shares, 10);
  assert.equal(awaiting.shared.corporate.receivable, 250);
  assert.equal(paid.shared.corporate.receivable, 0);
});
