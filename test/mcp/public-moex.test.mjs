// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { marketProvider } from "../../dist/markets/moex/providers/market.js";
import { createPublicMoexServer, createPublicMoexService } from "../../dist/mcp/builtin/moex-public.js";
import { PUBLIC_MOEX_RU_CA } from "../../dist/mcp/builtin/public-ca.js";
import { publicIssRequest } from "../../dist/mcp/builtin/public-http.js";

// Synthetic values in the actual public ISS column/data shapes checked on 2026-12-04:
// https://iss.moex.com/iss/securities/SBER.json
// https://iss.moex.com/iss/engines/stock/markets/shares/boards/TQBR/securities/SBER.json
// https://iss.moex.com/iss/history/engines/stock/markets/index/boards/SNDX/securities/IMOEX.json
const NOW = new Date("2026-12-04T09:00:00Z");
const block = (columns, data) => ({ columns, data });
const info = (symbol = "SBER", index = false) => ({
  description: block(
    ["name", "value"],
    [
      ["NAME", index ? "Индекс МосБиржи" : "Сбербанк"],
      ["ISIN", index ? null : "RU-fixture"],
    ],
  ),
  boards: block(
    ["secid", "boardid", "engine", "market", "is_primary", "is_traded", "currencyid"],
    [[symbol, index ? "SNDX" : "TQBR", "stock", index ? "index" : "shares", 1, 1, "RUB"]],
  ),
});
const reference = (symbol = "SBER", index = false) =>
  block(
    ["SECID", "BOARDID", "SECNAME", "NAME", "CURRENCYID", "LOTSIZE", "PREVPRICE", "ISIN"],
    [
      [
        symbol,
        index ? "SNDX" : "TQBR",
        index ? null : "Сбербанк",
        index ? "Индекс МосБиржи" : null,
        "SUR",
        index ? null : 10,
        300,
        index ? null : "RU-fixture",
      ],
    ],
  );
