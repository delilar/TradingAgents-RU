// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { DataError } from "../../dist/data/errors.js";
import { tinvestProvider } from "../../dist/markets/moex/providers/tinvest.js";

// The answers below are shaped as t-invest-mcp v0.2.1 (cc6c64b2) builds them: a tool's data as pretty-printed
// JSON in the first text item (`ok`, src/helpers.ts L91-93), a failure as "Error: <message>" with `isError`
// (`fail`, L104-109), times as Moscow wall time with their offset (`toMsk`, L41-53). The prices and UIDs are
// invented; the listings are as `find_instrument` lists them (src/tools/read.ts L294-300).
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (message) => ({ content: [{ type: "text", text: `Error: ${message}` }], isError: true });

const SBER = {
  uid: "bb4f749d-0d7a-4d1e-9c3b-6b6f2b9a1c11",
  ticker: "SBER",
  name: "Сбербанк",
  instrumentType: "share",
  classCode: "TQBR",
};
const SBERP = {
  ...SBER,
  uid: "bb4f749d-0d7a-4d1e-9c3b-6b6f2b9a1c12",
  ticker: "SBERP",
  name: "Сбербанк прив.",
};
const LKOH = {
  uid: "bb4f749d-0d7a-4d1e-9c3b-6b6f2b9a1c13",
  ticker: "LKOH",
  name: "Лукойл",
  instrumentType: "share",
  classCode: "TQBR",
};
const IMOEX = {
  uid: "bb4f749d-0d7a-4d1e-9c3b-6b6f2b9a1c14",
  ticker: "IMOEX",
  name: "Индекс МосБиржи",
  instrumentType: "index",
  classCode: "SNDX",
};

/** `find_instrument`'s answer for the listings whose ticker was asked for (read.ts L304-308). */
const found =
  (...listings) =>
  (args) =>
    ok({
      total: listings.length,
      truncated: false,
      items: listings.filter((one) => one.ticker === args.query),
    });

/** A daily candle as read.ts L434-448 maps it. */
const candle = (date, open, high, low, close, volume) => ({
  time: `${date}T10:00:00+03:00`,
  open,
  high,
  low,
  close,
  volume,
});

/** A caller answering each tool from `tools` (a result, or a function of the arguments), recording every call. */
function server(tools) {
  const calls = [];
  const caller = {
    async call(name, tool, args, signal) {
      calls.push({ name, tool, args, signal });
      const answer =
        tools[tool] ??
        (tool === "get_instrument"
          ? (args) => {
              const listing = [SBER, SBERP, LKOH, IMOEX].find((one) => one.uid === args.instrumentId);
              return ok({
                ...listing,
                isin: null,
                lot: listing?.instrumentType === "share" ? 10 : null,
                currency: listing?.instrumentType === "index" ? "" : "rub",
                countryOfRisk: "RU",
              });
            }
          : undefined);
      if (answer === undefined) throw new Error(`no such tool: ${tool}`);
      return typeof answer === "function" ? answer(args, signal) : answer;
    },
  };
  return { caller, calls };
}

/** The promise's failure, which must be a DataError of `kind`. */
async function failure(promise, kind) {
  const caught = await promise.then(
    () => null,
    (error) => error,
  );
  assert.ok(caught instanceof DataError, `a DataError, not ${caught}`);
  assert.equal(caught.kind, kind);
  assert.equal(caught.details.source, "tinvest");
  return caught;
}

