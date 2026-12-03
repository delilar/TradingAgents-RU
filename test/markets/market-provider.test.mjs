// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { marketProvider } from "../../dist/markets/moex/providers/market.js";

// Fixtures follow the actual pinned server's models.py envelope()/to_jsonable(): Decimal values
// are strings. tools/market.py names the arguments, domain.py get_quote/get_candles builds these fields.
// https://github.com/konstantinmk/market-mcp/tree/8cd695488b82c2fefef97dcf2cee96cabc2cabd4/src/market_mcp
const AS_OF = "2026-12-03T09:01:00Z";
const NOW = new Date("2026-12-03T09:02:00Z");
const SBER = {
  ticker: "SBER",
  secid: "SBER",
  name: "Сбербанк",
  kind: "share",
  board: "TQBR",
  currency: "RUB",
  isin: "RU0009029540",
  figi: "fixture-figi",
  instrument_uid: "fixture-uid",
  lot: 10,
};
const envelope = (data, extra = {}) => ({ data, source: "moex", as_of: AS_OF, stale: true, ...extra });
const bar = (time, extra = {}) => ({
  time,
  open: "305.01",
  high: "308.12",
  low: "304.55",
  close: "307.123456789",
  volume: 1234,
  complete: true,
  ...extra,
});
const candles = (data, extra = {}) =>
  envelope(data, {
    ticker: "SBER",
    board: "TQBR",
    interval: "day",
    total: data.length,
    volume_unit: "securities",
    ...extra,
  });
const quoteData = {
  ticker: "SBER",
  board: "TQBR",
  figi: "fixture-figi",
  price: "307.123456789",
  price_type: "last",
  change_day_pct: "1.25",
  volume: 1_234_567,
  currency: "RUB",
  trading_status: "normal_trading",
  updated_at: "2026-12-03T08:45:00Z",
};
function fixture(tools = {}, options = {}) {
  const calls = [];
  const answers = {
    find_instrument: envelope([SBER], { stale: false }),
    get_quote: envelope(quoteData, { delay_minutes: 15 }),
    get_candles: candles([bar("2026-12-02")]),
    ...tools,
  };
  const provider = marketProvider({
    now: () => NOW,
    ...options,
    caller: {
      async call(server, tool, args, signal) {
        calls.push({ server, tool, args, signal });
        const answer = answers[tool];
        const value = typeof answer === "function" ? await answer(args, signal) : answer;
        return options.structured
          ? { structuredContent: value, content: [{ type: "text", text: "structured output" }] }
          : { content: [{ type: "text", text: JSON.stringify(value) }] };
      },
    },
  });
  return { provider, calls };
}
const failure = (promise, kind) =>
  assert.rejects(
    promise,
    (error) => error.name === "DataError" && error.kind === kind && error.details.source === "market-mcp",
  );

test("Market MCP quote uses exact arguments and preserves decimals, delay and separate observation/cache times", async () => {
  const { provider, calls } = fixture();
  const result = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.equal(provider.name, "market-mcp");
  assert.deepEqual(
    calls.map(({ server, tool, args }) => ({ server, tool, args })),
    [
      { server: "market-mcp", tool: "find_instrument", args: { query: "SBER", limit: 50 } },
      { server: "market-mcp", tool: "get_quote", args: { ticker: "SBER", board: "TQBR" } },
    ],
  );
  assert.equal(result.price, 307.123456789);
  assert.equal(result.price_time, "2026-12-03T08:45:00.000Z");
  assert.equal(result.session_date, "2026-12-03");
  assert.equal(result.stale, true);
  assert.equal(result.change_percent, 1.25);
  assert.equal(result.instrument.currency, "RUB");
  assert.deepEqual(result.instrument.identifiers, {
    secid: "SBER",
    board: "TQBR",
    uid: "fixture-uid",
    isin: "RU0009029540",
    figi: "fixture-figi",
  });
  assert.deepEqual(result.metadata, {
    source: "moex",
    as_of: "2026-12-03T09:01:00.000Z",
    retrieved_at: NOW.toISOString(),
    stale: true,
    delay_minutes: 15,
  });
  assert.match(result.field_states.market_data.reason, /delayed 15 minutes/);
});

test("structuredContent and a custom server name are supported", async () => {
  const { provider, calls } = fixture({}, { structured: true, server: "public-market" });
  assert.equal((await provider.capabilities.quotes.quote("security:MOEX:SBER")).price, 307.123456789);
  assert.ok(calls.every((call) => call.server === "public-market"));
});

