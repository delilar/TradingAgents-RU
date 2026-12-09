import assert from "node:assert/strict";
import { test } from "node:test";
import { dailySignalClock } from "../../dist/integrations/osengine/exchange-clock.js";
import { replaySberDailyEntry } from "../../dist/integrations/osengine/exchange-clock-audit.js";
import { firstOcoTrigger, replayExchangeOrder } from "../../dist/integrations/osengine/exchange-replay.js";

// Construct epoch instants explicitly in the exchange's Moscow timezone, never host timezone.
const ms = (s) => Date.parse(s + "+03:00");
const close = ms("2023-08-14T18:50:00");
const accept = ms("2023-08-15T10:00:00");
const phase = (start, end, kind = "CONTINUOUS") => ({ start, end, kind });
const signalPhases = [
  phase(ms("2023-08-14T10:00:00"), ms("2023-08-14T18:40:00")),
  phase(ms("2023-08-14T18:40:00"), close, "AUCTION"),
];
function timeline(p = {}) {
  return {
    tradingDate: "2023-08-14",
    phases: signalPhases,
    fullDayPhasesVerified: true,
    finalizedAt: close,
    availableAt: close + 1,
    signalAt: close + 2,
    submittedAt: accept - 1,
    acceptedAt: accept,
    ...p,
  };
}
function clock(p = {}) {
  return dailySignalClock(timeline(p));
}
const order = (p = {}) => ({
  side: "BUY",
  type: "LIMIT",
  lots: 3,
  limitTicks: 1000,
  tickSize: 0.1,
  lotSize: 10,
  slippageSteps: 0,
  commissionFraction: 0.0005,
  acceptedSeq: 2,
  ...p,
});
const level = (id, priceTicks, lots) => ({ id, priceTicks, lots });
function book(at, seq, bids = [], asks = []) {
  return { at, seq, kind: "BOOK", bids, asks };
}
function trade(at, seq, priceTicks, lots = 1) {
  return { at, seq, kind: "TRADE", priceTicks, lots };
}
function feed(events, p = {}) {
  return {
    from: accept,
    to: accept + 60_000,
    complete: true,
    kind: "L2",
    tradesComplete: true,
    phases: [phase(accept, accept + 60_000)],
    events,
    ...p,
  };
}
function replay(events, p = {}) {
  const { feedPatch = {}, orderPatch = {}, clockPatch = {}, ...rest } = p;
  return replayExchangeOrder({
    clock: clock(clockPatch),
    feed: feed(events, feedPatch),
    order: order(orderPatch),
    through: accept + 50_001,
    ...rest,
  });
}

test("independent exchange clock: daily bar finalization/arrival/decision/submit/accept causal and exact", () => {
  const valid = clock();
  assert.equal(valid.status, "READY");
  assert.equal(valid.expiresAt, accept + 50_000);
  assert.equal(valid.barEnd, close);
  for (const field of ["finalizedAt", "availableAt", "signalAt", "submittedAt", "acceptedAt"]) {
    const v = clock({ [field]: null });
    assert.equal(v.status, "UNDETERMINED", field);
    assert.equal(v.expiresAt, null);
  }
  for (const bad of [
    { finalizedAt: close - 1 },
    { availableAt: close - 1 },
    { signalAt: close },
    { submittedAt: close },
    { acceptedAt: accept - 2 },
    { tradingDate: "2023-08-15" },
    { phases: [phase(close - 1000, close, "HALT")] },
    { phases: [] },
    { fullDayPhasesVerified: undefined },
    { fullDayPhasesVerified: false },
    { phases: [phase(close - 10000, close - 5000), phase(close - 4999, close, "AUCTION")] },
  ]) {
    const v = clock(bad);
    assert.equal(v.status, "UNDETERMINED", JSON.stringify(bad));
    assert.equal(v.expiresAt, null);
  }
  assert.throws(() => clock({ phases: [phase(close - 100, close), phase(close - 101, close - 2)] }));
  for (const bad of [
    { fullDayPhasesVerified: undefined },
    { fullDayPhasesVerified: false },
    { phases: [phase(close - 10000, close - 5000), phase(close - 4999, close, "AUCTION")] },
  ]) {
    const m = clock(bad);
    assert.equal(m.barStart, null);
    assert.equal(m.barEnd, null);
    assert.equal(m.reason, "FULL_SESSION_HISTORY_UNVERIFIED");
  }
  const exact = clock({ availableAt: close, signalAt: close, submittedAt: close, acceptedAt: close });
  assert.equal(exact.status, "READY");
  assert.equal(exact.expiresAt, close + 50_000);
});

