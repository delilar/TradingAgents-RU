// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { type PriceHistory, type Quote, type Quotes } from "../../data/capabilities.js";
import { DataError } from "../../data/errors.js";
import { parseInstrument } from "../../data/instrument-key.js";
import { toolName } from "../../mcp/registry.js";
import { type Tool, ToolRefusalError } from "../../tools/tool.js";
import { recordDataExposure } from "./data-exposure.js";

type Window = { from: string; to: string };
const day = z.iso.date();
const moscowDay = (instant: Date) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(instant);
const moveDay = (value: string, offset: number) =>
  new Date(Date.parse(value + "T00:00:00Z") + offset * 86_400_000).toISOString().slice(0, 10);

/** Exact explicit SECIDs share the existing archive key; opaque broker identifiers
 * or unverified ISIN aliases are conservatively registered as the global wildcard. */
function scopeOf(key: unknown): string {
  if (typeof key !== "string") return "*";
  const id = parseInstrument(key).id.replace(/^MOEX:/, "");
  return /^[A-Z][A-Z0-9_.-]{0,31}$/.test(id) && !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(id) ? id : "*";
}
function explicitMoex(key: string) {
  return parseInstrument(key).id.startsWith("MOEX:");
}
function boundedWindow(from: unknown, to: unknown): Window {
  const bounds = { from: day.parse(from), to: day.parse(to) };
  if (bounds.from > bounds.to) throw new ToolRefusalError("Historical observation range is reversed");
  return bounds;
}
function brokerDay(value: unknown, fallback: string) {
  if (value === undefined) return fallback;
  if (typeof value !== "string") throw new ToolRefusalError("Cannot verify historical observation date");
  if (day.safeParse(value).success) return value;
  const parsed = z.iso.datetime({ offset: true }).safeParse(value);
  if (!parsed.success) throw new ToolRefusalError("Cannot verify historical observation timestamp");
  return moscowDay(new Date(parsed.data));
}

/** The transaction records possible exposure BEFORE dispatch, including attempts
 * with uncertain completion. A concurrent authorization cannot race this check. */
async function observe(runs: string, instrument: string, window: Window, actor: string) {
  try {
    await recordDataExposure(runs, {
      campaign: "generic-moex-chat",
      actor,
      instrument,
      ...window,
      purpose: "DEVELOPMENT",
      evidence: "read-request-before-dispatch",
    });
  } catch {
    throw new DataError(
      "invalid",
      "Historical Russian-market observation is unavailable: sealed-period overlap or unverifiable exposure registry",
      { source: "research-exposure" },
    );
  }
}
function publishedDay(value: unknown): string | null {
  if (day.safeParse(value).success) return value as string;
  const timestamp = z.iso.datetime({ offset: true }).safeParse(value);
  return timestamp.success ? moscowDay(new Date(timestamp.data)) : null;
}
const currentWindow = (today: string) => boundedWindow(moveDay(today, -1), today);
async function recordQuoteDate(runs: string, symbol: string, quote: Quote, today: string, actor: string) {
  const observed = publishedDay(quote.price_time) ?? publishedDay(quote.session_date);
  // Never infer the session of an undated source close. A potentially stale
  // value without a timestamp requires conservative historical scope.
  await observe(
    runs,
    symbol,
    observed ? boundedWindow(observed, observed) : boundedWindow("1900-01-01", today),
    actor,
  );
  if (quote.range_52w)
    await observe(runs, symbol, boundedWindow(moveDay(observed ?? today, -366), observed ?? today), actor);
  if (isRecord(quote.previous_close)) {
    const previous =
      publishedDay(quote.previous_close.date) ?? publishedDay(quote.previous_close.session_date);
    if (previous) await observe(runs, symbol, boundedWindow(previous, previous), actor);
    else if (typeof quote.previous_close.value === "number")
      await observe(runs, symbol, boundedWindow("1900-01-01", observed ?? today), actor);
  }
}
/** Guard model-visible current observations by their actual source date, even if
 * a current request returns a much older last trade. */
export function guardRussianQuotes(quotes: Quotes, runs: string, now: () => Date): Quotes {
  return {
    ...quotes,
    async quote(key, call) {
      const today = moscowDay(now());
      if (explicitMoex(key)) await observe(runs, scopeOf(key), currentWindow(today), "quote-current");
      const result = await quotes.quote(key, call);
      if (explicitMoex(key)) await recordQuoteDate(runs, scopeOf(key), result.data, today, "quote-observed");
      return result;
    },
    async many(keys, call) {
      const today = moscowDay(now());
      for (const key of keys)
        if (explicitMoex(key)) await observe(runs, scopeOf(key), currentWindow(today), "quote-current");
      const result = await quotes.many(keys, call);
      for (const row of result.data.quotes)
        if (explicitMoex(row.instrument))
          await recordQuoteDate(runs, scopeOf(row.instrument), row.quote, today, "quote-observed");
      return result;
    },
  };
}

/** Wrap the normalized market capability, including settlement and paired history.
 * Foreign-market routing stays unchanged. */
