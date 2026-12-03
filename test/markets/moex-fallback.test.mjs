// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { DataError } from "../../dist/data/errors.js";
import { routeMoex } from "../../dist/markets/moex/routing.js";

const window = { from: "2026-01-01", to: "2026-01-31" };
const bars = (label) => ({ instrument: { key: label }, bars: [], price_basis: "as_traded" });
const quote = (price) => ({ price });
function setup() {
  const calls = [];
  const groups = [
    "quotes",
    "priceHistory",
    "profiles",
    "statements",
    "filings",
    "ownership",
    "corporateActions",
    "technicals",
    "syntheses",
    "news",
  ];
  const original = Object.fromEntries(
    groups.map((name) => [
      name,
      new Proxy(
        {},
        {
          get:
            (_target, method) =>
            async (...args) => {
              calls.push(["foreign", name, method, ...args]);
              if (method === "many")
                return {
                  data: {
                    quotes: args[0].map((instrument) => ({ instrument, quote: quote(100) })),
                    errors: [],
                  },
                  source: "foreign",
                  notes: ["original"],
                  after: [],
                  syncs: true,
                };
              return { data: {}, source: "foreign", notes: [], after: [] };
            },
        },
      ),
    ]),
  );
  const provider = (name, behavior = {}) => ({
    name,
    capabilities: {
      quotes: {
        quote: async (key, call) => {
          calls.push([name, "quote", key, call]);
          return behavior.quote ? behavior.quote(key, call) : quote(300);
        },
      },
      priceHistory: {
        daily: async (key, window, call) => {
          calls.push([name, "daily", key, window, call]);
          return behavior.daily ? behavior.daily(key, window, call) : bars(key);
        },
        dailyPair: async (keys, window, call) => {
          calls.push([name, "dailyPair", keys, window, call]);
          return behavior.pair ? behavior.pair(keys, window, call) : keys.map(bars);
        },
      },
    },
  });
  return { calls, original, provider };
}
const fail = (kind, source = "first") => {
  throw new DataError(kind, `${source} failed`, { source, code: `test_${kind}` });
};

for (const kind of ["unsupported", "unavailable", "rate_limited", "quota", "rejected", "not_configured"]) {
  test(`quote fallback advances after ${kind} and records real source`, async () => {
    const { calls, original, provider } = setup();
    const first = provider("first", { quote: () => fail(kind) });
    const second = provider("second");
    second.syncs = true;
    const result = await routeMoex(original, { quotes: [first, second] }).quotes.quote("MOEX:SBER");
    assert.equal(result.source, "second");
    assert.deepEqual(result.after, ["first"]);
    assert.match(result.notes[0], new RegExp(kind));
    assert.equal(result.syncs, true);
    assert.deepEqual(
      calls.map(([name]) => name),
      ["first", "second"],
    );
  });
}
for (const kind of ["no_data", "invalid"]) {
  test(`quote fallback stops on ${kind}, preserving data semantics`, async () => {
    const { calls, original, provider } = setup();
    const routed = routeMoex(original, {
      quotes: [provider("first", { quote: () => fail(kind) }), provider("second")],
    });
    await assert.rejects(routed.quotes.quote("MOEX:SBER"), (e) => e.kind === kind);
    assert.deepEqual(
      calls.map(([name]) => name),
      ["first"],
    );
  });
}

test("capability priorities differ, and a missing implementation advances safely", async () => {
  const { calls, original, provider } = setup();
  const t = provider("tinvest"),
    market = provider("market");
  const routed = routeMoex(original, {
    quotes: [t, market],
    priceHistory: [{ name: "empty", capabilities: {} }, market, t],
  });
  assert.equal((await routed.quotes.quote("MOEX:SBER")).source, "tinvest");
  const history = await routed.priceHistory.daily("MOEX:SBER", window);
  assert.equal(history.source, "market");
  assert.deepEqual(history.after, ["empty"]);
  assert.deepEqual(
    calls.map(([name, method]) => [name, method]),
    [
      ["tinvest", "quote"],
      ["market", "daily"],
    ],
  );
});

test("daily pair retries one complete pair and never fills individual sides from different providers", async () => {
  const { calls, original, provider } = setup();
  const routed = routeMoex(original, {
    priceHistory: [provider("first", { pair: () => fail("unsupported") }), provider("second")],
  });
  const keys = ["MOEX:SBER", "MOEX:LKOH"];
  const result = await routed.priceHistory.dailyPair(keys, window);
  assert.equal(result.source, "second");
  assert.deepEqual(
    calls.map(([name, method, called]) => [name, method, called]),
    [
      ["first", "dailyPair", keys],
      ["second", "dailyPair", keys],
    ],
  );
  assert.deepEqual(result.after, ["first"]);
  await assert.rejects(
    routed.priceHistory.dailyPair(["MOEX:SBER", "AAPL"], window),
    (e) => e.details.code === "mixed_market_pair",
  );
  assert.equal(calls.length, 2);
});

