// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { DataError } from "../../dist/data/errors.js";
import { routeMoex } from "../../dist/markets/moex/routing.js";

function fixture() {
  const calls = [];
  const foreign = {
    data: { untouched: true },
    source: "original",
    notes: ["kept"],
    after: ["first"],
    syncs: true,
  };
  const group = (name) =>
    new Proxy(
      {},
      {
        get: (target, method) =>
          target[method] ??
          (async (...args) => {
            calls.push([name, method, ...args]);
            return foreign;
          }),
      },
    );
  const original = Object.fromEntries(
    [
      "quotes",
      "priceHistory",
      "statements",
      "filings",
      "profiles",
      "ownership",
      "corporateActions",
      "technicals",
      "syntheses",
      "news",
      "crossSections",
      "macroSeries",
      "instruments",
      "markets",
      "predictionMarkets",
    ].map((key) => [key, group(key)]),
  );
  const provider = {
    name: "tinvest",
    capabilities: {
      quotes: {
        quote: async (key, call) => {
          calls.push(["ru", "quote", key, call]);
          return { price: 305.5, instrument: { key } };
        },
      },
      priceHistory: {
        daily: async (...args) => {
          calls.push(["ru", "daily", ...args]);
          return { bars: [] };
        },
        dailyPair: async (...args) => {
          calls.push(["ru", "dailyPair", ...args]);
          return [{ bars: [] }, { bars: [] }];
        },
      },
    },
  };
  return { original, provider, calls, foreign };
}

test("foreign calls retain original results, options and capability identities", async () => {
  const { original, provider, calls, foreign } = fixture();
  const routed = routeMoex(original, provider);
  const signal = new AbortController().signal;
  const call = { signal };
  const window = { from: "2026-01-01", to: "2026-01-31" };
  assert.strictEqual(await routed.quotes.quote("SBER", call), foreign);
  assert.strictEqual(await routed.quotes.many(["AAPL", "XNAS:MSFT"], call), foreign);
  assert.strictEqual(await routed.priceHistory.daily("AAPL", window, call), foreign);
  assert.strictEqual(await routed.priceHistory.dailyPair(["AAPL", "MSFT"], window, call), foreign);
  assert.strictEqual(await routed.profiles.profile("T", call), foreign);
  assert.strictEqual(routed.markets, original.markets);
  assert.strictEqual(routed.predictionMarkets, original.predictionMarkets);
  assert.deepEqual(calls[0], ["quotes", "quote", "SBER", call]);
  assert.deepEqual(calls[2], ["priceHistory", "daily", "AAPL", window, call]);
});

test("explicit MOEX keys and typed security keys use only MCP with source attached", async () => {
  const { original, provider, calls } = fixture();
  const routed = routeMoex(original, provider);
  const signal = new AbortController().signal;
  const quote = await routed.quotes.quote("security:MOEX:SBER", { signal });
  assert.equal(quote.source, "tinvest");
  assert.equal(quote.data.price, 305.5);
  assert.equal(quote.syncs, undefined);
  const bars = await routed.priceHistory.daily("MOEX:LKOH", { from: "2026-01-01", to: "2026-01-02" });
  assert.equal(bars.source, "tinvest");
  assert.ok(calls.every(([group]) => group === "ru"));
  assert.equal(calls[0][3].signal, signal);
});

test("MOEX without a provider refuses cleanly instead of requesting a frozen foreign series", async () => {
  const { original, calls } = fixture();
  const routed = routeMoex(original);
  await assert.rejects(
    routed.quotes.quote("MOEX:SBER"),
    (e) => e instanceof DataError && e.kind === "not_configured",
  );
  await assert.rejects(
    routed.priceHistory.daily("MOEX:SBER", { from: "2026-01-01", to: "2026-01-02" }),
    (e) => e.kind === "not_configured",
  );
  assert.equal(calls.length, 0);
});

