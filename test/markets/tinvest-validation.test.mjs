// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { tinvestProvider } from "../../dist/markets/moex/providers/tinvest.js";

const listing = {
  uid: "fixture-uid",
  ticker: "SBER",
  name: "Сбербанк",
  instrumentType: "share",
  classCode: "TQBR",
};
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const candle = (date, volume = 0) => ({
  time: `${date}T10:00:00+03:00`,
  open: 1,
  high: 2,
  low: 1,
  close: 2,
  volume,
});
function fixture(answers = {}, options = {}) {
  const calls = [];
  const tools = {
    find_instrument: { items: [listing], truncated: false },
    get_instrument: { ...listing, currency: "rub" },
    ...answers,
  };
  const provider = tinvestProvider({
    ...options,
    caller: {
      async call(server, tool, args, signal) {
        calls.push({ server, tool, args, signal });
        return ok(tools[tool]);
      },
    },
  });
  return { provider, calls };
}

test("currency, identifiers, lot and country come from the card rather than being guessed from MOEX", async () => {
  const { provider } = fixture({
    get_last_prices: [
      {
        instrumentUid: listing.uid,
        found: true,
        price: 12.345678901,
        priceUnit: "currency",
        time: "2026-06-12T15:30:00+03:00",
      },
    ],
    get_instrument: { ...listing, currency: "usd", isin: "US0000000001", countryOfRisk: "US", lot: 1 },
  });
  const quote = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.equal(quote.price, 12.345678901);
  assert.equal(quote.instrument.currency, "USD");
  assert.deepEqual(quote.instrument.identifiers, {
    secid: "SBER",
    uid: listing.uid,
    isin: "US0000000001",
    board: "TQBR",
  });
  assert.equal(quote.instrument.lot, 1);
  assert.equal(quote.instrument.country, "US");
});

test("invalid date windows and instrument keys fail before reaching the MCP server", async () => {
  const { provider, calls } = fixture();
  for (const window of [
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-02-02", to: "2026-02-01" },
    { from: "bad", to: "2026-02-01" },
  ])
    await assert.rejects(
      provider.capabilities.priceHistory.daily("MOEX:SBER", window),
      (e) => e.kind === "invalid",
    );
  await assert.rejects(provider.capabilities.quotes.quote("MOEX:SBER:extra"), (e) => e.kind === "invalid");
  assert.equal(calls.length, 0);
});

test("Moscow day boundaries use the historical offset, including the 2014 offset change", async () => {
  const { provider, calls } = fixture({
    get_candles: { candles: [candle("2014-10-26", "123")], priceUnit: "currency" },
  });
  const result = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2014-10-26",
    to: "2014-10-26",
  });
  assert.equal(calls[1].args.from, "2014-10-25T20:00:00.000Z");
  assert.equal(calls[1].args.to, "2014-10-26T21:00:00.000Z");
  assert.equal(result.bars[0].volume, 123);
});

test("malformed prices, malformed candles and truncated unresolved searches are source failures", async () => {
  await assert.rejects(
    fixture({ get_last_prices: { bad: true } }).provider.capabilities.quotes.quote("MOEX:SBER"),
    (e) => e.kind === "unavailable",
  );
  await assert.rejects(
    fixture({ get_candles: { bad: true } }).provider.capabilities.priceHistory.daily("MOEX:SBER", {
      from: "2026-01-01",
      to: "2026-01-02",
    }),
    (e) => e.kind === "unavailable",
  );
  await assert.rejects(
    fixture({ find_instrument: { items: [], truncated: true } }).provider.capabilities.quotes.quote(
      "MOEX:SBER",
    ),
    (e) => e.kind === "unavailable",
  );
});

test("unfinished and future sessions are omitted; malformed timestamps are reported as missing", async () => {
  const { provider } = fixture(
    {
      get_candles: {
        candles: [
          candle("2026-06-10"),
          candle("2026-06-11", 1),
          candle("2026-06-12", 1),
          { time: "2026-06-09Tnonsense", close: 2 },
        ],
        priceUnit: "currency",
      },
    },
    { now: () => new Date("2026-06-11T12:00:00Z") },
  );
  const result = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-06-08",
    to: "2026-06-12",
  });
  assert.deepEqual(
    result.bars.map((bar) => bar.date),
    ["2026-06-10"],
  );
  assert.equal(result.bars[0].volume, 0);
  assert.equal(result.coverage.missing_sessions, 1);
  assert.equal(result.coverage.complete, null);
});