const quote = (symbol = "SBER", index = false) => ({
  securities: reference(symbol, index),
  marketdata: block(
    [
      "SECID",
      "BOARDID",
      "LAST",
      "CURRENTVALUE",
      "LASTVALUE",
      "LCLOSEPRICE",
      "TIME",
      "UPDATETIME",
      "SYSTIME",
      "VOLTODAY",
      "LASTTOPREVPRICE",
      "LASTCHANGEPRC",
      "TRADINGSTATUS",
    ],
    [
      [
        symbol,
        index ? "SNDX" : "TQBR",
        index ? null : 305.123456,
        index ? 2300.55 : null,
        index ? 2290 : null,
        304.5,
        "23:44:55",
        "23:44:58",
        "2026-12-03 23:59:58",
        index ? null : 123456,
        1.5,
        -0.25,
        "T",
      ],
    ],
  ),
  dataversion: block(["trade_date"], [["2026-12-03"]]),
});
const history = (symbol, index, dates, offset = 0, total = dates.length, size = 100) => ({
  history: block(
    ["SECID", "BOARDID", "TRADEDATE", "OPEN", "HIGH", "LOW", "CLOSE", "VOLUME"],
    dates.map((date) => [symbol, index ? "SNDX" : "TQBR", date, 300, 310, 299, 305, index ? null : 0]),
  ),
  "history.cursor": block(["INDEX", "TOTAL", "PAGESIZE"], [[offset, total, size]]),
});
function fixture(replace) {
  const calls = [];
  const getJson = async (path, parameters, signal) => {
    calls.push({ path, parameters, signal });
    if (replace) {
      const changed = await replace(path, parameters, signal);
      if (changed !== undefined) return changed;
    }
    const match = /\/securities\/([A-Za-z0-9_.-]+)\.json$/.exec(path);
    const symbol = match?.[1] ?? "SBER";
    const index = symbol === "IMOEX";
    if (/^\/iss\/securities\//.test(path)) return info(symbol, index);
    if (path.startsWith("/iss/history/")) return history(symbol, index, ["2026-12-02", "2026-12-03"]);
    if (path.startsWith("/iss/engines/")) return quote(symbol, index);
    return {
      securities: block(
        ["secid", "name", "primary_boardid", "group", "is_traded", "isin"],
        [
          ["SBER", "Сбербанк", "TQBR", "stock_shares", 1, "RU-fixture"],
          ["BOND", "bond", "TQCB", "stock_bonds", 1, null],
        ],
      ),
    };
  };
  return { getJson, calls, service: createPublicMoexService({ getJson, now: () => NOW }) };
}

test("fixed-origin HTTPS retains TLS verification, embedded official CA and no credentials", () => {
  const request = publicIssRequest("/iss/securities.json", { q: "https://evil.invalid/?x=1" });
  assert.equal(request.hostname, "iss.moex.com");
  assert.equal(request.protocol, "https:");
  assert.equal(request.method, "GET");
  assert.equal(request.rejectUnauthorized, true);
  assert.ok(request.ca.includes(PUBLIC_MOEX_RU_CA));
  assert.match(new X509Certificate(PUBLIC_MOEX_RU_CA).subject, /Russian Trusted Root CA/);
  assert.equal(
    Object.keys(request.headers).some((key) => /authorization|cookie/i.test(key)),
    false,
  );
  assert.match(request.path, /q=https%3A%2F%2Fevil/);
  for (const path of ["https://evil.invalid/iss/x", "/iss/../x", "/iss/x?url=y", "/iss/x\\y", "//evil/iss/x"])
    assert.throws(() => publicIssRequest(path, {}), /Invalid/);
});

test("constructing built-in server/service performs no network or credential lookup", async () => {
  let calls = 0;
  const server = createPublicMoexServer({
    getJson: async () => {
      calls++;
      throw new Error("offline");
    },
  });
  assert.equal(calls, 0);
  await server.close();
});

test("exact lookup returns verified exchange metadata without guessed broker identifiers", async () => {
  const f = fixture();
  const result = await f.service.findInstrument({ query: "sber", limit: 50 });
  assert.equal(result.source, "moex");
  assert.equal(result.data[0].ticker, "SBER");
  assert.equal(result.data[0].board, "TQBR");
  assert.equal(result.data[0].currency, "RUB");
  assert.equal(result.data[0].lot, 10);
  assert.equal(result.data[0].uid, undefined);
  assert.equal(result.data[0].figi, undefined);
  assert.equal(result.data[0].isin, "RU-fixture");
  assert.equal(result.stale, false);
});

test("broad name search is restricted to supported public listing classes", async () => {
  const f = fixture();
  const result = await f.service.findInstrument({ query: "Сбербанк", limit: 5 });
  assert.deepEqual(
    result.data.map((row) => row.ticker),
    ["SBER"],
  );
  assert.equal(result.data[0].currency, null);
  assert.equal(result.data[0].lot, null);
  assert.ok(f.calls[0].path === "/iss/securities.json");
});

test("a quote's observed time comes from ISS time/date, not the retrieval clock", async () => {
  const f = fixture();
  const result = await f.service.getQuote({ ticker: "SBER" });
  assert.equal(result.data.price, 305.123456);
  assert.equal(result.data.updated_at, "2026-12-03T20:44:55.000Z");
  assert.equal(result.as_of, NOW.toISOString());
  assert.notEqual(result.data.updated_at, result.retrieved_at);
  assert.equal(result.stale, true);
  assert.equal(result.delay_minutes, 15);
});

test("missing exchange date does not acquire the current retrieval date", async () => {
  const f = fixture((path, args) => {
    if (!path.startsWith("/iss/engines/") || args["iss.only"] === "securities") return;
    const value = quote();
    value.marketdata.data[0][8] = null;
    value.dataversion.data = [];
    return value;
  });
  const result = await f.service.getQuote({ ticker: "SBER" });
  assert.equal(result.data.updated_at, null);
});

test("close-price fallback preserves an unknown price observation time", async () => {
  const f = fixture((path, args) => {
    if (!path.startsWith("/iss/engines/") || args["iss.only"] === "securities") return;
    const value = quote();
    value.marketdata.data[0][2] = null;
    return value;
  });
  const result = await f.service.getQuote({ ticker: "SBER" });
  assert.equal(result.data.price, 304.5);
  assert.equal(result.data.price_type, "close");
  assert.equal(result.data.updated_at, null);
});

test("IMOEX uses index CURRENTVALUE and SNDX history without inventing index volume", async () => {
  const f = fixture();
  const found = await f.service.findInstrument({ query: "IMOEX" });
  assert.equal(found.data[0].kind, "index");
  assert.equal(found.data[0].lot, null);
  const result = await f.service.getQuote({ ticker: "IMOEX" });
  assert.equal(result.data.price, 2300.55);
  assert.equal(result.data.volume, null);
  const candles = await f.service.getCandles({
    ticker: "IMOEX",
    date_from: "2026-12-01",
    date_to: "2026-12-03",
  });
  assert.equal(candles.price_unit, "points");
  assert.equal(candles.data[0].volume, null);
});

test("history follows bounded forward cursors, preserves zero volumes and omits current sessions", async () => {
  const f = fixture((path, args) =>
    path.startsWith("/iss/history/")
      ? args.start === "0"
        ? history("SBER", false, ["2026-12-02", "2026-12-03"], 0, 3, 2)
        : history("SBER", false, ["2026-12-04"], 2, 3, 2)
      : undefined,
  );
  const first = await f.service.getCandles({
    ticker: "SBER",
    interval: "day",
    date_from: "2026-12-02",
    date_to: "2026-12-04",
  });
  assert.equal(first.data.length, 2);
  assert.equal(first.data[0].volume, 0);
  assert.equal(first.coverage_complete, null);
  assert.equal(typeof first.next_cursor, "string");
  const second = await f.service.getCandles({
    ticker: "SBER",
    date_from: "2026-12-02",
    date_to: "2026-12-04",
    cursor: first.next_cursor,
  });
  assert.deepEqual(second.data, []);
  assert.equal(second.omitted_sessions, 1);
  assert.equal(second.next_cursor, undefined);
  await assert.rejects(
    f.service.getCandles({
      ticker: "SBER",
      date_from: "2026-12-01",
      date_to: "2026-12-04",
      cursor: first.next_cursor,
    }),
    /another query/,
  );
});

test("malformed blocks, wrong-listing rows and unsupported asset classes are explicit failures", async () => {
  await assert.rejects(
    fixture(() => ({ boards: { bad: true } })).service.findInstrument({ query: "SBER" }),
    /valid description/,
  );
  const wrong = fixture((path) =>
    path.startsWith("/iss/history/") ? history("GAZP", false, ["2026-12-03"]) : undefined,
  );
  await assert.rejects(wrong.service.getCandles({ ticker: "SBER" }), /different listing/);
  const bonds = fixture((path) =>
    /^\/iss\/securities\//.test(path)
      ? {
          description: block(["name", "value"], []),
          boards: block(["secid", "boardid", "engine", "market"], [["BOND", "TQOB", "stock", "bonds"]]),
        }
      : undefined,
  );
  await assert.rejects(
    bonds.service.findInstrument({ query: "BOND" }),
    (e) => e.code === "unsupported_instrument",
  );
});

test("invalid arguments and pre-aborted requests do not reach ISS", async () => {
  const f = fixture();
  await assert.rejects(f.service.getQuote({ ticker: "../SBER" }));
  await assert.rejects(f.service.getQuote({ ticker: "SBER", board: "TQOB" }));
  await assert.rejects(f.service.getCandles({ ticker: "SBER", interval: "1min" }));
  await assert.rejects(f.service.getCandles({ ticker: "SBER", date_from: "2026-02-30" }));
  await assert.rejects(
    f.service.getCandles({ ticker: "SBER", date_from: "2026-12-04", date_to: "2026-12-03" }),
  );
  await assert.rejects(f.service.getQuote({ ticker: "SBER" }, AbortSignal.abort()), { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});

test("SDK transport discovers exactly three read-only tools compatible with the existing Market adapter", async (t) => {
  const f = fixture();
  const server = createPublicMoexServer({ getJson: f.getJson, now: () => NOW });
  const client = new Client({ name: "public-moex-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name).sort(), [
    "find_instrument",
    "get_candles",
    "get_quote",
  ]);
  assert.ok(listed.tools.every((tool) => tool.annotations.readOnlyHint === true));
  const caller = {
    call: async (_server, name, args, signal) =>
      client.callTool({ name, arguments: args }, undefined, { signal }),
  };
  const provider = marketProvider({ caller, server: "builtin-market", now: () => NOW });
  const value = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.equal(value.price, 305.123456);
  assert.equal(value.instrument.currency, "RUB");
  const bars = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-12-01",
    to: "2026-12-03",
  });
  assert.equal(bars.bars.length, 2);
  const missing = await client.callTool({ name: "get_quote", arguments: { ticker: "BOND", board: "TQOB" } });
  assert.equal(missing.isError, true, "schema rejects an unsupported board");
});
