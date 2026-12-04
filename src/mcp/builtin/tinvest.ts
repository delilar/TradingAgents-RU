// SPDX-License-Identifier: Apache-2.0
/** Built-in, read-only REST implementation of the market tool contracts consumed by our T-Invest
 * adapters. MCP JSON payloads follow human-turn/t-invest-mcp 0.2.1, cc6c64b2 src/tools/read.ts;
 * REST contracts: https://developer.tbank.ru/invest/api/ (FindInstrument, GetInstrumentBy,
 * GetLastPrices, GetCandles, TradingSchedules, GetAssetFundamentals, GetDividends, GetForecastBy).
 * Portfolio tools are opt-in. No orders, transfers or file export.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BuiltinTinvestError, type BuiltinTinvestPost, createBuiltinTinvestRest } from "./tinvest-http.js";
import { createTinvestPortfolio, portfolioInput } from "./tinvest-portfolio.js";

type Row = Record<string, unknown>;
export type BuiltinTinvestOptions = {
  token: string;
  postJson?: BuiltinTinvestPost;
  now?: () => Date;
  portfolio?: boolean;
};
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+$/);
const fromTo = { from: z.string().max(64).optional(), to: z.string().max(64).optional() };
const findInput = z.object({ query: z.string().trim().min(1).max(100) }).strict();
const instrumentInput = z.object({ instrumentId: id }).strict();
const priceInput = z.object({ instrumentIds: z.array(id).min(1).max(100) }).strict();
const candleInput = z
  .object({
    instrumentId: id,
    ...fromTo,
    interval: z.enum(["1min", "5min", "15min", "hour", "day", "week", "month"]).default("day"),
  })
  .strict();
const scheduleInput = z
  .object({
    exchange: z
      .string()
      .max(64)
      .regex(/^[A-Za-z0-9_.-]*$/)
      .optional(),
  })
  .strict();
const fundamentalInput = z.object({ assetUids: z.array(id).min(1).max(50) }).strict();
const dividendInput = z.object({ instrumentId: id, ...fromTo }).strict();
const INTERVALS = {
  "1min": "CANDLE_INTERVAL_1_MIN",
  "5min": "CANDLE_INTERVAL_5_MIN",
  "15min": "CANDLE_INTERVAL_15_MIN",
  hour: "CANDLE_INTERVAL_HOUR",
  day: "CANDLE_INTERVAL_DAY",
  week: "CANDLE_INTERVAL_WEEK",
  month: "CANDLE_INTERVAL_MONTH",
} as const;
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const FUNDAMENTALS = [
  "marketCapitalization",
  "highPriceLast52Weeks",
  "lowPriceLast52Weeks",
  "beta",
  "freeFloat",
  "peRatioTtm",
  "priceToSalesTtm",
  "priceToBookTtm",
  "priceToFreeCashFlowTtm",
  "evToEbitdaMrq",
  "netMarginMrq",
  "roe",
  "roa",
  "roic",
  "totalDebtToEquityMrq",
  "totalDebtToEbitdaMrq",
  "currentRatioMrq",
  "revenueTtm",
  "ebitdaTtm",
  "netIncomeTtm",
  "epsTtm",
  "freeCashFlowTtm",
  "dividendYieldDailyTtm",
  "dividendRateTtm",
  "dividendsPerShare",
  "forwardAnnualDividendYield",
  "sharesOutstanding",
];

export function createBuiltinTinvestService(options: BuiltinTinvestOptions) {
  const post = options.postJson ?? createBuiltinTinvestRest(options.token);
  const now = options.now ?? (() => new Date());
  const references = new Map<string, { value: Row; at: number }>();
  const ask = async (...args: Parameters<BuiltinTinvestPost>): Promise<Row> => {
    args[2]?.throwIfAborted();
    try {
      const raw = await post(...args);
      args[2]?.throwIfAborted();
      if (!isRow(raw)) throw malformed("REST response");
      if (typeof raw.code === "number" && raw.code !== 0) {
        const code = raw.code;
        throw new BuiltinTinvestError(
          code === 16 || code === 7
            ? "rejected"
            : code === 8
              ? "rate_limited"
              : code === 3
                ? "invalid"
                : "unavailable",
          code === 16 || code === 7
            ? "Unauthenticated: T-Invest rejected the token or its scope"
            : code === 8
              ? "Rate limit exceeded: T-Invest quota"
              : `T-Invest REST error code ${code}`,
        );
      }
      return raw;
    } catch (error) {
      if (args[2]?.aborted) throw error;
      if (error instanceof BuiltinTinvestError) throw error;
      const message = error instanceof Error ? error.message : "T-Invest request failed";
      throw new BuiltinTinvestError("unavailable", message.replaceAll(options.token, "***"));
    }
  };
  const getInstrument = async (
    input: z.input<typeof instrumentInput>,
    signal?: AbortSignal,
  ): Promise<Row> => {
    signal?.throwIfAborted();
    const { instrumentId } = instrumentInput.parse(input);
    const cached = references.get(instrumentId);
    if (cached && now().getTime() - cached.at < 60_000) return cached.value;
    const response = await ask(
      "InstrumentsService/GetInstrumentBy",
      { idType: "INSTRUMENT_ID_TYPE_UID", id: instrumentId },
      signal,
    );
    if (response.instrument === undefined || response.instrument === null) return { found: false };
    if (!isRow(response.instrument)) throw malformed("instrument card");
    const row = response.instrument;
    const value = {
      uid: string(row.uid),
      assetUid: string(row.assetUid),
      ticker: string(row.ticker),
      name: string(row.name),
      classCode: string(row.classCode),
      isin: string(row.isin),
      currency: string(row.currency),
      lot: safeInteger(row.lot),
      exchange: string(row.exchange),
      instrumentType: string(row.instrumentType),
      tradingStatus: enumLabel(row.tradingStatus, "SECURITY_TRADING_STATUS_"),
      countryOfRisk: string(row.countryOfRisk),
      countryOfRiskName: string(row.countryOfRiskName),
    };
    if (value.uid !== instrumentId) throw malformed("instrument UID");
    references.set(instrumentId, { value, at: now().getTime() });
    return value;
  };
  const priceUnit = async (instrumentId: string, signal?: AbortSignal) => {
    const reference = await getInstrument({ instrumentId }, signal);
    if (reference.found === false) return undefined;
    return reference.instrumentType === "bond"
      ? "percent_of_nominal"
      : ["future", "futures"].includes(String(reference.instrumentType))
        ? "points"
        : "currency";
  };
  return {
    portfolio: options.portfolio === true ? createTinvestPortfolio(ask, now) : undefined,
    async findInstrument(input: z.input<typeof findInput>, signal?: AbortSignal) {
      const { query } = findInput.parse(input);
      const response = await ask(
        "InstrumentsService/FindInstrument",
        { query, apiTradeAvailableFlag: true },
        signal,
      );
      const rows = array(response.instruments, "instrument search");
      const items = rows.map((value) => {
        if (!isRow(value)) throw malformed("instrument search row");
        return {
          uid: string(value.uid),
          ticker: string(value.ticker),
          name: string(value.name),
          instrumentType: string(value.instrumentType),
          classCode: string(value.classCode),
        };
      });
      return { total: items.length, truncated: items.length > 30, items: items.slice(0, 30) };
    },
    getInstrument,
    async getLastPrices(input: z.input<typeof priceInput>, signal?: AbortSignal) {
      const { instrumentIds } = priceInput.parse(input);
      const response = await ask("MarketDataService/GetLastPrices", { instrumentId: instrumentIds }, signal);
      const prices = new Map(
        array(response.lastPrices, "last prices")
          .filter(isRow)
          .map((row) => [row.instrumentUid, row]),
      );
      const result: Row[] = [];
      for (const instrumentUid of instrumentIds) {
        const row = prices.get(instrumentUid);
        result.push(
          row
            ? {
                instrumentUid,
                found: true,
                price: quotation(row.price),
                priceUnit: await priceUnit(instrumentUid, signal),
                time: moscowTime(row.time),
              }
            : { instrumentUid, found: false },
        );
      }
      return result;
    },
    async getCandles(input: z.input<typeof candleInput>, signal?: AbortSignal) {
      const parsed = candleInput.parse(input);
      const from = dateOf(parsed.from, new Date(now().getTime() - 365 * 86_400_000));
      const to = dateOf(parsed.to, now());
      if (from >= to)
        throw new BuiltinTinvestError("invalid", "Invalid argument: 'from' must be before 'to'");
      const response = await ask(
        "MarketDataService/GetCandles",
        {
          instrumentId: parsed.instrumentId,
          from: from.toISOString(),
          to: to.toISOString(),
          interval: INTERVALS[parsed.interval],
        },
        signal,
      );
      const rows = array(response.candles, "candles");
      const mapped = rows.map((value) => {
        if (!isRow(value)) throw malformed("candle row");
        return {
          time: moscowTime(value.time),
          open: quotation(value.open),
          high: quotation(value.high),
          low: quotation(value.low),
          close: quotation(value.close),
          volume: typeof value.volume === "string" || typeof value.volume === "number" ? value.volume : 0,
        };
      });
      return {
        total: mapped.length,
        truncated: mapped.length > 1500,
        priceUnit: await priceUnit(parsed.instrumentId, signal),
        candles: mapped.slice(-1500),
      };
    },
    async getTradingSchedules(input: z.input<typeof scheduleInput>, signal?: AbortSignal) {
      const parsed = scheduleInput.parse(input);
      const from = now();
      const response = await ask(
        "InstrumentsService/TradingSchedules",
        {
          exchange: parsed.exchange ?? "",
          from: from.toISOString(),
          to: new Date(from.getTime() + 7 * 86_400_000).toISOString(),
        },
        signal,
      );
      return array(response.exchanges, "trading schedules").map((value) => {
        if (!isRow(value)) throw malformed("exchange schedule");
        return {
          exchange: string(value.exchange),
          days: array(value.days, "schedule days").map((day) => {
            if (!isRow(day)) throw malformed("schedule day");
            return {
              date: moscowTime(day.date).slice(0, 10),
              isTradingDay: day.isTradingDay === true,
              startTime: moscowTime(day.startTime),
              endTime: moscowTime(day.endTime),
            };
          }),
        };
      });
    },
    async getAssetFundamentals(input: z.input<typeof fundamentalInput>, signal?: AbortSignal) {
      const { assetUids } = fundamentalInput.parse(input);
      const response = await ask("InstrumentsService/GetAssetFundamentals", { assets: assetUids }, signal);
      return array(response.fundamentals, "fundamentals").map((row) => {
        if (!isRow(row)) throw malformed("fundamental row");
        return {
          assetUid: string(row.assetUid),
          currency: string(row.currency),
          ...Object.fromEntries(FUNDAMENTALS.map((field) => [field, finite(row[field]) || null])),
        };
      });
    },
    async getDividends(input: z.input<typeof dividendInput>, signal?: AbortSignal) {
      const parsed = dividendInput.parse(input);
      const from = dateOf(parsed.from, new Date(now().getTime() - 365 * 86_400_000));
      const to = dateOf(parsed.to, new Date(now().getTime() + 365 * 86_400_000));
      if (from >= to)
        throw new BuiltinTinvestError("invalid", "Invalid argument: 'from' must be before 'to'");
      const response = await ask(
        "InstrumentsService/GetDividends",
        { instrumentId: parsed.instrumentId, from: from.toISOString(), to: to.toISOString() },
        signal,
      );
      return array(response.dividends, "dividends").map((row) => {
        if (!isRow(row)) throw malformed("dividend row");
        return {
          dividendNet: quotation(row.dividendNet),
          currency: isRow(row.dividendNet) ? string(row.dividendNet.currency) || "rub" : "rub",
          yieldPercent: quotation(row.yieldValue),
          declaredDate: moscowTime(row.declaredDate),
          lastBuyDate: moscowTime(row.lastBuyDate),
          recordDate: moscowTime(row.recordDate),
          paymentDate: moscowTime(row.paymentDate),
          dividendType: string(row.dividendType),
          regularity: string(row.regularity),
        };
      });
    },
    async getForecasts(input: z.input<typeof instrumentInput>, signal?: AbortSignal) {
      const { instrumentId } = instrumentInput.parse(input);
      const response = await ask("InstrumentsService/GetForecastBy", { instrumentId }, signal);
      const target = (row: Row) => ({
        company: string(row.company),
        recommendation: enumLabel(row.recommendation, "RECOMMENDATION_"),
        currency: string(row.currency),
        currentPrice: quotation(row.currentPrice),
        targetPrice: quotation(row.targetPrice),
        priceChangeRel: quotation(row.priceChangeRel),
        recommendationDate: moscowTime(row.recommendationDate),
      });
      const consensus = isRow(response.consensus)
        ? {
            recommendation: enumLabel(response.consensus.recommendation, "RECOMMENDATION_"),
            currency: string(response.consensus.currency),
            currentPrice: quotation(response.consensus.currentPrice),
            consensusPrice: quotation(response.consensus.consensus),
            minTarget: quotation(response.consensus.minTarget),
            maxTarget: quotation(response.consensus.maxTarget),
            priceChangeRel: quotation(response.consensus.priceChangeRel),
          }
        : null;
      return {
        consensus,
        targets: array(response.targets, "forecast targets").map((row) => {
          if (!isRow(row)) throw malformed("forecast target");
          return target(row);
        }),
      };
    },
  };
}

export function createBuiltinTinvestServer(options: BuiltinTinvestOptions): McpServer {
  const service = createBuiltinTinvestService(options);
  const server = new McpServer({ name: "tradingagents-builtin-tinvest", version: "1.0.0" });
  const answer = async (run: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await run()) }] };
    } catch (error) {
      const message = (error instanceof Error ? error.message : "T-Invest request failed").replaceAll(
        options.token,
        "***",
      );
      return { isError: true, content: [{ type: "text" as const, text: `Error: ${message}` }] };
    }
  };
  server.registerTool(
    "find_instrument",
    {
      description: "Read-only instrument search; returns UIDs.",
      inputSchema: findInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.findInstrument(input, context.signal)),
  );
  server.registerTool(
    "get_instrument",
    {
      description: "Read-only instrument card including assetUid and lot/currency.",
      inputSchema: instrumentInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getInstrument(input, context.signal)),
  );
  server.registerTool(
    "get_last_prices",
    {
      description: "Read-only last prices by instrument UID, with quote units and Moscow times.",
      inputSchema: priceInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getLastPrices(input, context.signal)),
  );
  server.registerTool(
    "get_candles",
    {
      description: "Read-only OHLCV candles, inline newest 1500 maximum; source API range limits apply.",
      inputSchema: candleInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getCandles(input, context.signal)),
  );
  server.registerTool(
    "get_trading_schedules",
    {
      description:
        "Read-only venue trading schedules for the next seven days; no arbitrary date-range input.",
      inputSchema: scheduleInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getTradingSchedules(input, context.signal)),
  );
  server.registerTool(
    "get_asset_fundamentals",
    {
      description: "Read-only asset fundamental snapshots by assetUid (not instrumentUid).",
      inputSchema: fundamentalInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getAssetFundamentals(input, context.signal)),
  );
  server.registerTool(
    "get_dividends",
    {
      description: "Read-only dividend history and announcements.",
      inputSchema: dividendInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getDividends(input, context.signal)),
  );
  server.registerTool(
    "get_forecasts",
    {
      description: "Read-only analyst consensus and targets.",
      inputSchema: instrumentInput.shape,
      annotations: RO,
    },
    (input, context) => answer(() => service.getForecasts(input, context.signal)),
  );
  const portfolio = service.portfolio;
  if (portfolio) {
    server.registerTool(
      "get_portfolio_accounts",
      {
        description:
          "List active T-Invest accounts by temporary reference, type and masked suffix. Use only when the user asks about their own accounts or portfolio.",
        inputSchema: {},
        annotations: RO,
      },
      (_input, context) => answer(() => portfolio.getAccounts(context.signal)),
    );
    server.registerTool(
      "get_portfolio",
      {
        description:
          "Private T-Invest portfolio snapshot, only for a user request about their portfolio. Omit account for a single active account. For multiple accounts, ask which one to read and use the returned reference. Read more positions with snapshot and offset=next_offset. Use numeric RUB totals and allocation for calculations. Position prices have individual currencies and quantities are units.",
        inputSchema: portfolioInput.shape,
        annotations: RO,
      },
      (input, context) => answer(() => portfolio.getPortfolio(input, context.signal)),
    );
  }
  return server;
}

/** Wizard validation is a market-calendar read; it never inspects accounts or submits a trade. */
export async function validateBuiltinTinvestToken(
  token: string,
  options: { postJson?: BuiltinTinvestPost; signal?: AbortSignal; now?: () => Date } = {},
): Promise<void> {
  const service = createBuiltinTinvestService({
    token,
    ...(options.postJson ? { postJson: options.postJson } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  await service.getTradingSchedules({ exchange: "MOEX" }, options.signal);
}
export async function runBuiltinTinvestMcp(): Promise<void> {
  const token = process.env.TINKOFF_API_TOKEN?.trim() ?? "";
  const server = createBuiltinTinvestServer({
    token,
    portfolio: process.env.TRADINGAGENTS_TINVEST_PORTFOLIO === "1",
  });
  process.stdin.once("end", () => {
    void server.close();
  });
  await server.connect(new StdioServerTransport());
}

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function array(value: unknown, label: string): unknown[] {
  // ProtoJSON may omit an empty repeated field; the external generated SDK materializes it as [].
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw malformed(label);
  return value;
}
function malformed(label: string): BuiltinTinvestError {
  return new BuiltinTinvestError("unavailable", `T-Invest returned malformed ${label}`);
}
function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function finite(value: unknown): number | null {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[+-]?\d+(?:\.\d+)?$/.test(value)))
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function safeInteger(value: unknown): number {
  const number = finite(value);
  return number !== null && Number.isSafeInteger(number) ? number : 0;
}
function quotation(value: unknown): number {
  if (!isRow(value)) return 0;
  const units = finite(value.units) ?? 0;
  const nano = finite(value.nano) ?? 0;
  if (!Number.isSafeInteger(units) || !Number.isInteger(nano) || Math.abs(nano) >= 1_000_000_000)
    throw malformed("quotation units/nano");
  return Number((units + nano / 1_000_000_000).toFixed(9));
}
function enumLabel(value: unknown, prefix: string): string {
  const label = string(value);
  return label.startsWith(prefix) ? label.slice(prefix.length) : label;
}
function dateOf(value: string | undefined, fallback: Date): Date {
  if (value === undefined) return fallback;
  const day = value.slice(0, 10);
  const dayMs = Date.parse(`${day}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value) ||
    !Number.isFinite(dayMs) ||
    new Date(dayMs).toISOString().slice(0, 10) !== day
  )
    throw new BuiltinTinvestError("invalid", "Invalid date: expected an actual ISO 8601 calendar date");
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()))
    throw new BuiltinTinvestError("invalid", "Invalid date: expected ISO 8601");
  return parsed;
}
function moscowTime(value: unknown): string {
  if (typeof value !== "string" || !value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const wall = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  })
    .format(date)
    .replace(" ", "T");
  const offset = Math.round((Date.parse(`${wall}Z`) - date.getTime()) / 60_000);
  const sign = offset < 0 ? "-" : "+";
  return `${wall}${sign}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`;
}