test("independent expiry: [accepted, accepted+50000) has exactly 50000 ms; deadline and later cannot fill", () => {
  for (const delta of [1, 49998, 49999, 50000, 50001, 52000]) {
    const r = replay([book(accept, 1, [], []), book(accept + delta, 3, [], [level("ask1", 999, 3)])]);
    assert.equal(r.status, delta < 50_000 ? "FILLED" : "EXPIRED", `delta=${delta}`);
    assert.equal(r.remainingLots, delta < 50_000 ? 0 : 3, `delta=${delta}`);
    assert.equal(r.fills.length, delta < 50_000 ? 1 : 0, `delta=${delta}`);
  }
});

test("independent fill feasibility: no quote liquidity can be inferred from trade prints or bars", () => {
  for (const kind of ["TRADES", "SECONDS", "MINUTES"]) {
    const r = replay([trade(accept + 1, 1, 999, 50)], { feedPatch: { kind } });
    assert.equal(r.status, "UNDETERMINED", kind);
    assert.equal(r.fills.length, 0);
  }
  for (const bad of [
    { complete: false },
    { from: accept + 1 },
    { to: accept + 49999 },
    { phases: [phase(accept + 1, accept + 60000)] },
  ]) {
    const r = replay([book(accept + 2, 1, [], [level("ask1", 999, 3)])], { feedPatch: bad });
    assert.equal(r.status, "UNDETERMINED", JSON.stringify(bad));
    assert.equal(r.fills.length, 0);
  }
});

test("independent limited liquidity: repeat quote ID cannot refill previously consumed displayed size", () => {
  const a1 = level("ask1", 999, 2),
    a2 = level("ask2", 1000, 1);
  const r = replay([
    book(accept, 1, [], [a1]),
    book(accept + 1000, 3, [], [a1]),
    book(accept + 2000, 4, [], [a1, a2]),
  ]);
  assert.equal(r.status, "FILLED");
  assert.equal(r.remainingLots, 0);
  assert.equal(r.fills.length, 2);
  assert.deepEqual(
    r.fills.map((f) => f.lots),
    [2, 1],
  );
  assert.equal(r.permits_admission, false);
  const q = replay([book(accept, 1, [], [a1]), book(accept + 1000, 3, [], [a1])]);
  assert.equal(q.remainingLots, 1);
  assert.equal(q.fills.length, 1);
});

test("independent price limits: adverse slippage does not violate order cap; non-marketable book cannot fill", () => {
  const cases = [
    {
      side: "BUY",
      book: book(accept, 1, [], [level("a", 1000, 3)]),
      miss: book(accept, 1, [], [level("x", 1001, 3)]),
    },
    {
      side: "SELL",
      book: book(accept, 1, [level("b", 1000, 3)], []),
      miss: book(accept, 1, [level("x", 999, 3)], []),
    },
  ];
  for (const { side, book: b, miss } of cases) {
    const r = replay([b], { orderPatch: { side, slippageSteps: 3 } });
    assert.equal(r.status, "FILLED", side);
    assert.equal(r.remainingLots, 0);
    assert.equal(r.fills[0].fillTicks, 1000);
    assert.equal(r.fills[0].shares, 30);
    assert.ok(Math.abs(r.fills[0].commission - 1.5) < 1e-9);
    const bad = replay([miss], { orderPatch: { side, slippageSteps: 3 } });
    assert.equal(bad.fills.length, 0, side);
  }
});

test("independent cancellation boundary: same timestamp cancel dominates match", () => {
  const t = accept + 10_000;
  const r = replay([book(accept, 1, [], []), book(t, 3, [], [level("a", 999, 3)])], { cancelAt: t });
  assert.equal(r.status, "CANCELLED");
  assert.equal(r.remainingLots, 3);
  assert.equal(r.fills.length, 0);
});