test("missing quote values stay missing; cache retrieval time never becomes a market observation time", async () => {
  const { provider } = fixture({
    get_quote: envelope(
      { ticker: "SBER", board: "TQBR", price_type: "close" },
      { delay_minutes: 15, notice: { code: "market_closed", message: "Последняя цена закрытия" } },
    ),
    find_instrument: envelope([{ ticker: "SBER", board: "TQBR" }]),
  });
  const result = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.equal(result.price, null);
  assert.equal(result.price_time, null);
  assert.equal(result.session_date, null);
  assert.equal(result.instrument.currency, null);
  assert.equal(result.instrument.lot, null);
  assert.equal(result.quote_kind, "last_close");
  assert.equal(result.metadata.notice, "Последняя цена закрытия");
});

test("daily history follows forward cursors with exact dates and deduplicates identical boundaries", async () => {
  const { provider, calls } = fixture({
    get_candles: (args) =>
      args.cursor
        ? candles([bar("2026-12-01"), bar("2026-12-02")], { stale: false })
        : candles([bar("2026-11-30"), bar("2026-12-01")], { next_cursor: "fixture-page-2", stale: false }),
  });
  const result = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-11-30",
    to: "2026-12-02",
  });
  assert.deepEqual(calls[1].args, {
    ticker: "SBER",
    board: "TQBR",
    interval: "day",
    date_from: "2026-11-30",
    date_to: "2026-12-02",
  });
  assert.equal(calls[2].args.cursor, "fixture-page-2");
  assert.deepEqual(
    result.bars.map((row) => row.date),
    ["2026-11-30", "2026-12-01", "2026-12-02"],
  );
  assert.equal(result.bars[0].close, 307.123456789);
  assert.equal(result.bars[0].volume, 1234);
  assert.equal(
    result.coverage.complete,
    null,
    "exhausting server pages does not establish exchange-session completeness",
  );
  assert.equal(result.earlier_end, null);
  assert.equal(result.metadata.volume_unit, "securities");
});

test("history excludes unfinished, current and future sessions and honors both window ends", async () => {
  const { provider } = fixture({
    get_candles: candles([
      bar("2026-11-29"),
      bar("2026-11-30"),
      bar("2026-12-01", { complete: false }),
      bar("2026-12-02", { volume: 0 }),
      bar("2026-12-03"),
      bar("2026-12-04"),
    ]),
  });
  const result = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-11-30",
    to: "2026-12-04",
  });
  assert.deepEqual(
    result.bars.map((row) => row.date),
    ["2026-11-30", "2026-12-02"],
  );
  assert.equal(result.bars[1].volume, 0);
  assert.equal(result.coverage.missing_sessions, 1);
  assert.equal(result.coverage.complete, false);
});

test("lot volumes are normalized only with an actual verified lot size", async () => {
  const { provider } = fixture({
    get_candles: candles([bar("2026-12-02", { volume: 12 })], {
      source: "tinvest",
      volume_unit: "lots",
      stale: false,
    }),
  });
  const result = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-12-01",
    to: "2026-12-02",
  });
  assert.equal(result.bars[0].volume, 120);
  assert.equal(result.metadata.volume_unit, "lots", "original unit stays in provenance metadata");
  const unknown = fixture({
    find_instrument: envelope([{ ticker: "SBER", board: "TQBR" }]),
    get_candles: candles([bar("2026-12-02")], { volume_unit: "lots" }),
  });
  const limited = await unknown.provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-12-01",
    to: "2026-12-02",
  });
  assert.equal(limited.bars[0].volume, null);
  assert.match(limited.bars[0].field_states.volume.reason, /lot size/);
});

test("bond history keeps percent-of-nominal basis separately from the quote's dirty cash price", async () => {
  const bond = { ...SBER, kind: "bond", ticker: "SU26238RMFS4", secid: "SU26238RMFS4", board: "TQOB" };
  const { provider } = fixture({
    find_instrument: envelope([bond]),
    get_quote: envelope({
      ticker: bond.ticker,
      board: bond.board,
      price: "901.23",
      price_pct_of_face: "89.5",
      accrued_interest: "6.23",
      currency: "RUB",
    }),
    get_candles: candles([bar("2026-12-02", { close: "89.5" })], {
      ticker: bond.ticker,
      board: bond.board,
      price_unit: "pct_of_face",
    }),
  });
  const quote = await provider.capabilities.quotes.quote("MOEX:SU26238RMFS4");
  assert.equal(quote.price, 901.23);
  assert.equal(quote.price_basis, "dirty price including accrued interest");
  const history = await provider.capabilities.priceHistory.daily("MOEX:SU26238RMFS4", {
    from: "2026-12-01",
    to: "2026-12-02",
  });
  assert.equal(history.price_basis, "percent_of_nominal");
  assert.equal(history.bars[0].close, 89.5);
});

