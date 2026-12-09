import assert from "node:assert/strict";
import { test } from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import { dailySignalClock } from "../../dist/integrations/osengine/exchange-clock.js";
import { runExchangeLedgerFixture } from "../../dist/integrations/osengine/exchange-ledger.js";

const start = Date.parse("2023-07-03T07:00:00Z");
const end = start + 10 * 3600000;
const phase = { start, end, kind: "CONTINUOUS" };
const iso = (t) => new Date(t).toISOString();
function decision(symbol, side, signal, lots, priceTicks, bookLots, id) {
  const ack = signal + 10;
  return {
    symbol,
    clock: {
      tradingDate: "2023-07-03",
      phases: [phase],
      fullDayPhasesVerified: true,
      signalBar: { start: signal - 1800001, end: signal - 1 },
      finalizedAt: signal - 1,
      availableAt: signal,
      signalAt: signal,
      submittedAt: signal + 1,
      acceptedAt: ack,
    },
    feed: {
      from: ack,
      to: ack + 50000,
      kind: "L2",
      complete: true,
      phases: [phase],
      tradesComplete: true,
      events: [
        {
          at: ack,
          seq: 1,
          kind: "BOOK",
          bids: side === "SELL" ? [{ id, priceTicks, lots: bookLots }] : [],
          asks: side === "BUY" ? [{ id, priceTicks, lots: bookLots }] : [],
        },
      ],
    },
    order: {
      side,
      type: "MARKET",
      lots,
      tickSize: 0.01,
      lotSize: 10,
      slippageSteps: 0,
      commissionFraction: 0.001,
      acceptedSeq: 2,
    },
    through: ack + 50000,
  };
}
function scenario(symbol = "TEST_SBER", price = 100) {
  const first = start + 3600000,
    second = start + 7200000;
  const buy = decision(symbol, "BUY", first, 2, price * 100, 1, "buy");
  buy.sizing = {
    schema_version: 1,
    model: { mode: "fixed_volume", target_shares: 20 },
    context: {
      decision_at: iso(first),
      cash: 10000,
      equity: 10000,
      reference_price: price,
      native_shares_per_contract: 10,
      exchange_lot_shares: 10,
      max_position_value: 10000,
      max_aggregate_exposure: 10000,
      current_aggregate_exposure: 0,
      existing_shares: 0,
      available_volume_shares: 100,
      max_volume_fraction: 1,
      commission_fraction: 0.001,
      slippage_steps: 0,
      tick_size: 0.01,
      fixed_order_fee: 0,
    },
    closed_bars: [],
  };
  const sell = decision(symbol, "SELL", second, 1, (price + 2) * 100, 1, "sell");
  return {
    scope: "TEST_ONLY",
    initialCapital: 10000,
    periodsPerYear: 252,
    corporateEvents: "VERIFIED_NONE",
    decisions: [buy, sell],
    marks: [
      { time: iso(start), prices: { [symbol]: price } },
      { time: iso(first), prices: { [symbol]: price } },
      { time: iso(second), prices: { [symbol]: price + 2 } },
      { time: iso(second + 60000), prices: { [symbol]: price + 3 } },
    ],
  };
}
test("verified intraday bar clock is distinct from whole daily session close", () => {
  const d = scenario().decisions[0];
  const r = dailySignalClock(d.clock);
  assert.equal(r.status, "READY");
  assert.equal(r.barEnd, d.clock.signalAt - 1);
  assert.equal(dailySignalClock({ ...d.clock, signalBar: undefined }).status, "UNDETERMINED");
  assert.equal(
    dailySignalClock({ ...d.clock, signalBar: { start: start - 1, end: start + 2 } }).status,
    "UNDETERMINED",
  );
  assert.equal(dailySignalClock({ ...d.clock, availableAt: d.clock.signalAt + 1 }).status, "UNDETERMINED");
});
test("sequential recorded-signal fixture carries partial expiry into exit sizing and equity", async () => {
  for (const [symbol, price] of [
    ["TEST_SBER", 100],
    ["TEST_GAZP", 200],
  ]) {
    const input = scenario(symbol, price);
    const r = await runArcCommand({}, "unused", { operation: "test-exchange-ledger", input });
    assert.equal(r.status, "MODELED");
    assert.equal(r.orders[0].result.status, "EXPIRED");
    assert.equal(r.orders[0].result.remainingLots, 1);
    assert.equal(r.orders[1].result.status, "FILLED");
    assert.equal(r.ledger.points.at(-1).holdings.length, 0);
    const expected = 20 - (price * 10 + (price + 2) * 10) * 0.001;
    assert.ok(Math.abs(r.ledger.net_pnl - expected) < 1e-8);
    assert.equal(r.metrics.sharpe, null);
    assert.equal(r.metrics.frequency_status, "IRREGULAR_MARKS");
    assert.equal(r.permits_admission, false);
    assert.equal(r.native_reconciled, false);
    assert.deepEqual(runExchangeLedgerFixture(input), r);
  }
});
test("missing corporate evidence, size, marks, overlap or order coverage keeps final ledger unavailable", () => {
  for (const change of [
    (x) => (x.corporateEvents = "INCOMPLETE"),
    (x) => (x.decisions[0].sizing.context.cash = 1),
    (x) => (x.decisions[0].order.lots = 3),
    (x) => (x.decisions[0].feed.complete = false),
    (x) => (x.decisions[1].clock = x.decisions[0].clock),
    (x) => x.marks.pop(),
  ]) {
    const s = scenario();
    change(s);
    const r = runExchangeLedgerFixture(s);
    assert.equal(r.status, "UNDETERMINED");
    assert.equal(r.ledger, null);
    assert.equal(r.metrics, null);
  }
});
test("synthetic ledger CLI refuses market scope and market symbols", () => {
  assert.throws(() => runExchangeLedgerFixture({ ...scenario(), scope: "DEVELOPMENT_ONLY" }));
  assert.throws(() => runExchangeLedgerFixture(scenario("SBER")));
});