test("quote: SBER and LKOH are asked by UID, priced in RUB, their Moscow time read as an instant", async () => {
  const tinvest = server({
    find_instrument: (args) =>
      args.query === "SBER"
        ? {
            content: [
              {
                type: "text",
                text: `{
  "total": 2,
  "truncated": false,
  "items": [
    {
      "uid": "${SBER.uid}",
      "ticker": "SBER",
      "name": "Сбербанк",
      "instrumentType": "share",
      "classCode": "TQBR"
    },
    {
      "uid": "${SBERP.uid}",
      "ticker": "SBERP",
      "name": "Сбербанк прив.",
      "instrumentType": "share",
      "classCode": "TQBR"
    }
  ]
}`,
              },
            ],
          }
        : found(LKOH)(args),
    get_last_prices: (args) =>
      ok([
        args.instrumentIds[0] === SBER.uid
          ? {
              instrumentUid: SBER.uid,
              found: true,
              price: 305.5,
              priceUnit: "currency",
              time: "2026-06-12T15:30:00+03:00",
            }
          : {
              instrumentUid: LKOH.uid,
              found: true,
              price: 6312.5,
              priceUnit: "currency",
              time: "2026-06-12T15:30:00+03:00",
            },
      ]),
  });
  const provider = tinvestProvider({ caller: tinvest.caller, now: () => new Date("2026-06-12T12:00:00Z") });

  const sber = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.deepEqual(tinvest.calls, [
    { name: "t-invest", tool: "find_instrument", args: { query: "SBER" }, signal: undefined },
    { name: "t-invest", tool: "get_last_prices", args: { instrumentIds: [SBER.uid] }, signal: undefined },
    { name: "t-invest", tool: "get_instrument", args: { instrumentId: SBER.uid }, signal: undefined },
  ]);
  assert.deepEqual(sber, {
    instrument: {
      key: "MOEX:SBER",
      name: "Сбербанк",
      currency: "RUB",
      venue: "MOEX",
      classification: { instrument_type: "share" },
      identifiers: { secid: "SBER", uid: SBER.uid, isin: null, board: "TQBR" },
      lot: 10,
      country: "RU",
    },
    quote_kind: "last",
    price: 305.5,
    price_basis: "as traded",
    // 15:30 in Moscow (UTC+3) is 12:30 UTC.
    price_time: "2026-06-12T12:30:00.000Z",
    session_date: "2026-06-12",
  });

  const lkoh = await provider.capabilities.quotes.quote("MOEX:LKOH");
  assert.equal(lkoh.price, 6312.5);
  assert.equal(lkoh.instrument.currency, "RUB");
  assert.equal(tinvest.calls[3].args.query, "LKOH");
  assert.equal(tinvest.calls[4].args.instrumentIds[0], LKOH.uid);
});

test("quote: what the server does not give stays absent; its older +04:00 offset is honoured", async () => {
  const tinvest = server({
    find_instrument: found(LKOH),
    get_last_prices: ok([
      {
        instrumentUid: LKOH.uid,
        found: true,
        price: 1890.25,
        priceUnit: "currency",
        time: "2013-06-12T15:30:00+04:00",
      },
    ]),
  });
  const quote = await tinvestProvider({ caller: tinvest.caller }).capabilities.quotes.quote("MOEX:LKOH");
  // 15:30 in Moscow of 2013 (UTC+4) is 11:30 UTC.
  assert.equal(quote.price_time, "2013-06-12T11:30:00.000Z");
  assert.equal(quote.session_date, "2013-06-12");
  for (const field of [
    "change",
    "change_percent",
    "previous_close",
    "day",
    "range_52w",
    "market_cap",
    "stale",
  ]) {
    assert.equal(quote[field], undefined, field);
  }
});

test("quote: MOEX:IMOEX is an index, read on the SNDX board and not in a currency", async () => {
  const tinvest = server({
    find_instrument: found(IMOEX),
    get_last_prices: ok([
      {
        instrumentUid: IMOEX.uid,
        found: true,
        price: 2765.66,
        priceUnit: "currency",
        time: "2026-06-12T15:30:00+03:00",
      },
    ]),
  });
  const quote = await tinvestProvider({ caller: tinvest.caller }).capabilities.quotes.quote("MOEX:IMOEX");
  assert.deepEqual(quote.instrument, {
    key: "MOEX:IMOEX",
    name: "Индекс МосБиржи",
    currency: null,
    venue: "MOEX",
    classification: { instrument_type: "index" },
    identifiers: { secid: "IMOEX", uid: IMOEX.uid, isin: null, board: "SNDX" },
    lot: null,
    country: "RU",
  });
  assert.equal(quote.price, 2765.66);
  assert.equal(tinvest.calls[0].args.query, "IMOEX");
  assert.equal(tinvest.calls[1].args.instrumentIds[0], IMOEX.uid);
});

test("a ticker listed on several boards is read on TQBR; on none preferred, the key is ambiguous", async () => {
  const elsewhere = { ...SBER, uid: "bb4f749d-0d7a-4d1e-9c3b-6b6f2b9a1c15", classCode: "TQBD" };
  const preferred = server({
    find_instrument: found(elsewhere, SBER),
    get_last_prices: ok([{ instrumentUid: SBER.uid, found: false }]),
  });
  await failure(
    tinvestProvider({ caller: preferred.caller }).capabilities.quotes.quote("MOEX:SBER"),
    "no_data",
  );
  assert.equal(preferred.calls[1].args.instrumentIds[0], SBER.uid);

  const bond = {
    ...SBER,
    ticker: "SU26212RMFS4",
    name: "ОФЗ 26212",
    instrumentType: "bond",
    classCode: "TQOB",
  };
  const tinvest = server({ find_instrument: found(bond, { ...bond, classCode: "TQCB" }) });
  await failure(
    tinvestProvider({ caller: tinvest.caller }).capabilities.quotes.quote("MOEX:SU26212RMFS4"),
    "invalid",
  );
  assert.equal(tinvest.calls.length, 1);
});