test("domain error envelopes are recognized even when MCP isError is absent", async () => {
  for (const [code, kind] of Object.entries({
    instrument_not_found: "no_data",
    ambiguous_instrument: "invalid",
    invalid_argument: "invalid",
    auth_failed: "rejected",
    token_required: "not_configured",
    rate_limited: "rate_limited",
    upstream_unavailable: "unavailable",
    internal_error: "unavailable",
  })) {
    const { provider } = fixture({
      get_quote: { error: { code, message: `fixture ${code}`, retriable: true } },
    });
    await failure(provider.capabilities.quotes.quote("MOEX:SBER"), kind);
  }
});

test("foreign or invalid instrument keys and invalid dates make no MCP calls", async () => {
  const { provider, calls } = fixture();
  for (const key of ["SBER", "AAPL", "XNAS:AAPL", "future:XNAS:SI"])
    await failure(provider.capabilities.quotes.quote(key), "unsupported");
  await failure(provider.capabilities.quotes.quote("MOEX:SBER:extra"), "invalid");
  for (const window of [
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-12-03", to: "2026-12-02" },
  ])
    await failure(provider.capabilities.priceHistory.daily("MOEX:SBER", window), "invalid");
  assert.equal(calls.length, 0);
});

test("a mismatched ticker/board and an unreadable envelope fail as provider errors", async () => {
  for (const data of [
    { ...quoteData, ticker: "GAZP" },
    { ...quoteData, board: "TQBD" },
  ])
    await failure(
      fixture({ get_quote: envelope(data) }).provider.capabilities.quotes.quote("MOEX:SBER"),
      "unavailable",
    );
  await failure(
    fixture({ get_quote: { data: quoteData } }).provider.capabilities.quotes.quote("MOEX:SBER"),
    "unavailable",
  );
  await failure(
    fixture({ get_candles: candles("not an array") }).provider.capabilities.priceHistory.daily("MOEX:SBER", {
      from: "2026-12-01",
      to: "2026-12-02",
    }),
    "unavailable",
  );
});

test("cursor loops, conflicting rows and changing source units fail rather than mixing incompatible data", async () => {
  const window = { from: "2026-12-01", to: "2026-12-02" };
  await failure(
    fixture({
      get_candles: candles([bar("2026-12-01")], { next_cursor: "loop" }),
    }).provider.capabilities.priceHistory.daily("MOEX:SBER", window),
    "unavailable",
  );
  await failure(
    fixture({
      get_candles: (args) =>
        args.cursor
          ? candles([bar("2026-12-01", { close: "999" })])
          : candles([bar("2026-12-01")], { next_cursor: "next" }),
    }).provider.capabilities.priceHistory.daily("MOEX:SBER", window),
    "unavailable",
  );
  await failure(
    fixture({
      get_candles: (args) =>
        args.cursor
          ? candles([bar("2026-12-02")], { volume_unit: "lots" })
          : candles([bar("2026-12-01")], { next_cursor: "next" }),
    }).provider.capabilities.priceHistory.daily("MOEX:SBER", window),
    "unavailable",
  );
});

test("partial quote batches preserve successful listings and structured per-listing failures", async () => {
  const { provider } = fixture({
    find_instrument: (args) => (args.query === "BAD" ? envelope([]) : envelope([SBER])),
  });
  const result = await provider.capabilities.quotes.many(["MOEX:SBER", "MOEX:BAD"]);
  assert.equal(result.quotes[0].instrument, "MOEX:SBER");
  assert.equal(result.errors[0].instrument, "MOEX:BAD");
  assert.equal(result.errors[0].kind, "no_data");
});

test("pre-aborted calls do not reach MCP; in-flight cancellation propagates", async () => {
  const aborted = new AbortController();
  aborted.abort();
  const { provider, calls } = fixture();
  await assert.rejects(provider.capabilities.quotes.quote("MOEX:SBER", { signal: aborted.signal }), {
    name: "AbortError",
  });
  assert.equal(calls.length, 0);
  const controller = new AbortController();
  const during = fixture({
    get_quote: () => {
      controller.abort();
      return envelope(quoteData);
    },
  });
  await assert.rejects(
    during.provider.capabilities.quotes.quote("MOEX:SBER", { signal: controller.signal }),
    { name: "AbortError" },
  );
});