test("independent exchange-clock closed/halt phases consume elapsed lifetime and never supply fills", () => {
  const phases = [
    phase(accept, accept + 20000, "CLOSED"),
    phase(accept + 20000, accept + 30000, "HALT"),
    phase(accept + 30000, accept + 60000),
  ];
  const r = replay([book(accept + 30000, 1, [], []), book(accept + 50000, 2, [], [level("a", 999, 3)])], {
    feedPatch: { phases },
  });
  assert.equal(r.status, "EXPIRED");
  assert.equal(r.fills.length, 0);
});

test("independent order acceptance is not backdated and same-ms ties need ordering evidence", () => {
  const original = [book(accept, 1, [], [level("a", 999, 3)])];
  for (const acceptedSeq of [undefined, 1]) {
    const r = replay(original, { orderPatch: { acceptedSeq } });
    assert.equal(r.status, "UNDETERMINED");
    assert.equal(r.fills.length, 0);
  }
  const future = replay([book(accept + 1, 3, [], [level("a", 999, 3)])]);
  assert.equal(future.status, "UNDETERMINED");
  assert.equal(future.fills.length, 0);
  const r = replay([book(accept, 1, [], []), book(accept + 10, 3, [], [level("a", 999, 3)])], {
    through: accept + 5,
  });
  assert.equal(r.status, "ACTIVE");
  assert.equal(r.fills.length, 0);
  const exact = replay([book(accept, 1, [], []), book(accept + 10, 3, [], [level("a", 999, 3)])], {
    through: accept + 10,
  });
  assert.equal(exact.status, "FILLED");
  assert.equal(exact.fills[0].at, accept + 10);
});

test("independent partially filled order cannot consume the same quote twice, even across gap", () => {
  const original = level("x", 999, 1);
  const r = replay(
    [
      book(accept, 1, [], [original]),
      book(accept + 10000, 3, [], []),
      book(accept + 15000, 4, [], [original]),
    ],
    { through: accept + 20000 },
  );
  assert.equal(r.status, "PARTIAL");
  assert.equal(r.remainingLots, 2);
  assert.equal(r.fills.length, 1);
});

test("independent OCO trigger uses ordered prints and cancels sibling without synthesizing child fill", () => {
  const samples = [
    { side: "LONG", stopTicks: 900, profitTicks: 1100, first: 1100, second: 900, kind: "PROFIT" },
    { side: "LONG", stopTicks: 900, profitTicks: 1100, first: 900, second: 1100, kind: "STOP" },
    { side: "SHORT", stopTicks: 1100, profitTicks: 900, first: 900, second: 1100, kind: "PROFIT" },
    { side: "SHORT", stopTicks: 1100, profitTicks: 900, first: 1100, second: 900, kind: "STOP" },
  ];
  for (const { side, stopTicks, profitTicks, first, second, kind } of samples) {
    const r = firstOcoTrigger({
      side,
      stopTicks,
      profitTicks,
      armedAt: accept,
      armedSeq: 2,
      through: accept + 10000,
      feed: feed([trade(accept, 1, second), trade(accept + 10, 3, first), trade(accept + 10, 4, second)], {
        kind: "TRADES",
      }),
    });
    assert.equal(r.status, "TRIGGERED");
    assert.equal(r.trigger.kind, kind);
    assert.equal(r.trigger.at, accept + 10);
    assert.equal(r.sibling, "CANCELLED_BY_OCO");
    assert.equal(r.fills, undefined);
  }
  const ambiguous = firstOcoTrigger({
    side: "LONG",
    stopTicks: 900,
    profitTicks: 1100,
    armedAt: accept,
    through: accept + 10000,
    feed: feed([trade(accept, 1, 900)], { kind: "TRADES" }),
  });
  assert.equal(ambiguous.status, "UNDETERMINED");
  const missing = firstOcoTrigger({
    side: "LONG",
    stopTicks: 900,
    profitTicks: 1100,
    armedAt: accept,
    through: accept + 10000,
    feed: feed([trade(accept + 1, 1, 900)], { kind: "MINUTES" }),
  });
  assert.equal(missing.status, "UNDETERMINED");
});