test("history: daily candles are asked from `from` to the day after `to`, as day candles, oldest first", async () => {
  const tinvest = server({
    find_instrument: found(SBER, SBERP),
    get_candles: ok({
      total: 5,
      truncated: false,
      priceUnit: "currency",
      candles: [
        candle("2026-06-08", 300, 306, 299, 304, 1_234_567),
        candle("2026-06-09", 304, 305.5, 301, 302, 2_345_678),
        candle("2026-06-10", 302, 303, 298, 299, 3_456_789),
        candle("2026-06-11", 299, 301, 297, 300.5, 4_567_890),
        candle("2026-06-12", 300.5, 307, 300, 305.5, 1_111_111),
      ],
    }),
  });
  // 15:00 in Moscow: the session of the 12th is under way.
  const provider = tinvestProvider({ caller: tinvest.caller, now: () => new Date("2026-06-12T12:00:00Z") });
  const bars = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-06-08",
    to: "2026-06-12",
  });

  assert.deepEqual(tinvest.calls[1].args, {
    instrumentId: SBER.uid,
    from: "2026-06-07T21:00:00.000Z",
    to: "2026-06-12T21:00:00.000Z",
    interval: "day",
  });
  assert.deepEqual(bars, {
    instrument: {
      key: "MOEX:SBER",
      name: "Сбербанк",
      venue: "MOEX",
      currency: "RUB",
      classification: { instrument_type: "share" },
      identifiers: { secid: "SBER", uid: SBER.uid, isin: null, board: "TQBR" },
      lot: 10,
      country: "RU",
    },
    price_basis: "as traded",
    bars: [
      {
        date: "2026-06-08",
        open: 300,
        high: 306,
        low: 299,
        close: 304,
        volume: 1_234_567,
        revision: "final",
      },
      {
        date: "2026-06-09",
        open: 304,
        high: 305.5,
        low: 301,
        close: 302,
        volume: 2_345_678,
        revision: "final",
      },
      {
        date: "2026-06-10",
        open: 302,
        high: 303,
        low: 298,
        close: 299,
        volume: 3_456_789,
        revision: "final",
      },
      {
        date: "2026-06-11",
        open: 299,
        high: 301,
        low: 297,
        close: 300.5,
        volume: 4_567_890,
        revision: "provisional",
      },
    ],
    coverage: { from: "2026-06-08", through: "2026-06-11", complete: null, missing_sessions: 0 },
    earlier_end: null,
  });
});

test("history: the window is honoured on both ends and candles outside it are left out", async () => {
  const tinvest = server({
    find_instrument: found(LKOH),
    get_candles: ok({
      total: 3,
      truncated: false,
      priceUnit: "currency",
      candles: [
        candle("2026-06-05", 1, 1, 1, 1, 1),
        candle("2026-06-08", 6300, 6350, 6290, 6312.5, 100),
        candle("2026-06-09", 1, 1, 1, 1, 1),
      ],
    }),
  });
  const bars = await tinvestProvider({
    caller: tinvest.caller,
    now: () => new Date("2026-06-20T00:00:00Z"),
  }).capabilities.priceHistory.daily("MOEX:LKOH", { from: "2026-06-08", to: "2026-06-08" });
  assert.deepEqual(bars.bars, [
    {
      date: "2026-06-08",
      open: 6300,
      high: 6350,
      low: 6290,
      close: 6312.5,
      volume: 100,
      revision: "provisional",
    },
  ]);
  assert.equal(tinvest.calls[1].args.to, "2026-06-08T21:00:00.000Z");
});

test("history: missing prices stay absent and actual zero volume is preserved", async () => {
  const tinvest = server({
    find_instrument: found(IMOEX),
    get_candles: ok({
      total: 3,
      truncated: false,
      priceUnit: "currency",
      candles: [
        candle("2026-06-10", 2755.94, 2765.66, 2746.64, 2765.66, 0),
        candle("2026-06-11", 0, 0, 0, 0, 0),
        candle("2026-06-12", 0, 2790, 2770, 2780, 12),
      ],
    }),
  });
  const bars = await tinvestProvider({
    caller: tinvest.caller,
    now: () => new Date("2026-06-13T00:00:00Z"),
  }).capabilities.priceHistory.daily("MOEX:IMOEX", { from: "2026-06-10", to: "2026-06-12" });
  assert.deepEqual(bars.bars, [
    {
      date: "2026-06-10",
      open: 2755.94,
      high: 2765.66,
      low: 2746.64,
      close: 2765.66,
      volume: 0,
      revision: "final",
    },
    {
      date: "2026-06-12",
      open: null,
      high: 2790,
      low: 2770,
      close: 2780,
      volume: 12,
      revision: "provisional",
    },
  ]);
  assert.equal(bars.coverage.missing_sessions, 1);
  assert.equal(bars.instrument.currency, null);
  assert.equal(bars.instrument.classification.instrument_type, "index");
});