test("mixed quote batches split markets and retain provenance and partial failures", async () => {
  const { original, provider, calls } = fixture();
  original.quotes.many = async (keys) => {
    calls.push(["foreign-batch", keys]);
    return {
      data: {
        quotes: [{ instrument: "AAPL", quote: { price: 200 } }],
        errors: [{ instrument: "BAD", kind: "no_data", message: "none" }],
      },
      source: "Yahoo",
      notes: ["foreign note"],
      after: [],
      syncs: true,
    };
  };
  const routed = routeMoex(original, provider);
  const answer = await routed.quotes.many(["MOEX:SBER", "AAPL", "BAD"]);
  assert.deepEqual(
    calls.find(([group]) => group === "foreign-batch"),
    ["foreign-batch", ["AAPL", "BAD"]],
  );
  assert.deepEqual(
    answer.data.quotes.map(({ instrument, source }) => [instrument, source]),
    [
      ["MOEX:SBER", "tinvest"],
      ["AAPL", "Yahoo"],
    ],
  );
  assert.equal(answer.data.errors[0].instrument, "BAD");
  assert.equal(answer.source, "tinvest and Yahoo");
  assert.deepEqual(answer.notes, ["foreign note"]);
  assert.equal(
    answer.syncs,
    undefined,
    "the local Russian data must not inherit the foreign source's sync permission",
  );
});

test("mixed batches retain foreign success when the MOEX server is missing", async () => {
  const { original } = fixture();
  original.quotes.many = async () => ({
    data: { quotes: [{ instrument: "AAPL", quote: { price: 200 } }], errors: [] },
    source: "Yahoo",
    notes: [],
    after: [],
    syncs: true,
  });
  const answer = await routeMoex(original).quotes.many(["MOEX:SBER", "AAPL"]);
  assert.equal(answer.data.quotes[0].instrument, "AAPL");
  assert.equal(answer.data.errors[0].kind, "not_configured");
  assert.equal(answer.data.errors[0].instrument, "MOEX:SBER");
  assert.equal(answer.source, "Yahoo");
  assert.equal(answer.syncs, true);
});

test("a failed foreign batch does not discard MOEX quotes or send them to the foreign provider", async () => {
  const { original, provider } = fixture();
  original.quotes.many = async (keys) => {
    assert.deepEqual(keys, ["AAPL"]);
    throw new DataError("unavailable", "offline", { source: "Yahoo" });
  };
  const answer = await routeMoex(original, provider).quotes.many(["MOEX:SBER", "AAPL"]);
  assert.equal(answer.data.quotes[0].instrument, "MOEX:SBER");
  assert.deepEqual(answer.data.errors, [{ instrument: "AAPL", message: "offline", kind: "unavailable" }]);
});

test("mixed-market daily pairs refuse because the upstream contract requires one provider", async () => {
  const { original, provider, calls } = fixture();
  const routed = routeMoex(original, provider);
  const window = { from: "2026-01-01", to: "2026-01-02" };
  await assert.rejects(
    routed.priceHistory.dailyPair(["MOEX:SBER", "AAPL"], window),
    (e) => e.kind === "unsupported" && e.details.code === "mixed_market_pair",
  );
  assert.equal(calls.length, 0);
  assert.equal((await routed.priceHistory.dailyPair(["MOEX:SBER", "MOEX:SBERP"], window)).source, "tinvest");
});

test("unsupported normalized Russian research has explicit coverage limitations and no US call", async () => {
  const { original, provider, calls } = fixture();
  const routed = routeMoex(original, provider);
  const requests = [
    () => routed.profiles.profile("MOEX:SBER"),
    () => routed.statements.statement("MOEX:SBER", {}),
    () => routed.filings.section({ symbol: "MOEX:SBER" }, {}),
    () => routed.ownership.holders("MOEX:SBER", {}),
    () => routed.corporateActions.list("MOEX:SBER"),
    () => routed.technicals.latest("MOEX:SBER"),
    () => routed.syntheses.thesis("MOEX:SBER"),
    () => routed.news.articles({ symbol: "MOEX:SBER" }),
    () => routed.priceHistory.intraday("MOEX:SBER", {}),
  ];
  for (const request of requests)
    await assert.rejects(
      request(),
      (e) => e instanceof DataError && e.kind === "unsupported" && /MCP/.test(e.message),
    );
  assert.equal(calls.length, 0);
});

test("batch cancellation propagates instead of becoming partial market errors", async () => {
  const { original, provider } = fixture();
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(routeMoex(original, provider).quotes.many(["MOEX:SBER"], { signal: aborted.signal }), {
    name: "AbortError",
  });
});
