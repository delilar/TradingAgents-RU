// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { replayPortfolio } from "../../dist/integrations/osengine/allocation-replay.js";
import { evaluateCorporateTotalReturn } from "../../dist/integrations/osengine/osdata-corporate-ledger.js";

const dates = ["2030-01-01", "2030-01-02", "2030-01-03"];
const time = (day, hour) => dates[day] + "T" + hour + ":00:00";
const leg = (id, side, day, hour, shares, price, fee, lot) => ({
  id,
  side,
  time: time(day, hour),
  shares,
  price,
  fee,
  lot,
  before_volume: 1000,
});
const stamp = (t) => t + "+03:00";
function fixture() {
  const a = [
    leg("a1", "BUY", 0, "10", 10, 100, 2, 10),
    leg("a2", "BUY", 0, "11", 10, 102, 2, 10),
    leg("a3", "SELL", 1, "10", 10, 55, 1, 5),
    leg("a4", "BUY", 2, "11", 5, 110, 1, 5),
    leg("a5", "SELL", 2, "15", 20, 112, 2, 5),
  ];
  const b = [leg("b1", "BUY", 0, "12", 5, 200, 1, 5), leg("b2", "SELL", 2, "16", 5, 210, 1, 5)];
  const trades = [a, b].map((fills, i) => ({
    id: i ? "B" : "A",
    instrument: i ? "GAZP" : "SBER",
    open: fills[0].time,
    close: fills.at(-1).time,
    entry_price: fills[0].price,
    exit_price: fills.at(-1).price,
    cost_per_share: 0,
    lot_size: fills[0].lot,
  }));
  const quotes = trades.flatMap((t, i) =>
    [i ? 200 : 102, i ? 205 : 55, i ? 210 : 112].map((close, j) => ({
      instrument: t.instrument,
      date: dates[j],
      close,
      volume_shares: 1000,
    })),
  );
  const dividends = [
    { instrument: "SBER", id: "da", entitlement: time(1, "12"), payment: time(2, "12"), net_per_share: 2 },
    {
      instrument: "GAZP",
      id: "db",
      entitlement: time(1, "13"),
      payment: "2030-01-04T12:00:00",
      net_per_share: 3,
    },
  ];
  const rebases = [
    { instrument: "SBER", id: "split", effective: time(1, "09"), new_shares: 2, old_shares: 1 },
    { instrument: "SBER", id: "consolidation", effective: time(2, "09"), new_shares: 1, old_shares: 2 },
  ];
  return {
    trades,
    quotes,
    weights: { A: 0.6, B: 0.4 },
    limits: {
      capital: 5000,
      max_position_fraction: 0.6,
      max_symbol_fraction: 0.6,
      max_volume_fraction: 0.1,
      max_concurrent: 2,
    },
    dividends,
    exact: { positions: [{ fills: a }, { fills: b }], rebases },
  };
}
const replay = (f) => replayPortfolio(f.trades, f.quotes, f.weights, f.limits, f.dividends, f.exact);
test("multi-leg shared ledger split/consolidation, dated lots, partial exits and payments reconcile independently", () => {
  const f = fixture(),
    out = replay(f);
  assert.equal(out.status, "COMPLETE");
  assert.equal(out.classification, "TEST_ONLY");
  assert.equal(out.permits_admission, false);
  assert.equal(out.corporate.model, "DATED_MULTI_LEG_SHARED_CASH_V3_TEST_ONLY");
  assert.equal(out.max_concurrent, 2);
  assert.equal(out.cash, 5320);
  assert.equal(out.corporate.cash_received, 60);
  assert.equal(out.corporate.receivable, 15);
  assert.equal(out.final_equity, 5335);
  assert.deepEqual(
    out.equity_curve.map((x) => x.equity),
    [5015, 5274, 5335],
  );
  assert.equal(
    out.filled.reduce((sum, x) => sum + x.net_pnl, 0),
    260,
  );
  const from = stamp(time(0, "00")),
    to = stamp(dates[2] + "T23:59:59");
  const reports = f.trades.map((t, i) => {
    const identity = {
      exchange: "MOEX",
      engine: "stock",
      market: "shares",
      board: "TQBR",
      ticker: t.instrument,
      isin: i ? "RU0007661625" : "RU0009029540",
    };
    const events = f.dividends
      .filter((e) => e.instrument === t.instrument)
      .map((e) => ({
        kind: "DIVIDEND",
        id: e.id,
        available_at: from,
        entitlement_at: stamp(e.entitlement),
        payment_at: stamp(e.payment),
        net_per_share: e.net_per_share,
      }))
      .concat(
        f.exact.rebases
          .filter((e) => e.instrument === t.instrument)
          .map((e) => ({
            kind: e.new_shares > e.old_shares ? "SPLIT" : "CONSOLIDATION",
            id: e.id,
            available_at: from,
            effective_at: stamp(e.effective),
            new_shares: e.new_shares,
            old_shares: e.old_shares,
          })),
      );
    const res = evaluateCorporateTotalReturn({
      identity,
      from,
      to,
      capital: 5000 * f.weights[t.id],
      price_basis: "RAW_UNADJUSTED",
      coverage: { identity, from, to, status: "COMPLETE", source_ref: "a".repeat(64) },
      events,
      fills: out.corporate.funded_fills
        .filter((x) => x.instrument === t.instrument)
        .map(({ instrument, ...x }) => ({ ...x, time: stamp(x.time) })),
      marks: f.quotes
        .filter((x) => x.instrument === t.instrument)
        .map((x) => ({
          time: stamp(x.date + "T23:59:59"),
          available_at: stamp(x.date + "T18:30:00"),
          price: x.close,
        })),
    });
    assert.equal(res.status, "COMPUTED");
    return res;
  });
  for (const [i, balance] of out.corporate.balances.entries()) {
    for (const field of ["cash", "dividend_receivable", "dividend_cash_received", "market_value"])
      assert.equal(
        balance[field],
        reports.reduce((sum, r) => sum + r.points[i][field], 0),
      );
    assert.equal(
      out.equity_curve[i].equity,
      reports.reduce((sum, r) => sum + r.points[i].equity, 0),
    );
  }
  assert.deepEqual(replay(f), out);
});
test("multi-leg execution fails closed for capital, invalid lot, ambiguity, oversell or insufficient volume", () => {
  for (const [change, pattern] of [
    [(f) => (f.limits.capital = 2000), /capital/],
    [(f) => (f.exact.positions[0].fills[1].before_volume = 150), /liquidity/],
    [(f) => (f.quotes[0].volume_shares = 0), /liquidity/],
    [
      (f) => (f.quotes = f.quotes.filter((q) => !(q.instrument === "GAZP" && q.date === dates[1]))),
      /current mark/,
    ],
    [(f) => (f.exact.positions[0].fills[2].lot = 6), /malformed/i],
    [(f) => (f.exact.rebases[1].effective = f.dividends[1].entitlement), /sequence/],
    [(f) => (f.exact.positions[0].fills[4].shares = 25), /exceeds funded/],
    [(f) => (f.exact.positions[0].fills[4].before_volume = 10), /liquidity/],
    [(f) => (f.exact.positions[0].fills[4].shares = 15), /terminal inventory/],
  ]) {
    const f = fixture();
    change(f);
    assert.throws(() => replay(f), pattern);
  }
});