test("same-day contradictory phase evidence prevents fill during verified halt", () => {
  const s = scenario(),
    first = s.decisions[0],
    t = first.clock.signalAt - 1;
  first.clock.phases = [
    { start, end: t, kind: "CONTINUOUS" },
    { start: t, end: t + 60000, kind: "HALT" },
    { start: t + 60000, end, kind: "CONTINUOUS" },
  ];
  assert.equal(runExchangeLedgerFixture(s).reason, "PHASE_EVIDENCE_CONFLICT");
});
test("adverse gap cannot silently exceed stop risk budget", () => {
  const s = scenario(),
    first = s.decisions[0];
  first.sizing.model = { mode: "risk_stop", risk_fraction: 0.02, stop_distance: 10 };
  first.order.lots = 1;
  first.feed.events[0].asks[0].priceTicks = 12000;
  assert.equal(runExchangeLedgerFixture(s).reason, "RISK_BUDGET_EXCEEDED_AT_EXECUTION");
});

test("six sizing policies preserve actual lots and the same partial-fill ledger", () => {
  const models = [
    { mode: "fixed_volume", target_shares: 20 },
    { mode: "fixed_notional", target_notional: 2000 },
    { mode: "capital_percent", capital_fraction: 0.2 },
    { mode: "risk_stop", risk_fraction: 0.03, stop_distance: 10 },
    { mode: "atr_risk", risk_fraction: 0.005, atr_period: 2, atr_multiple: 1 },
    {
      mode: "volatility_normalized",
      target_annual_volatility: 2,
      vol_period: 2,
      periods_per_year: 252,
      capital_fraction: 0.2,
    },
  ];
  for (const model of models) {
    const s = scenario(),
      d = s.decisions[0],
      t = d.clock.signalAt;
    d.sizing.model = model;
    d.sizing.closed_bars = [100, 99, 100].map((p, i) => ({
      start: iso(t - 120000 + i * 30000),
      closed_at: iso(t - 90000 + i * 30000),
      open: p,
      high: p + 1,
      low: p - 1,
      close: p,
      volume: 1000,
    }));
    const r = runExchangeLedgerFixture(s);
    assert.equal(r.status, "MODELED", model.mode);
    assert.equal(r.orders[0].sizing.exchange_lots, 2, model.mode);
    assert.equal(r.orders[0].result.fills[0].shares, 10, model.mode);
    assert.ok(Math.abs(r.ledger.net_pnl - 17.98) < 1e-8, model.mode);
  }
});
test("scoped corporate rebase changes inventory for next order and dividend is counted once", () => {
  const s = scenario();
  s.corporateEvents = "PRESENT";
  const from = s.marks[0].time,
    to = s.marks.at(-1).time;
  const identity = {
    exchange: "MOEX",
    engine: "stock",
    market: "shares",
    board: "TQBR",
    ticker: "SBER",
    isin: "RU0009029540",
  };
  const first = s.decisions[0].clock.signalAt,
    second = s.decisions[1].clock.signalAt;
  s.corporate = {
    symbol: "TEST_SBER",
    identity,
    from,
    to,
    price_basis: "RAW_UNADJUSTED",
    coverage: { identity, from, to, status: "COMPLETE", source_ref: "a".repeat(64) },
    events: [
      {
        id: "split",
        kind: "SPLIT",
        available_at: from,
        effective_at: iso(first + 120000),
        new_shares: 2,
        old_shares: 1,
      },
      {
        id: "div",
        kind: "DIVIDEND",
        available_at: from,
        entitlement_at: iso(first + 180000),
        net_per_share: 1,
        payment_at: iso(second + 30000),
      },
    ],
  };
  s.decisions[1].order.lots = 2;
  s.decisions[1].feed.events[0].bids[0].priceTicks = 5200;
  s.decisions[1].feed.events[0].bids[0].lots = 2;
  s.marks[2].prices.TEST_SBER = 52;
  s.marks[3].prices.TEST_SBER = 53;
  const r = runExchangeLedgerFixture(s);
  assert.equal(r.status, "MODELED");
  assert.equal(r.ledger, null);
  assert.equal(r.corporate_ledger.points[2].shares, 20);
  assert.equal(r.corporate_ledger.points[2].dividend_receivable, 20);
  const last = r.corporate_ledger.points.at(-1);
  assert.equal(last.shares, 0);
  assert.equal(last.dividend_receivable, 0);
  assert.ok(Math.abs(last.equity - 10057.96) < 1e-8);
  assert.ok(Math.abs(last.realized_pnl - 57.96) < 1e-8);
  const bad = structuredClone(s);
  bad.corporate.coverage.status = "PARTIAL";
  assert.equal(runExchangeLedgerFixture(bad).status, "UNDETERMINED");
});