export function guardRussianPriceHistory(history: PriceHistory, runs: string): PriceHistory {
  return {
    ...history,
    async daily(key, window, call) {
      if (explicitMoex(key))
        await observe(runs, scopeOf(key), boundedWindow(window.from, window.to), "price-history");
      return history.daily(key, window, call);
    },
    async dailyPair(keys, window, call) {
      for (const key of keys)
        if (explicitMoex(key))
          await observe(runs, scopeOf(key), boundedWindow(window.from, window.to), "price-history-pair");
      return history.dailyPair(keys, window, call);
    },
  };
}

/** Guard known direct historical tools from the agent registry. Unknown external
 * MCP schemas are not certified by this adapter. */
export function guardRussianHistoricalTool(
  tool: Tool,
  runs: string,
  now: () => Date,
  aliases: { market?: string | undefined; tinvest?: string | undefined; algopack?: string | undefined } = {},
): Tool {
  const matches = (names: (string | undefined)[], methods: string[]) =>
    names.some((name) => name && methods.some((method) => tool.name === toolName(name, method)));
  const market = matches(["market-mcp", aliases.market], ["get_candles", "get_payouts"]);
  const brokerCandles = matches(["t-invest", aliases.tinvest], ["get_candles"]);
  const brokerDividends = matches(["t-invest", aliases.tinvest], ["get_dividends"]);
  const marketQuote = matches(["moex-public", "market-mcp", aliases.market], ["get_quote"]);
  const brokerQuote = matches(["t-invest", aliases.tinvest], ["get_last_prices"]);
  const algopack = matches(
    ["moex-algopack", aliases.algopack],
    ["get_tradestats", "get_orderstats", "get_obstats", "get_futoi"],
  );
  if (
    tool.kind !== "data" ||
    (!["moex_public_get_candles", "ru_research", "ru_context"].includes(tool.name) &&
      !market &&
      !brokerCandles &&
      !brokerDividends &&
      !marketQuote &&
      !brokerQuote &&
      !algopack)
  )
    return tool;
  return {
    ...tool,
    async run(input, context) {
      if (!isRecord(input)) throw new ToolRefusalError("Cannot verify historical observation scope");
      const today = moscowDay(now());
      // Each internal provider defaults to a one-year history; pad defaults at
      // Moscow midnight so the internal provider clock cannot cross a sealed date.
      let bounds: Window | null = null;
      let symbol = "*";
      if (marketQuote || brokerQuote) {
        bounds = currentWindow(today);
        symbol = marketQuote ? scopeOf(input.ticker) : "*";
      } else if (tool.name === "moex_public_get_candles") {
        bounds = boundedWindow(input.date_from ?? moveDay(today, -366), input.date_to ?? moveDay(today, 1));
        symbol = scopeOf(input.ticker);
      } else if (market) {
        // External default/cursor semantics are not under this adapter's control.
        // An explicit window is required for these direct history requests.
        if (input.date_from === undefined || input.date_to === undefined)
          throw new ToolRefusalError("Specify date_from and date_to for the historical exposure check");
        bounds = boundedWindow(input.date_from, input.date_to);
        symbol = scopeOf(input.ticker);
      } else if (brokerCandles) {
        if (tool.name !== "t_invest_get_candles" && (input.from === undefined || input.to === undefined))
          throw new ToolRefusalError("Specify from and to for the historical exposure check");
        bounds = boundedWindow(
          brokerDay(input.from, moveDay(today, -366)),
          brokerDay(input.to, moveDay(today, 1)),
        );
      } else if (brokerDividends) {
        if (tool.name !== "t_invest_get_dividends" && (input.from === undefined || input.to === undefined))
          throw new ToolRefusalError("Specify from and to for the historical exposure check");
        bounds = boundedWindow(
          brokerDay(input.from, moveDay(today, -366)),
          brokerDay(input.to, moveDay(today, 366)),
        );
      } else if (tool.name === "ru_research" && input.operation === "dividends") {
        const raw = input.symbol;
        symbol = typeof raw === "string" && explicitMoex(raw) ? scopeOf(raw) : "*";
        if (
          aliases.market &&
          aliases.market !== "moex-public" &&
          (input.from === undefined || input.to === undefined)
        )
          throw new ToolRefusalError("Specify from and to for the historical exposure check");
        bounds = boundedWindow(input.from ?? moveDay(today, -366), input.to ?? moveDay(today, 366));
      } else if (tool.name === "ru_context" && input.operation === "microstructure") {
        symbol = scopeOf(input.ticker);
        bounds = boundedWindow(input.from, input.to);
      } else if (algopack) {
        symbol = scopeOf(input.ticker);
        bounds = boundedWindow(input.start, input.end);
      }
      if (bounds) {
        context.signal.throwIfAborted();
        await observe(runs, symbol, bounds, tool.name);
        context.signal.throwIfAborted();
      }
      const result = await tool.run(input, context);
      if (marketQuote || brokerQuote) {
        const payload = result.payload;
        const data = isRecord(payload) && payload.data !== undefined ? payload.data : payload;
        const rows = Array.isArray(data) ? data : [data];
        const times = rows.flatMap((row) =>
          isRecord(row) && row.found !== false
            ? [publishedDay(row.updated_at) ?? publishedDay(row.time)]
            : [],
        );
        if (!times.length || times.some((t) => !t))
          await observe(runs, symbol, boundedWindow("1900-01-01", today), tool.name);
        else for (const t of new Set(times)) await observe(runs, symbol, boundedWindow(t, t), tool.name);
      }
      return result;
    },
  };
}