test("history: an answer the server cut off is incomplete and says where the older candles continue", async () => {
  const tinvest = server({
    find_instrument: found(SBER),
    get_candles: ok({
      total: 1501,
      truncated: true,
      priceUnit: "currency",
      candles: [candle("2026-06-08", 1, 2, 0, 3, 5)],
    }),
  });
  const bars = await tinvestProvider({
    caller: tinvest.caller,
    now: () => new Date("2026-06-20T00:00:00Z"),
  }).capabilities.priceHistory.daily("MOEX:SBER", { from: "2020-06-08", to: "2026-06-08" });
  assert.deepEqual(bars.coverage, {
    from: "2026-06-08",
    through: "2026-06-08",
    complete: false,
    complete_reason: "truncated",
    missing_sessions: 0,
  });
  assert.equal(bars.earlier_end, "2026-06-07");
});

test("history: a bond's prices are in percent of nominal, as the server says", async () => {
  const bond = {
    ...SBER,
    ticker: "SU26212RMFS4",
    name: "ОФЗ 26212",
    instrumentType: "bond",
    classCode: "TQOB",
  };
  const tinvest = server({
    find_instrument: found(bond),
    get_candles: ok({
      total: 1,
      truncated: false,
      priceUnit: "percent_of_nominal",
      candles: [candle("2026-06-08", 70, 71, 69, 70.5, 3)],
    }),
    get_instrument: ok({ ...bond, currency: "rub" }),
  });
  const bars = await tinvestProvider({
    caller: tinvest.caller,
    now: () => new Date("2026-06-20T00:00:00Z"),
  }).capabilities.priceHistory.daily("MOEX:SU26212RMFS4", { from: "2026-06-08", to: "2026-06-08" });
  assert.equal(bars.price_basis, "percent_of_nominal");
  assert.equal(bars.instrument.currency, "RUB");
});

test("a US ticker or another venue's key is not T-Invest's, and nothing is asked", async () => {
  const tinvest = server({});
  const provider = tinvestProvider({ caller: tinvest.caller });
  for (const key of [
    "AAPL",
    "XNAS:AAPL",
    "security:AAPL",
    "fx:EURUSD",
    "future:XNYM:CL",
    "series:us.equity_index.sp500",
  ]) {
    await failure(provider.capabilities.quotes.quote(key), "unsupported");
    await failure(
      provider.capabilities.priceHistory.daily(key, { from: "2026-06-08", to: "2026-06-12" }),
      "unsupported",
    );
  }
  assert.equal(tinvest.calls.length, 0);
});

test("a server failure is read by its text: the kind the router reacts to", async () => {
  const quote = (message) =>
    tinvestProvider({
      caller: server({ find_instrument: found(SBER), get_last_prices: fail(message) }).caller,
    }).capabilities.quotes.quote("MOEX:SBER");
  await failure(
    quote("8 RESOURCE_EXHAUSTED: Too many requests — Rate limit exceeded: wait a minute and retry."),
    "rate_limited",
  );
  await failure(quote("TINKOFF_API_TOKEN is not set"), "not_configured");
  await failure(
    quote(
      "16 UNAUTHENTICATED: token expired — Unauthenticated: token is invalid or expired (T-Invest tokens expire after 3 months of inactivity).",
    ),
    "rejected",
  );
  await failure(
    quote(
      "7 PERMISSION_DENIED: no scope — Permission denied: the token may lack the required scope (a read-only token cannot trade).",
    ),
    "rejected",
  );
  await failure(
    quote(
      "5 NOT_FOUND: no such instrument — Not found: check instrumentId/accountId (use find_instrument to resolve tickers to UIDs).",
    ),
    "no_data",
  );
  await failure(
    quote("'from' (2026-06-12T00:00:00+03:00) must be before 'to' (2026-06-12T00:00:00+03:00)"),
    "invalid",
  );
  await failure(quote("2 UNKNOWN: connect ECONNREFUSED"), "unavailable");
});