test("independent continuous restart: unobserved initial book after halt keeps expiry uncertain", () => {
  const phases = [
    phase(accept, accept + 10000),
    phase(accept + 10000, accept + 20000, "HALT"),
    phase(accept + 20000, accept + 60000),
  ];
  const start = book(accept, 1, [], []);
  const r = replay([start], { feedPatch: { phases } });
  assert.equal(r.status, "UNDETERMINED");
  assert.equal(r.fills.length, 0);
  const reopened = replay([start, book(accept + 20000, 3, [], [level("new", 999, 3)])], {
    feedPatch: { phases },
  });
  assert.equal(reopened.status, "FILLED");
  assert.equal(reopened.fills[0].at, accept + 20000);
});

test("independent synthetic oracle: 256 order/price/size/expiry/cancel/commission sequences", () => {
  let seed = 16387;
  const draw = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  for (let i = 0; i < 256; i++) {
    const side = i % 2 ? "BUY" : "SELL",
      type = i % 4 < 2 ? "MARKET" : "LIMIT",
      size = 1 + draw(12),
      steps = draw(5),
      through = accept + draw(62000),
      cancelAt = draw(4) === 0 ? accept + draw(62000) : undefined;
    const spec = order({
      side,
      type,
      lots: size,
      slippageSteps: steps,
      limitTicks: type === "LIMIT" ? 1000 : undefined,
    });
    const rows = [];
    let eventTime = accept;
    for (let j = 0; j < 8; j++) {
      const ids = rows.length > 0 && draw(2) ? rows.at(-1).levels.map((l) => ({ ...l })) : [];
      const px = 990 + draw(21);
      ids.push(level(`${i}-${j}`, px, 1 + draw(5)));
      ids.sort((a, b) => (side === "BUY" ? a.priceTicks - b.priceTicks : b.priceTicks - a.priceTicks));
      rows.push({ at: eventTime, seq: j === 0 ? 1 : j + 2, levels: ids });
      eventTime += 1 + draw(15000);
    }
    const events = rows.map((e) =>
      side === "BUY" ? book(e.at, e.seq, [], e.levels) : book(e.at, e.seq, e.levels, []),
    );
    // Oracle does not call system price/commission/lifecycle code, nor use source results.
    const end = Math.min(through, cancelAt ?? Infinity, accept + 50000),
      eligible = end !== cancelAt && end !== accept + 50000;
    let left = size;
    const consumed = new Map(),
      expected = [];
    for (const { at, levels } of rows) {
      if (!left || at > end || (!eligible && at === end)) break;
      for (const l of levels) {
        if (!left) break;
        if (
          type === "LIMIT" &&
          ((side === "BUY" && l.priceTicks > 1000) || (side === "SELL" && l.priceTicks < 1000))
        )
          continue;
        const n = Math.min(left, l.lots - (consumed.get(l.id) ?? 0));
        if (n <= 0) continue;
        const stressed = l.priceTicks + (side === "BUY" ? steps : -steps);
        const ticks =
          type === "MARKET" ? stressed : side === "BUY" ? Math.min(1000, stressed) : Math.max(1000, stressed);
        expected.push({ id: l.id, at, ticks, n, shares: n * 10, commission: ticks * 0.1 * n * 10 * 0.0005 });
        left -= n;
        consumed.set(l.id, (consumed.get(l.id) ?? 0) + n);
      }
    }
    const status =
      left === 0
        ? "FILLED"
        : end === accept + 50000
          ? "EXPIRED"
          : end === cancelAt
            ? "CANCELLED"
            : left === size
              ? "ACTIVE"
              : "PARTIAL";
    const actual = replayExchangeOrder({
      clock: clock(),
      feed: feed(events, { to: accept + 120000, phases: [phase(accept, accept + 120000)] }),
      order: spec,
      through,
      cancelAt,
    });
    assert.equal(actual.status, status, `case ${i}`);
    assert.equal(actual.remainingLots, left, `case ${i}`);
    assert.deepEqual(
      actual.fills.map((f) => ({ id: f.levelId, at: f.at, ticks: f.fillTicks, n: f.lots, shares: f.shares })),
      expected.map(({ commission, ...x }) => x),
      `case ${i}`,
    );
    actual.fills.forEach((f, j) => {
      assert.ok(Math.abs(f.commission - expected[j].commission) < 1e-8, `case ${i}, fill ${j}`);
    });
    assert.equal(actual.permits_admission, false);
  }
});

