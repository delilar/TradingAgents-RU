// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { tinvestProvider } from "../../dist/markets/moex/providers/tinvest.js";
import { ruResearchTool } from "../../dist/markets/ru/research.js";
import {
  createBuiltinTinvestServer,
  createBuiltinTinvestService,
  validateBuiltinTinvestToken,
} from "../../dist/mcp/builtin/tinvest.js";
import {
  BUILTIN_TINVEST_HOST,
  BUILTIN_TINVEST_METHODS,
  BuiltinTinvestError,
  builtinTinvestRequest,
} from "../../dist/mcp/builtin/tinvest-http.js";
import { calcTool } from "../../dist/tools/calc.js";

// Synthetic fixtures follow official REST JSON/protobuf schemas (units are int64 strings):
// https://developer.tbank.ru/invest/api/instruments-service-find-instrument
// https://developer.tbank.ru/invest/api/market-data-service-get-candles
// https://developer.tbank.ru/invest/api/instruments-service-trading-schedules
// MCP payload assertions match the app's verified external t-invest-mcp 0.2.1 contracts.
const TOKEN = "synthetic-test-token-never-a-real-credential";
const NOW = new Date("2026-12-04T09:00:00Z");
const Q = (units, nano = 0) => ({ units: String(units), nano });
const CARD = {
  uid: "uid-sber",
  assetUid: "asset-sber",
  ticker: "SBER",
  name: "Сбербанк",
  classCode: "TQBR",
  isin: "RU-fixture",
  currency: "rub",
  lot: 10,
  exchange: "MOEX",
  instrumentType: "share",
  tradingStatus: "SECURITY_TRADING_STATUS_NORMAL_TRADING",
  countryOfRisk: "RU",
  countryOfRiskName: "Россия",
};
const CANDLE = {
  time: "2026-12-03T07:00:00Z",
  open: Q(300),
  high: Q(310),
  low: Q(299),
  close: Q(305, 123456789),
  volume: "123456",
  isComplete: true,
};
function fixture(overrides = {}) {
  const calls = [];
  const answers = {
    "InstrumentsService/FindInstrument": { instruments: [CARD] },
    "InstrumentsService/GetInstrumentBy": { instrument: CARD },
    "MarketDataService/GetLastPrices": {
      lastPrices: [{ instrumentUid: CARD.uid, price: Q(305, 123456789), time: "2026-12-03T20:45:00Z" }],
    },
    "MarketDataService/GetCandles": { candles: [CANDLE] },
    "InstrumentsService/TradingSchedules": {
      exchanges: [
        {
          exchange: "MOEX",
          days: [
            {
              date: "2026-12-04T00:00:00Z",
              isTradingDay: true,
              startTime: "2026-12-04T03:50:00Z",
              endTime: "2026-12-04T20:50:00Z",
            },
            { date: "2026-12-05T00:00:00Z", isTradingDay: false },
          ],
        },
      ],
    },
    "InstrumentsService/GetAssetFundamentals": {
      fundamentals: [
        {
          assetUid: CARD.assetUid,
          currency: "rub",
          marketCapitalization: 12345.5,
          peRatioTtm: 0,
          revenueTtm: 4567,
        },
      ],
    },
    "InstrumentsService/GetDividends": {
      dividends: [
        {
          dividendNet: { ...Q(34, 123000000), currency: "rub" },
          yieldValue: Q(11, 200000000),
          recordDate: "2026-07-20T00:00:00Z",
          paymentDate: "2026-08-01T00:00:00Z",
          dividendType: "Regular Cash",
          regularity: "Annual",
        },
      ],
    },
    "InstrumentsService/GetForecastBy": {
      consensus: {
        recommendation: "RECOMMENDATION_BUY",
        currency: "rub",
        currentPrice: Q(305),
        consensus: Q(360),
        minTarget: Q(330),
        maxTarget: Q(390),
        priceChangeRel: Q(0, 180000000),
      },
      targets: [
        {
          company: "Fixture House",
          recommendation: "RECOMMENDATION_HOLD",
          currency: "rub",
          currentPrice: Q(305),
          targetPrice: Q(320),
          priceChangeRel: Q(0, 50000000),
          recommendationDate: "2026-11-25T09:00:00Z",
        },
      ],
    },
    ...overrides,
  };
  const postJson = async (method, body, signal) => {
    calls.push({ method, body, signal });
    const response = answers[method];
    if (response instanceof Error) throw response;
    return typeof response === "function" ? response(body, signal) : response;
  };
  return {
    service: createBuiltinTinvestService({ token: TOKEN, postJson, now: () => NOW }),
    postJson,
    calls,
  };
}