test("a caller that throws is the source's failure; a cancelled call is left as it was", async () => {
  const refused = new Error("ECONNREFUSED");
  const tinvest = server({ find_instrument: () => Promise.reject(refused) });
  const provider = tinvestProvider({ caller: tinvest.caller });
  const error = await failure(provider.capabilities.quotes.quote("MOEX:SBER"), "unavailable");
  assert.match(error.message, /ECONNREFUSED/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(provider.capabilities.quotes.quote("MOEX:SBER", { signal: aborted.signal }), {
    name: "AbortError",
  });
  assert.equal(tinvest.calls.length, 1);
});

test("missing observations are no data, absent catalogue coverage is unsupported, unreadable answers unavailable", async () => {
  const empty = server({
    find_instrument: found(SBER),
    get_candles: ok({ total: 0, truncated: false, priceUnit: "currency", candles: [] }),
  });
  await failure(
    tinvestProvider({ caller: empty.caller }).capabilities.priceHistory.daily("MOEX:SBER", {
      from: "2026-06-08",
      to: "2026-06-12",
    }),
    "no_data",
  );

  const unfound = server({
    find_instrument: found(SBER),
    get_last_prices: ok([{ instrumentUid: SBER.uid, found: false }]),
  });
  await failure(
    tinvestProvider({ caller: unfound.caller }).capabilities.quotes.quote("MOEX:SBER"),
    "no_data",
  );

  const unknown = server({ find_instrument: ok({ total: 0, truncated: false, items: [] }) });
  await failure(
    tinvestProvider({ caller: unknown.caller }).capabilities.quotes.quote("MOEX:NoSuchOne"),
    "unsupported",
  );

  const unreadable = server({ find_instrument: { content: [{ type: "text", text: "not JSON" }] } });
  await failure(
    tinvestProvider({ caller: unreadable.caller }).capabilities.quotes.quote("MOEX:SBER"),
    "unavailable",
  );

  const shapeless = server({ find_instrument: ok({ items: "nope" }) });
  await failure(
    tinvestProvider({ caller: shapeless.caller }).capabilities.quotes.quote("MOEX:SBER"),
    "unavailable",
  );
});

test("many: one listing without a quote is said and the rest stand; a pair comes from T-Invest or neither", async () => {
  const tinvest = server({
    find_instrument: found(SBER, LKOH, SBERP),
    get_last_prices: (args) =>
      ok([
        args.instrumentIds[0] === LKOH.uid
          ? { instrumentUid: LKOH.uid, found: false }
          : { instrumentUid: SBER.uid, found: true, price: 305.5, priceUnit: "currency", time: "" },
      ]),
    get_candles: () =>
      ok({
        total: 1,
        truncated: false,
        priceUnit: "currency",
        candles: [candle("2026-06-08", 1, 2, 0, 3, 5)],
      }),
  });
  const provider = tinvestProvider({ caller: tinvest.caller, now: () => new Date("2026-06-20T00:00:00Z") });
  const batch = await provider.capabilities.quotes.many(["MOEX:SBER", "MOEX:LKOH"]);
  assert.deepEqual(
    batch.quotes.map((one) => one.instrument),
    ["MOEX:SBER"],
  );
  // The server writes an absent time as "", and that is no time either.
  assert.equal(batch.quotes[0].quote.price_time, null);
  assert.equal(batch.quotes[0].quote.session_date, null);
  assert.deepEqual(batch.errors, [
    { instrument: "MOEX:LKOH", message: "T-Invest has no last price for MOEX:LKOH", kind: "no_data" },
  ]);

  const pair = await provider.capabilities.priceHistory.dailyPair(["MOEX:SBER", "MOEX:SBERP"], {
    from: "2026-06-08",
    to: "2026-06-08",
  });
  assert.deepEqual(
    pair.map((one) => one.instrument.key),
    ["MOEX:SBER", "MOEX:SBERP"],
  );
  assert.deepEqual(
    tinvest.calls
      .filter((call) => call.tool !== "get_instrument")
      .slice(-4)
      .map((call) => [call.tool, call.args.instrumentIds ?? call.args.instrumentId]),
    [
      ["find_instrument", undefined],
      ["get_candles", SBER.uid],
      ["find_instrument", undefined],
      ["get_candles", SBERP.uid],
    ],
  );
});

test("the server is called by the name the caller knows it by", async () => {
  const tinvest = server({
    find_instrument: found(SBER),
    get_last_prices: ok([{ instrumentUid: SBER.uid, found: false }]),
  });
  await failure(
    tinvestProvider({ caller: tinvest.caller, server: "tinkoff" }).capabilities.quotes.quote("MOEX:SBER"),
    "no_data",
  );
  assert.deepEqual(
    tinvest.calls.map((call) => call.name),
    ["tinkoff", "tinkoff"],
  );
});