test("independent passive limit: print reaching a resting order does not establish queue priority or filled volume", () => {
  const init = book(accept, 1, [level("bid", 999, 10)], [level("ask", 1001, 10)]);
  const observed = replay([init, trade(accept + 100, 3, 1000, 1000)]);
  assert.equal(observed.status, "UNDETERMINED");
  assert.equal(observed.reason, "PASSIVE_QUEUE_POSITION_UNKNOWN");
  assert.equal(observed.fills.length, 0);
  const outside = replay([init, trade(accept + 100, 3, 1001, 1000)]);
  assert.equal(outside.status, "EXPIRED");
  assert.equal(outside.fills.length, 0);
  const part = replay([
    book(accept, 1, [], [level("reachable", 999, 2)]),
    trade(accept + 100, 3, 1000, 1000),
  ]);
  assert.equal(part.status, "UNDETERMINED");
  assert.equal(part.remainingLots, 1);
  assert.equal(part.fills.length, 1);
  assert.equal(part.fills[0].lots, 2);
});

test("independent passive order: incomplete trade tape cannot certify remainder, marketable full fill stays modeled", () => {
  for (const tradesComplete of [undefined, false]) {
    const r = replay([book(accept, 1, [], [level("a", 999, 2)])], { feedPatch: { tradesComplete } });
    assert.equal(r.status, "UNDETERMINED");
    assert.equal(r.reason, "PASSIVE_TRADE_COVERAGE_UNKNOWN");
    assert.equal(r.remainingLots, 1);
    assert.equal(r.fills.length, 1);
    const full = replay([book(accept, 1, [], [level("a", 999, 3)])], { feedPatch: { tradesComplete } });
    assert.equal(full.status, "FILLED");
    assert.equal(full.permits_admission, false);
    const phases = [phase(accept, accept + 10000, "HALT"), phase(accept + 10000, accept + 60000)];
    const restarted = replay([book(accept + 10000, 3, [], [])], { feedPatch: { tradesComplete, phases } });
    assert.equal(restarted.status, "UNDETERMINED");
    assert.equal(restarted.reason, "PASSIVE_TRADE_COVERAGE_UNKNOWN");
  }
});

test("independent composition: pinned daily signal is not a lookahead fill or authorization", () => {
  const candles = Array.from({ length: 20 }, (_, i) => {
    const px = 100 + i;
    const date = new Date(Date.UTC(2023, 6, 26 + i)).toISOString().slice(0, 10);
    return { date, prices: [px, px, px, px, 1] };
  });
  assert.equal(candles.at(-1).date, "2023-08-14");
  const input = {
    candles,
    clock: timeline(),
    flat: true,
    tradePeriodAllowed: true,
    feed: feed([book(accept, 1, [], [level("a", 11100, 1)])]),
    through: accept + 1000,
    steps: 0,
    acceptedSeq: 2,
  };
  const r = replaySberDailyEntry(input);
  assert.equal(r.status, "FILLED");
  assert.equal(r.fills.length, 1);
  assert.equal(r.fills[0].shares, 10);
  assert.equal(r.permits_admission, false);
  const future = { date: "2023-08-15", prices: [1, 1, 1, 1, 1] };
  assert.deepEqual(replaySberDailyEntry({ ...input, candles: [...candles, future] }), r);
  for (const flat of [false, null])
    assert.equal(
      replaySberDailyEntry({ ...input, flat }).status,
      flat === null ? "UNDETERMINED" : "NO_ENTRY",
    );
  for (const tradePeriodAllowed of [false, null])
    assert.equal(
      replaySberDailyEntry({ ...input, tradePeriodAllowed }).status,
      tradePeriodAllowed === null ? "UNDETERMINED" : "NO_ENTRY",
    );
  assert.equal(
    replaySberDailyEntry({ ...input, clock: timeline({ acceptedAt: null }) }).status,
    "UNDETERMINED",
  );
  assert.equal(
    replaySberDailyEntry({ ...input, feed: feed([trade(accept + 1, 1, 11100)], { kind: "TRADES" }) }).status,
    "UNDETERMINED",
  );
});
