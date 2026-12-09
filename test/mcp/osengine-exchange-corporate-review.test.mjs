import assert from "node:assert/strict";
import test from "node:test";
import { runExchangeLedgerFixture } from "../../dist/integrations/osengine/exchange-ledger.js";

const tradingStart = Date.parse("2023-07-03T07:00:00Z"),
  signal = tradingStart + 3600000,
  ack = signal + 10,
  expiry = ack + 50000;
const iso = (t) => new Date(t).toISOString();
const identity = {
  exchange: "MOEX",
  engine: "stock",
  market: "shares",
  board: "TQBR",
  ticker: "SBER",
  isin: "RU0009029540",
};
function fixture(effective) {
  const phase = { kind: "CONTINUOUS", start: tradingStart, end: tradingStart + 10 * 3600000 };
  const end = expiry + 60000;
  return {
    scope: "TEST_ONLY",
    initialCapital: 10000,
    corporateEvents: "PRESENT",
    periodsPerYear: 252,
    marks: [
      { time: iso(tradingStart), prices: { TEST_SBER: 100 } },
      { time: iso(signal), prices: { TEST_SBER: 100 } },
      { time: iso(end), prices: { TEST_SBER: 50 } },
    ],
    corporate: {
      symbol: "TEST_SBER",
      identity,
      from: iso(tradingStart),
      to: iso(end),
      price_basis: "RAW_UNADJUSTED",
      coverage: {
        identity,
        from: iso(tradingStart),
        to: iso(end),
        status: "COMPLETE",
        source_ref: "a".repeat(64),
      },
      events: [
        {
          kind: "SPLIT",
          id: "split",
          available_at: iso(tradingStart),
          effective_at: iso(effective),
          new_shares: 2,
          old_shares: 1,
        },
      ],
    },
    decisions: [
      {
        symbol: "TEST_SBER",
        clock: {
          tradingDate: "2023-07-03",
          phases: [phase],
          fullDayPhasesVerified: true,
          signalBar: { start: tradingStart, end: signal - 1 },
          finalizedAt: signal - 1,
          availableAt: signal,
          signalAt: signal,
          submittedAt: signal + 1,
          acceptedAt: ack,
        },
        feed: {
          kind: "L2",
          from: ack,
          to: expiry,
          complete: true,
          tradesComplete: true,
          phases: [phase],
          events: [
            { kind: "BOOK", at: ack, seq: 1, bids: [], asks: [{ id: "a", priceTicks: 10000, lots: 1 }] },
          ],
        },
        order: {
          side: "BUY",
          type: "MARKET",
          lots: 2,
          lotSize: 10,
          tickSize: 0.01,
          slippageSteps: 0,
          commissionFraction: 0.001,
          acceptedSeq: 2,
        },
        through: expiry,
        sizing: {
          schema_version: 1,
          model: { mode: "fixed_volume", target_shares: 20 },
          context: {
            decision_at: iso(signal),
            cash: 10000,
            equity: 10000,
            reference_price: 100,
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
        },
      },
    ],
  };
}
test("corporate event crossing an active partially filled order is unresolved; later rebase cannot alter original fill", () => {
  const after = runExchangeLedgerFixture(fixture(expiry + 1000));
  assert.equal(after.status, "MODELED");
  assert.equal(after.orders[0].result.remainingLots, 1);
  assert.equal(after.corporate_ledger.points.at(-1).shares, 20);
  const later = runExchangeLedgerFixture(fixture(expiry + 2000));
  assert.deepEqual(after.orders, later.orders);
  const crossing = runExchangeLedgerFixture(fixture(ack + 1000));
  assert.equal(crossing.status, "UNDETERMINED");
  assert.equal(crossing.reason, "CORPORATE_EVENT_DURING_ORDER_LIFECYCLE");
  assert.equal(crossing.metrics, null);
});
test("future risk bars cannot alter pre-execution size", () => {
  const s = fixture(expiry + 1000);
  s.decisions[0].sizing.closed_bars = [
    {
      start: iso(signal - 1000),
      closed_at: iso(signal + 1000),
      open: 100,
      high: 101,
      low: 99,
      close: 100,
      volume: 100,
    },
  ];
  const r = runExchangeLedgerFixture(s);
  assert.equal(r.status, "UNDETERMINED");
  assert.equal(r.reason, "SUBMITTED_SIZE_MISMATCH");
  assert.equal(r.orders.length, 0);
});