test("transport pins official host, verified TLS and an exact market/portfolio read allowlist", () => {
  const request = builtinTinvestRequest("InstrumentsService/TradingSchedules", TOKEN);
  assert.equal(BUILTIN_TINVEST_HOST, "invest-public-api.tbank.ru");
  assert.equal(request.hostname, BUILTIN_TINVEST_HOST);
  assert.equal(request.method, "POST");
  assert.equal(request.protocol, "https:");
  assert.equal(request.rejectUnauthorized, true);
  assert.equal(request.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(
    request.path,
    "/rest/tinkoff.public.invest.api.contract.v1.InstrumentsService/TradingSchedules",
  );
  assert.equal(BUILTIN_TINVEST_METHODS.length, 10);
  assert.ok(
    BUILTIN_TINVEST_METHODS.every((method) => !/Order|Sandbox|Transfer|GetBankAccounts/.test(method)),
  );
  assert.equal(builtinTinvestRequest("UsersService/GetAccounts", TOKEN).hostname, BUILTIN_TINVEST_HOST);
  assert.match(
    builtinTinvestRequest("OperationsService/GetPortfolio", TOKEN).path,
    /OperationsService\/GetPortfolio$/,
  );
  for (const method of [
    "OrdersService/PostOrder",
    "InstrumentsService/TradingSchedules?redirect=evil",
    "https://evil.invalid/x",
    "UsersService/GetBankAccounts",
    "OperationsService/GetOperations",
  ])
    assert.throws(() => builtinTinvestRequest(method, TOKEN), /allowlist/);
  assert.throws(
    () => builtinTinvestRequest("InstrumentsService/TradingSchedules", "bad\r\nHeader: injection"),
    /invalid format/,
  );
});

test("token validation reads only the venue calendar and explicitly rejects bad credentials", async () => {
  const f = fixture();
  await validateBuiltinTinvestToken(TOKEN, { postJson: f.postJson, now: () => NOW });
  assert.deepEqual(f.calls[0], {
    method: "InstrumentsService/TradingSchedules",
    body: { exchange: "MOEX", from: NOW.toISOString(), to: "2026-12-11T09:00:00.000Z" },
    signal: undefined,
  });
  assert.equal(f.calls.length, 1);
  const failed = fixture({
    "InstrumentsService/TradingSchedules": new BuiltinTinvestError(
      "rejected",
      "Unauthenticated: token rejected",
      401,
    ),
  });
  await assert.rejects(
    validateBuiltinTinvestToken(TOKEN, { postJson: failed.postJson }),
    (error) => error.kind === "rejected",
  );
});

test("instrument search/card contract matches external MCP and preserves UID vs assetUID", async () => {
  const f = fixture();
  assert.deepEqual(await f.service.findInstrument({ query: "SBER" }), {
    total: 1,
    truncated: false,
    items: [{ uid: CARD.uid, ticker: "SBER", name: "Сбербанк", instrumentType: "share", classCode: "TQBR" }],
  });
  assert.deepEqual(f.calls[0].body, { query: "SBER", apiTradeAvailableFlag: true });
  const card = await f.service.getInstrument({ instrumentId: CARD.uid });
  assert.equal(card.uid, "uid-sber");
  assert.equal(card.assetUid, "asset-sber");
  assert.equal(card.tradingStatus, "NORMAL_TRADING");
  assert.equal(card.lot, 10);
  assert.deepEqual(f.calls[1].body, { idType: "INSTRUMENT_ID_TYPE_UID", id: CARD.uid });
});

test("last prices follow request order, carry units, preserve missing listings and real Moscow times", async () => {
  const f = fixture();
  const result = await f.service.getLastPrices({ instrumentIds: ["missing", CARD.uid] });
  assert.deepEqual(result, [
    { instrumentUid: "missing", found: false },
    {
      instrumentUid: CARD.uid,
      found: true,
      price: 305.123456789,
      priceUnit: "currency",
      time: "2026-12-03T23:45:00+03:00",
    },
  ]);
  assert.deepEqual(f.calls[0].body, { instrumentId: ["missing", CARD.uid] });
});

test("candles use REST enums/UTC windows and match external OHLCV/1500 newest-bar contract", async () => {
  const many = Array.from({ length: 1501 }, (_, i) => ({ ...CANDLE, volume: String(i) }));
  const f = fixture({ "MarketDataService/GetCandles": { candles: many } });
  const result = await f.service.getCandles({
    instrumentId: CARD.uid,
    from: "2026-11-01",
    to: "2026-12-04",
    interval: "day",
  });
  assert.deepEqual(f.calls[0].body, {
    instrumentId: CARD.uid,
    from: "2026-11-01T00:00:00.000Z",
    to: "2026-12-04T00:00:00.000Z",
    interval: "CANDLE_INTERVAL_DAY",
  });
  assert.equal(result.truncated, true);
  assert.equal(result.total, 1501);
  assert.equal(result.candles.length, 1500);
  assert.equal(result.candles[0].volume, "1");
  assert.equal(result.candles[0].close, 305.123456789);
  assert.equal(result.candles[0].time, "2026-12-03T10:00:00+03:00");
});

test("schedules retain actual dates/trading flags and do not accept unsupported from/to parameters", async () => {
  const f = fixture();
  const result = await f.service.getTradingSchedules({ exchange: "MOEX" });
  assert.equal(result[0].days[0].startTime, "2026-12-04T06:50:00+03:00");
  assert.equal(result[0].days[1].isTradingDay, false);
  assert.equal(result[0].days[1].startTime, "");
  await assert.rejects(f.service.getTradingSchedules({ exchange: "MOEX", from: "2026-12-01" }));
});

test("fundamentals use asset identifiers and retain the external server's zero/missing sentinel", async () => {
  const f = fixture();
  const result = await f.service.getAssetFundamentals({ assetUids: [CARD.assetUid] });
  assert.deepEqual(f.calls[0].body, { assets: [CARD.assetUid] });
  assert.equal(result[0].assetUid, CARD.assetUid);
  assert.equal(result[0].marketCapitalization, 12345.5);
  assert.equal(result[0].peRatioTtm, null);
  assert.equal(result[0].roe, null);
});

test("dividends and forecast Quotation/MoneyValue values retain external payload shapes", async () => {
  const f = fixture();
  const dividend = (await f.service.getDividends({ instrumentId: CARD.uid }))[0];
  assert.equal(dividend.dividendNet, 34.123);
  assert.equal(dividend.yieldPercent, 11.2);
  assert.equal(dividend.currency, "rub");
  assert.equal(dividend.recordDate, "2026-07-20T03:00:00+03:00");
  assert.equal(dividend.declaredDate, "");
  const forecasts = await f.service.getForecasts({ instrumentId: CARD.uid });
  assert.equal(forecasts.consensus.consensusPrice, 360);
  assert.equal(forecasts.consensus.recommendation, "BUY");
  assert.equal(forecasts.targets[0].targetPrice, 320);
  assert.equal(forecasts.targets[0].recommendation, "HOLD");
});

test("malformed API quotations, mismatch cards and cancellation are explicit failures", async () => {
  const bad = fixture({
    "MarketDataService/GetLastPrices": {
      lastPrices: [{ instrumentUid: CARD.uid, price: Q("9007199254740993") }],
    },
  });
  await assert.rejects(bad.service.getLastPrices({ instrumentIds: [CARD.uid] }), /quotation/);
  await assert.rejects(
    fixture({
      "InstrumentsService/GetInstrumentBy": { instrument: { ...CARD, uid: "other" } },
    }).service.getInstrument({ instrumentId: CARD.uid }),
    /UID/,
  );
  const f = fixture();
  await assert.rejects(f.service.findInstrument({ query: "SBER" }, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.equal(f.calls.length, 0);
});

test("official SDK transport discovers eight read-only tools and serves existing adapters/research", async (t) => {
  const f = fixture();
  const server = createBuiltinTinvestServer({ token: TOKEN, postJson: f.postJson, now: () => NOW });
  const client = new Client({ name: "builtin-tinvest-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 8);
  assert.ok(listed.tools.every((tool) => tool.annotations.readOnlyHint));
  assert.equal((await client.callTool({ name: "get_portfolio", arguments: {} })).isError, true);
  const caller = {
    call: async (_server, name, args, signal) =>
      client.callTool({ name, arguments: args }, undefined, { signal }),
  };
  const provider = tinvestProvider({ caller, server: "builtin-tinvest", now: () => NOW });
  const quote = await provider.capabilities.quotes.quote("MOEX:SBER");
  assert.equal(quote.price, 305.123456789);
  assert.equal(quote.instrument.currency, "RUB");
  const history = await provider.capabilities.priceHistory.daily("MOEX:SBER", {
    from: "2026-12-01",
    to: "2026-12-03",
  });
  assert.equal(history.bars[0].close, 305.123456789);
  const research = ruResearchTool({ caller, tinvestServer: "builtin-tinvest", now: () => NOW });
  const result = await research.run(
    { operation: "fundamentals", symbol: "MOEX:SBER" },
    { signal: new AbortController().signal },
  );
  assert.equal(result.payload.data.metrics.find((row) => row.field === "revenueTtm").value, 4567);
  const schedule = await research.run(
    { operation: "trading_schedules" },
    { signal: new AbortController().signal },
  );
  assert.equal(schedule.payload.data[0].days[0].is_trading_day, true);
  const write = await client.callTool({ name: "place_order", arguments: { instrumentId: CARD.uid } });
  assert.equal(write.isError, true);
});

test("opted-in portfolio tools scope reads to an accessible account and keep identifiers private", async (t) => {
  const accountId = "1000123456";
  const anotherId = "2000654321";
  const account = (id, type = "ACCOUNT_TYPE_TINKOFF") => ({
    id,
    type,
    name: "Private user-defined account name",
    status: "ACCOUNT_STATUS_OPEN",
  });
  const rows = [account(accountId), account(anotherId, "ACCOUNT_TYPE_TINKOFF_IIS")];
  let clock = NOW;
  let price = 305;
  const f = fixture({
    "UsersService/GetAccounts": () => ({
      accounts: [...rows, { ...account("closed"), status: "ACCOUNT_STATUS_CLOSED" }],
    }),
    "OperationsService/GetPortfolio": () => ({
      accountId,
      totalAmountPortfolio: { currency: "rub", ...Q("9007199254740993", 123000000) },
      totalAmountBonds: { currency: "rub", ...Q("4503599627370496") },
      totalAmountShares: { currency: "rub", ...Q(0) },
      totalAmountCurrencies: { currency: "usd", ...Q(12) },
      expectedYield: Q(0, -250000000),
      positions: Array.from({ length: 51 }, () => ({
        positionUid: "sensitive-position-id",
        instrumentUid: CARD.uid,
        ticker: "SBER",
        classCode: "TQBR",
        quantity: Q(3, 500000000),
        currentPrice: { currency: "rub", ...Q(price) },
      })),
    }),
  });
  const server = createBuiltinTinvestServer({
    token: TOKEN,
    postJson: f.postJson,
    portfolio: true,
    now: () => clock,
  });
  const client = new Client({ name: "portfolio-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const listed = (await client.listTools()).tools;
  assert.equal(listed.length, 10);
  assert.equal(f.calls.length, 0);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, result.content[0].text);
    const raw = result.content[0].text;
    for (const secret of [
      accountId,
      anotherId,
      TOKEN,
      "Private user-defined account name",
      "sensitive-position-id",
    ])
      assert.equal(raw.includes(secret), false);
    return JSON.parse(raw);
  };
  const choice = await call("get_portfolio", {});
  assert.equal(choice.status, "choose_account");
  assert.equal(choice.accounts.length, 2);
  assert.equal(choice.accounts[0].suffix, "3456");
  assert.equal(f.calls.length, 1);
  const { account: alias } = (await call("get_portfolio_accounts", {})).accounts[0];
  assert.equal(alias, choice.accounts[0].account);
  assert.equal(
    (await call("get_portfolio", { account: `acct_${"f".repeat(32)}` })).status,
    "unknown_account",
  );
  assert.ok(f.calls.every(({ method }) => method === "UsersService/GetAccounts"));
  const portfolio = await call("get_portfolio", { account: alias });
  assert.equal(portfolio.expected_yield_percent, "-0.25");
  assert.deepEqual(portfolio.totals.portfolio, { amount: "9007199254740993.123", currency: "RUB" });
  assert.equal(portfolio.positions[0].quantity_units, "3.5");
  assert.equal(portfolio.positions[0].ticker, "SBER");
  assert.equal(portfolio.positions[0].average_price, null);
  assert.equal(portfolio.next_offset, 50);
  assert.equal(portfolio.allocation_percent_rounded.bonds, 50);
  assert.equal(portfolio.allocation_percent_rounded.shares, 0);
  assert.equal(portfolio.allocation_percent_rounded.currencies, null);
  assert.equal(portfolio.allocation_percent_rounded.funds, null);
  assert.equal(portfolio.available_cash, null);
  const calc = calcTool();
  const figures = calc.input.parse({
    expression: "b / p * 100",
    values: { b: portfolio.category_values_rub_number.bonds, p: portfolio.portfolio_value_rub_number },
  });
  const calculated = (await calc.run(figures, { signal: new AbortController().signal })).payload.value;
  assert.ok(Math.abs(calculated - 50) < 1e-10);
  assert.deepEqual(f.calls.at(-1).body, { accountId, currency: "RUB" });
  price = 306;
  clock = new Date(NOW.getTime() + 1000);
  const callsBeforePage = f.calls.length;
  const next = await call("get_portfolio", {
    account: alias,
    snapshot: portfolio.snapshot,
    offset: portfolio.next_offset,
  });
  assert.equal(next.positions.length, 1);
  assert.equal(next.next_offset, null);
  assert.equal(next.retrieved_at, portfolio.retrieved_at);
  assert.equal(next.positions[0].current_price.amount, "305");
  const wrong = await call("get_portfolio", {
    account: choice.accounts[1].account,
    snapshot: portfolio.snapshot,
    offset: portfolio.next_offset,
  });
  assert.equal(wrong.status, "snapshot_unavailable");
  assert.equal(f.calls.length, callsBeforePage);
  const fresh = await call("get_portfolio", { account: alias });
  assert.notEqual(fresh.snapshot, portfolio.snapshot);
  assert.equal(fresh.positions[0].current_price.amount, "306");
  clock = new Date(NOW.getTime() + 5 * 60_000);
  assert.equal(
    (await call("get_portfolio", { snapshot: portfolio.snapshot, offset: 50 })).status,
    "snapshot_unavailable",
  );
  rows.splice(1, 1); // Once the token sees only one account, the optional alias is unnecessary.
  assert.equal((await call("get_portfolio", {})).status, "ok");
});

test("MCP failures redact the token and preserve authentication rejection classification", async (t) => {
  const f = fixture({
    "InstrumentsService/FindInstrument": new BuiltinTinvestError(
      "rejected",
      `Unauthenticated: rejected ${TOKEN}`,
      401,
    ),
  });
  const server = createBuiltinTinvestServer({ token: TOKEN, postJson: f.postJson });
  const client = new Client({ name: "redaction-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await Promise.all([client.connect(a), server.connect(b)]);
  const result = await client.callTool({ name: "find_instrument", arguments: { query: "SBER" } });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unauthenticated/);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test("omitted ProtoJSON repeated fields become SDK-compatible empty lists, while bad dates fail before REST", async () => {
  const f = fixture({
    "InstrumentsService/FindInstrument": {},
    "InstrumentsService/GetForecastBy": {},
  });
  assert.deepEqual(await f.service.findInstrument({ query: "NO-SUCH-TICKER" }), {
    total: 0,
    truncated: false,
    items: [],
  });
  assert.deepEqual(await f.service.getForecasts({ instrumentId: CARD.uid }), {
    consensus: null,
    targets: [],
  });
  const before = f.calls.length;
  await assert.rejects(
    f.service.getCandles({ instrumentId: CARD.uid, from: "2026-02-30", to: "2026-03-02" }),
    /actual ISO/,
  );
  await assert.rejects(f.service.getDividends({ instrumentId: CARD.uid, from: "12/01/2026" }), /actual ISO/);
  assert.equal(f.calls.length, before);
});
