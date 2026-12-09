import assert from "node:assert/strict";
import { test } from "node:test";
import { dailySignalClock } from "../../dist/integrations/osengine/exchange-clock.js";
import { replaySberDailyEntry } from "../../dist/integrations/osengine/exchange-clock-audit.js";
import { replayOcoMarketExit } from "../../dist/integrations/osengine/exchange-replay.js";

// TEST_ONLY. Synthetic timestamps, durable liquidity identifiers and level quantities.
const date = "2023-02-16",
  close = Date.parse(date + "T20:50:00Z"),
  ack = close + 86400000;
const phase = (start, end) => ({ start, end, kind: "CONTINUOUS" });
const clock = {
  tradingDate: date,
  fullDayPhasesVerified: true,
  phases: [phase(close - 3600000, close)],
  finalizedAt: close,
  availableAt: close + 1,
  signalAt: close + 2,
  submittedAt: ack - 1,
  acceptedAt: ack,
};
const book = (at, seq) => ({
  kind: "BOOK",
  at,
  seq,
  asks: [{ id: "a", priceTicks: 10002, lots: 1 }],
  bids: [{ id: "b", priceTicks: 10000, lots: 1 }],
});
const feed = {
  kind: "L2",
  from: ack,
  to: ack + 60000,
  complete: true,
  phases: [phase(ack, ack + 90000)],
  events: [book(ack, 1)],
};
const candles = Array.from({ length: 16 }, (_, i) => ({
  date: date.slice(0, 8) + String(i + 1).padStart(2, "0"),
  prices: [100 + i, 100 + i, 100 + i, 100 + i, 100],
}));
test("daily signal stays on completed daily bars while the execution stream controls the fill", () => {
  const input = {
    candles,
    clock,
    flat: true,
    tradePeriodAllowed: true,
    feed,
    through: ack + 5,
    steps: 3,
    acceptedSeq: 2,
  };
  const r = replaySberDailyEntry(input);
  assert.equal(r.status, "FILLED");
  assert.equal(r.fills[0].fillTicks, 10005);
  assert.equal(r.fills[0].shares, 10);
  const later = { date: "2023-02-17", prices: [1, 1, 1, 1, 1] };
  assert.deepEqual(replaySberDailyEntry({ ...input, candles: [...candles, later] }), r);
  assert.equal(replaySberDailyEntry({ ...input, flat: false }).status, "NO_ENTRY");
  assert.equal(replaySberDailyEntry({ ...input, tradePeriodAllowed: null }).status, "UNDETERMINED");
  assert.equal(
    replaySberDailyEntry({ ...input, clock: { ...clock, availableAt: null } }).status,
    "UNDETERMINED",
  );
  assert.equal(
    replaySberDailyEntry({ ...input, feed: { ...feed, kind: "TRADES", events: [] } }).status,
    "UNDETERMINED",
  );
});
test("trigger print precedes separate child ACK and executable book; siblings never both execute", () => {
  const print = { kind: "TRADE", seq: 1, at: ack, priceTicks: 9900, lots: 12 };
  const bracket = {
    side: "LONG",
    stopTicks: 9950,
    profitTicks: 10500,
    armedAt: ack - 1,
    through: ack + 5,
    feed: { ...feed, kind: "TRADES", from: ack - 1, phases: [phase(ack - 1, ack + 90000)], events: [print] },
  };
  const child = {
    clock: dailySignalClock({ ...clock, signalAt: ack, submittedAt: ack, acceptedAt: ack + 1 }),
    feed: { ...feed, events: [book(ack + 1, 3)] },
    order: {
      side: "SELL",
      type: "MARKET",
      lots: 1,
      tickSize: 0.01,
      lotSize: 10,
      commissionFraction: 0.0005,
      slippageSteps: 3,
      acceptedSeq: 4,
    },
    through: ack + 5,
  };
  const r = replayOcoMarketExit({ bracket, child });
  assert.equal(r.trigger.trigger.kind, "STOP");
  assert.equal(r.child.fills[0].fillTicks, 9997);
  assert.equal(r.child.fills[0].at, ack + 1);
  assert.equal(
    replayOcoMarketExit({ bracket, child: { ...child, clock: dailySignalClock(clock) } }).child.status,
    "UNDETERMINED",
  );
});