test("pair no_data stops instead of silently changing history source", async () => {
  const { calls, original, provider } = setup();
  const routed = routeMoex(original, {
    priceHistory: [provider("first", { pair: () => fail("no_data") }), provider("second")],
  });
  await assert.rejects(
    routed.priceHistory.dailyPair(["MOEX:SBER", "MOEX:LKOH"], window),
    (e) => e.kind === "no_data",
  );
  assert.equal(calls.length, 1);
});

test("aborted requests never advance; untyped program errors never invoke fallback", async () => {
  const { calls, original, provider } = setup();
  const stop = new AbortController();
  const first = provider("first", {
    quote: () => {
      stop.abort();
      return fail("unavailable");
    },
  });
  const routed = routeMoex(original, { quotes: [first, provider("second")] });
  await assert.rejects(routed.quotes.quote("MOEX:SBER", { signal: stop.signal }), { name: "AbortError" });
  assert.equal(calls.length, 1);
  await assert.rejects(routed.quotes.quote("MOEX:SBER", { signal: stop.signal }), { name: "AbortError" });
  assert.equal(calls.length, 1);
  const bug = routeMoex(original, {
    quotes: [
      provider("bug", {
        quote: () => {
          throw new Error("bug");
        },
      }),
      provider("second"),
    ],
  });
  await assert.rejects(bug.quotes.quote("MOEX:SBER"), /bug/);
  assert.equal(calls.length, 2);
});

test("mixed batches retain each successful source and fallback notes while foreign keys never visit MOEX", async () => {
  const { calls, original, provider } = setup();
  const first = provider("first", {
    quote: (key) => (key === "MOEX:SBER" ? fail("unavailable") : quote(200)),
  });
  const routed = routeMoex(original, { quotes: [first, provider("second")] });
  const result = await routed.quotes.many(["MOEX:SBER", "MOEX:LKOH", "AAPL"]);
  assert.deepEqual(
    result.data.quotes.map((row) => [row.instrument, row.source]),
    [
      ["MOEX:SBER", "second"],
      ["MOEX:LKOH", "first"],
      ["AAPL", "foreign"],
    ],
  );
  assert.deepEqual(result.after, ["first"]);
  assert.ok(result.notes.some((note) => note.includes("fallback")));
  assert.ok(result.notes.includes("original"));
  assert.equal(result.syncs, undefined);
  assert.ok(calls.filter(([name]) => name !== "foreign").every((call) => call[2].startsWith("MOEX:")));
});

test("all operational failures report every attempt and never invoke a foreign provider", async () => {
  const { calls, original, provider } = setup();
  const routed = routeMoex(original, {
    quotes: [
      provider("one", { quote: () => fail("quota", "one") }),
      provider("two", { quote: () => fail("unavailable", "two") }),
    ],
  });
  await assert.rejects(
    routed.quotes.quote("MOEX:SBER"),
    (e) =>
      e.kind === "unavailable" && e.details.code === "every_moex_source_failed" && /one.*two/.test(e.message),
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ["one", "two"],
  );
});

test("provider metadata stays visible with stale/delay/units without inventing missing values", async () => {
  const { original, provider } = setup();
  const market = provider("market-mcp", {
    quote: () => ({
      price: 300,
      metadata: {
        source: "moex",
        as_of: "2026-12-03T08:00:00Z",
        retrieved_at: "2026-12-03T08:15:00Z",
        stale: true,
        delay_minutes: 15,
        volume_unit: "shares",
        notice: "delayed feed",
      },
    }),
  });
  const answer = await routeMoex(original, market).quotes.quote("MOEX:SBER");
  assert.equal(answer.source, "market-mcp");
  for (const text of [
    "source=moex",
    "as_of=2026-12-03",
    "retrieved_at=2026-12-03",
    "stale=true",
    "delay_minutes=15",
    "volume_unit=shares",
    "delayed feed",
  ])
    assert.ok(answer.notes[0].includes(text));
  assert.ok(!answer.notes[0].includes("price_unit="));
});
// SPDX-License-Identifier: Apache-2.0

test("a valid empty history is returned as provided instead of substituted from a reserve", async () => {
  const { calls, original, provider } = setup();
  const routed = routeMoex(original, { priceHistory: [provider("first"), provider("second")] });
  const answer = await routed.priceHistory.daily("MOEX:SBER", window);
  assert.equal(answer.source, "first");
  assert.deepEqual(answer.data.bars, []);
  assert.deepEqual(answer.after, []);
  assert.deepEqual(
    calls.map(([name]) => name),
    ["first"],
  );
});

test("terminal no_data after an operational failure retains its kind and earlier attempt context", async () => {
  const { calls, original, provider } = setup();
  const routed = routeMoex(original, {
    quotes: [
      provider("one", { quote: () => fail("quota", "one") }),
      provider("two", { quote: () => fail("no_data", "two") }),
      provider("three"),
    ],
  });
  await assert.rejects(
    routed.quotes.quote("MOEX:SBER"),
    (e) => e.kind === "no_data" && e.details.code === "test_no_data" && /one.*two/.test(e.message),
  );
  assert.deepEqual(
    calls.map(([name]) => name),
    ["one", "two"],
  );
});
