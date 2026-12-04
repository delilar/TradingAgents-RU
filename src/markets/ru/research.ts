// SPDX-License-Identifier: Apache-2.0
/**
 * Read-only Russian research via the policy-checked MCP caller. Verified schemas:
 * human-turn/t-invest-mcp cc6c64b2, src/tools/read.ts; konstantinmk/market-mcp
 * 8cd6954, tools/market.py, models.py, domain.py. No broker SDK or direct HTTP here.
 */
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { addDays, errorText } from "../../contracts/index.js";
import { DataError, type DataErrorKind } from "../../data/errors.js";
import { isInstrumentKey, parseInstrument } from "../../data/instrument-key.js";
import { defineTool, type Tool } from "../../tools/tool.js";
import { type RuResearchOptions, researchOperations, researchSources } from "./capabilities.js";
import { renderRuResearch } from "./presentation.js";

export type { RuResearchOptions } from "./capabilities.js";

type Row = Record<string, unknown>;
type Reply = { data: unknown; source: string; as_of: string | null; warnings: string[] };
type Instrument = {
  symbol: string;
  name: string | null;
  kind: string | null;
  currency: string | null;
  lot: number | null;
  identifiers: {
    secid: string;
    board: string | null;
    uid: string | null;
    asset_uid: string | null;
    isin: string | null;
    figi: string | null;
  };
};
const NEXT: ReadonlySet<DataErrorKind> = new Set([
  "not_configured",
  "unavailable",
  "unsupported",
  "rate_limited",
  "rejected",
  "quota",
]);

/** Always registerable: without MCP it reports a clear configuration requirement. */
export function ruResearchTool(options: RuResearchOptions = {}): Tool {
  const now = options.now ?? (() => new Date());
  const operations = researchOperations(options);
  const ask = async (
    server: string,
    tool: string,
    args: Row,
    signal: AbortSignal,
    market = false,
  ): Promise<Reply> => {
    signal.throwIfAborted();
    if (!options.caller)
      throw new DataError("not_configured", "Russian research needs a configured MCP server", {
        source: "ru_research",
      });
    let raw: unknown;
    try {
      raw = await options.caller.call(server, tool, args, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof DataError) throw error;
      throw new DataError("unavailable", `MCP ${server}/${tool}: ${errorText(error)}`, {
        source: `mcp:${server}/${tool}`,
      });
    }
    signal.throwIfAborted();
    if (!isRecord(raw)) throw malformed(server, tool);
    const text = Array.isArray(raw.content)
      ? raw.content
          .filter(isRecord)
          .filter((one) => one.type === "text" && typeof one.text === "string")
          .map((one) => one.text)
          .join("\n")
      : "";
    if (raw.isError === true) throw sourceError(text, `mcp:${server}/${tool}`);
    let payload: unknown = raw.structuredContent;
    if (payload === undefined) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw malformed(server, tool);
      }
    }
    if (!market)
      return {
        data: payload,
        source: `mcp:${server}/${tool}`,
        as_of: null,
        warnings: [
          "The server does not state this dataset's observation time; retrieved_at is not a market or reporting date.",
        ],
      };
    if (!isRecord(payload)) throw malformed(server, tool);
    if (isRecord(payload.error)) throw domainError(payload.error, `mcp:${server}/${tool}`);
    if (!("data" in payload) || !["moex", "tinvest"].includes(String(payload.source)))
      throw malformed(server, tool);
    return {
      data: payload.data,
      source: `mcp:${server}/${tool} (${payload.source})`,
      as_of: instant(payload.as_of),
      warnings: [
        "Market MCP as_of is the server cache retrieval time, not a filing publication date.",
        ...(payload.stale === true ? ["The source marks this response stale or delayed."] : []),
      ],
    };
  };
  const resolve = async (
    symbol: string,
    server: string,
    signal: AbortSignal,
    market: boolean,
  ): Promise<{ instrument: Instrument; card: Row; reply: Reply }> => {
    const ticker = tickerOf(symbol);
    const found = await ask(
      server,
      "find_instrument",
      { query: ticker, ...(market ? { limit: 50 } : {}) },
      signal,
      market,
    );
    const items = market ? found.data : isRecord(found.data) ? found.data.items : undefined;
    if (!Array.isArray(items)) throw malformed(server, "find_instrument");
    const matches = items
      .filter(isRecord)
      .filter((row) => row.ticker === ticker || (market && row.secid === ticker));
    const preferred = ["TQBR", "SNDX"].flatMap((board) =>
      matches.filter((row) => (market ? row.board : row.classCode) === board),
    );
    const chosen = preferred[0] ?? (matches.length === 1 ? matches[0] : undefined);
    if (!chosen) {
      if (!matches.length)
        throw new DataError(
          isRecord(found.data) && found.data.truncated === true
            ? "unavailable"
            : market
              ? "no_data"
              : "unsupported",
          `${server} did not resolve exact MOEX ticker ${ticker}`,
          { source: found.source },
        );
      throw new DataError(
        "invalid",
        `${ticker} is ambiguous across boards; an explicit primary listing is required`,
        { source: found.source },
      );
    }
    let reply = found;
    let card = chosen;
    if (!market) {
      if (!textOf(chosen.uid)) throw malformed(server, "find_instrument UID");
      reply = await ask(server, "get_instrument", { instrumentId: chosen.uid }, signal);
      if (!isRecord(reply.data) || reply.data.uid !== chosen.uid || reply.data.ticker !== ticker)
        throw malformed(server, "get_instrument");
      card = reply.data;
    }
    return {
      instrument: {
        symbol,
        name: textOf(card.name),
        kind: textOf(market ? card.kind : card.instrumentType),
        currency: currency(card.currency),
        lot: positiveInteger(card.lot),
        identifiers: {
          secid: ticker,
          board: textOf(market ? card.board : card.classCode),
          uid: textOf(market ? card.instrument_uid : card.uid),
          asset_uid: market ? null : textOf(card.assetUid),
          isin: textOf(card.isin),
          figi: textOf(card.figi),
        },
      },
      card,
      reply,
    };
  };
  return defineTool({
    name: "ru_research",
    kind: "data",
    parallelSafe: true,
    description: `Read-only research for explicit MOEX listings. Available operations for currently ready and allowed sources: ${operations.join(", ") || "none"}. Unlisted operations have no available source and must not be retried through absent servers. Sources, retrieval time and missing IFRS/RAS basis are explicit. Public MOEX alone supplies instrument cards, not future trading schedules, fundamentals or corporate news.`,
    input: z.object({
      operation: z.enum(operations),
      symbol: z
        .string()
        .optional()
        .describe("Explicit MOEX:SBER or security:MOEX:SBER; required except for trading_schedules/news"),
      from: z
        .string()
        .optional()
        .describe(
          "Dividends or available trading_schedules: inclusive YYYY-MM-DD; schedules only filter actual source coverage",
        ),
      to: z
        .string()
        .optional()
        .describe(
          "Dividends or available trading_schedules: inclusive YYYY-MM-DD; uncovered future dates stay unknown",
        ),
    }),
    output: z.record(z.string(), z.unknown()),
    async run(input, context) {
      const { operation, symbol, from, to } = input;
      if (!operations.includes(operation))
        throw new DataError(
          "unsupported",
          `${operation} is unavailable from the currently connected and allowed MCP sources`,
          { source: "ru_research" },
        );
      if (symbol) tickerOf(symbol);
      if ((from && !calendarDate(from)) || (to && !calendarDate(to)) || (from && to && from > to))
        throw new DataError("invalid", "Date bounds must be valid ISO dates with from <= to", {
          source: "ru_research",
        });
      if ((from || to) && operation !== "dividends" && operation !== "trading_schedules")
        throw new DataError("invalid", "from/to are supported for dividends and trading_schedules only", {
          source: "ru_research",
        });
      if (operation !== "trading_schedules" && operation !== "news" && !symbol)
        throw new DataError("invalid", `${operation} requires an explicit MOEX symbol`, {
          source: "ru_research",
        });
      if (operation === "news") {
        const warnings = [
          "No verified Russian corporate-news or disclosure provider is configured by this tool. Absence of coverage does not mean absence of events; obtain issuer/regulator disclosures through a verified source.",
        ];
        return {
          payload: {
            operation,
            symbol: symbol ?? null,
            supported: false,
            status: "unsupported",
            source: "ru_research",
            as_of: null,
            retrieved_at: now().toISOString(),
            instrument: null,
            currency: null,
            units: {},
            accounting_standard: null,
            period_end: null,
            data: null,
            warnings,
          },
          provenance: { source: "ru_research", notes: warnings },
        };
      }
      const servers = researchSources(options, operation);
      if (!options.caller || !servers.length)
        throw new DataError(
          "not_configured",
          `${operation} needs a configured ${operation === "instrument" || operation === "dividends" ? "T-Invest or Market" : "T-Invest"} MCP server; no alternative data is invented`,
          { source: "ru_research" },
        );
      const failed: string[] = [];
      for (const [index, server] of servers.entries()) {
        try {
          let instrument: Instrument | null = null;
          let reply: Reply;
          let data: unknown;
          let units: Row = {};
          let coverage: Row | undefined;
          const warnings: string[] = [];
          if (operation === "trading_schedules") {
            reply = await ask(server.name, "get_trading_schedules", { exchange: "MOEX" }, context.signal);
            if (!Array.isArray(reply.data)) throw malformed(server.name, "get_trading_schedules");
            data = reply.data.map((value) => {
              if (!isRecord(value) || !Array.isArray(value.days))
                throw malformed(server.name, "schedule days");
              return {
                exchange: textOf(value.exchange),
                days: value.days.map((day) => {
                  if (!isRecord(day)) throw malformed(server.name, "schedule day");
                  return {
                    date: calendarDate(String(day.date)) ? day.date : null,
                    is_trading_day: typeof day.isTradingDay === "boolean" ? day.isTradingDay : null,
                    start_time: instant(day.startTime),
                    end_time: instant(day.endTime),
                  };
                }),
              };
            });
            const schedule = data as { days: { date: string | null }[] }[];
            const dates = [
              ...new Set(
                schedule.flatMap((exchange) => exchange.days.flatMap((day) => (day.date ? [day.date] : []))),
              ),
            ].sort();
            const inRange = dates.filter((date) => (!from || date >= from) && (!to || date <= to));
            const requestedDays = from && to ? (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 : null;
            coverage = {
              requested_from: from ?? null,
              requested_to: to ?? null,
              source_from: dates[0] ?? null,
              source_to: dates.at(-1) ?? null,
              requested_range_covered: requestedDays === null ? null : inRange.length === requestedDays,
            };
            data = schedule.map((exchange) => ({
              ...exchange,
              days: exchange.days.filter(
                (day) =>
                  (!from && !to) ||
                  (day.date !== null && (!from || day.date >= from) && (!to || day.date <= to)),
              ),
            }));
            warnings.push(
              "T-Invest MCP supplies its own next-seven-day window. from/to filter returned days only; missing requested dates remain unknown, never assumed to be holidays. A venue schedule does not establish a particular security's trading/short-sale eligibility.",
              ...(coverage.requested_range_covered === false
                ? ["The source does not cover every requested date; this is a partial schedule."]
                : []),
            );
            units = { times: "UTC instants; source Moscow offsets preserved in conversion" };
          } else {
            const resolved = await resolve(symbol as string, server.name, context.signal, server.market);
            instrument = resolved.instrument;
            reply = resolved.reply;
            const uid = instrument.identifiers.uid;
            if (operation === "instrument") {
              data = {
                trading_status: textOf(resolved.card.tradingStatus),
                country: textOf(resolved.card.countryOfRisk),
                short_eligible: null,
                buy_available: null,
                sell_available: null,
              };
              warnings.push(
                "The verified tool schemas do not expose security-level short eligibility or trade-availability flags; these remain unknown.",
              );
              units = { lot: "securities per exchange lot" };
            } else if (operation === "fundamentals") {
              const asset = instrument.identifiers.asset_uid;
              if (!asset)
                throw new DataError(
                  "unsupported",
                  "The instrument card supplies no assetUid required by get_asset_fundamentals",
                  { source: reply.source },
                );
              reply = await ask(
                server.name,
                "get_asset_fundamentals",
                { assetUids: [asset] },
                context.signal,
              );
              if (!Array.isArray(reply.data)) throw malformed(server.name, "get_asset_fundamentals");
              const row = reply.data.find((value) => isRecord(value) && value.assetUid === asset);
              if (!isRecord(row))
                throw new DataError("no_data", "T-Invest has no fundamental snapshot for this asset", {
                  source: reply.source,
                });
              data = {
                metrics: FUNDAMENTAL_FIELDS.map((field) => ({
                  field,
                  value: numberOf(row[field]),
                  period: /Ttm$/.test(field) ? "TTM" : /Mrq$/.test(field) ? "MRQ" : null,
                  currency: currency(row.currency),
                  unit: null,
                  accounting_standard: null,
                  period_end: null,
                })),
              };
              units = { metrics: null, currency: currency(row.currency), scale: null };
              warnings.push(
                "This is a provider snapshot, not filed financial statements. IFRS/МСФО versus RAS/РСБУ, period ends, publication dates and monetary/percentage scales are not exposed; do not merge periods, rescale values, or label the snapshot IFRS/RAS without issuer evidence.",
                "The upstream server maps zero/missing fundamental indicators to null; missing values do not establish a true zero.",
              );
            } else if (operation === "dividends") {
              reply = await ask(
                server.name,
                server.market ? "get_payouts" : "get_dividends",
                {
                  ...(server.market
                    ? {
                        ticker: instrument.identifiers.secid,
                        ...(instrument.identifiers.board ? { board: instrument.identifiers.board } : {}),
                        ...(from ? { date_from: from } : {}),
                        ...(to ? { date_to: to } : {}),
                      }
                    : {
                        instrumentId: uid,
                        ...(from ? { from: boundaryOf(from) } : {}),
                        ...(to
                          ? { to: new Date(Date.parse(boundaryOf(addDays(to, 1))) - 1).toISOString() }
                          : {}),
                      }),
                },
                context.signal,
                server.market,
              );
              const rows = server.market && isRecord(reply.data) ? reply.data.items : reply.data;
              if (
                server.market &&
                isRecord(reply.data) &&
                (reply.data.ticker !== instrument.identifiers.secid || reply.data.type !== "dividends")
              )
                throw new DataError(
                  "unsupported",
                  "Market MCP returned a different ticker or coupon data, not equity dividends",
                  { source: reply.source },
                );
              if (!Array.isArray(rows)) throw malformed(server.name, "dividends");
              data = {
                items: rows.map((row) => {
                  if (!isRecord(row)) throw malformed(server.name, "dividend item");
                  return {
                    amount_per_security: positive(row[server.market ? "amount" : "dividendNet"]),
                    currency: currency(row.currency),
                    yield_percent: positive(row[server.market ? "yield_pct" : "yieldPercent"]),
                    declared_at: dateValue(row[server.market ? "declared_date" : "declaredDate"]),
                    last_buy_date: dateValue(row[server.market ? "last_buy_date" : "lastBuyDate"]),
                    record_date: dateValue(row[server.market ? "record_date" : "recordDate"]),
                    payment_date: dateValue(row[server.market ? "payment_date" : "paymentDate"]),
                    type: textOf(row[server.market ? "type" : "dividendType"]),
                    regularity: textOf(row.regularity),
                  };
                }),
              };
              units = { amount_per_security: "row currency per security", yield_percent: "percent" };
              warnings.push(
                "A listed payout is not proof of shareholder approval or payment; verify the issuer disclosure, record date and payment status. Taxes and portfolio eligibility are not modeled.",
                ...(server.market
                  ? []
                  : [
                      "T-Invest MCP substitutes zero for absent dividend amounts/yields and defaults absent currency to rub; nonpositive amounts/yields are shown as null and currency should be checked against issuer disclosure.",
                    ]),
              );
            } else {
              reply = await ask(server.name, "get_forecasts", { instrumentId: uid }, context.signal);
              if (!isRecord(reply.data) || !Array.isArray(reply.data.targets))
                throw malformed(server.name, "get_forecasts");
              const forecast = (row: unknown) =>
                isRecord(row)
                  ? {
                      company: textOf(row.company),
                      recommendation: textOf(row.recommendation),
                      currency: currency(row.currency),
                      current_price: positive(row.currentPrice),
                      target_price: positive(row.targetPrice ?? row.consensusPrice),
                      min_target: positive(row.minTarget),
                      max_target: positive(row.maxTarget),
                      price_change_rel: numberOf(row.priceChangeRel) || null,
                      recommendation_at: instant(row.recommendationDate),
                    }
                  : null;
              data = { consensus: forecast(reply.data.consensus), targets: reply.data.targets.map(forecast) };
              units = { prices: "row currency per security", price_change_rel: null };
              warnings.push(
                "Analyst targets are dated opinions, not guaranteed returns. Consensus as_of and the scale of price_change_rel are not supplied by the verified server; do not silently convert it to percent. Zero price fields and price_change_rel are ambiguous after the upstream server's missing-value conversion and are shown as null.",
              );
            }
          }
          const allWarnings = [
            ...reply.warnings,
            ...warnings,
            ...(failed.length ? [`Earlier configured sources failed: ${failed.join("; ")}`] : []),
          ];
          return {
            payload: {
              operation,
              symbol: symbol ?? null,
              supported: true,
              status: coverage?.requested_range_covered === false ? "partial" : "ok",
              source: reply.source,
              as_of: reply.as_of,
              retrieved_at: now().toISOString(),
              instrument,
              currency: instrument?.currency ?? null,
              units,
              accounting_standard: null,
              period_end: null,
              data,
              ...(coverage ? { coverage } : {}),
              warnings: allWarnings,
            },
            provenance: {
              source: reply.source,
              ...(symbol ? { subject: symbol } : {}),
              ...(reply.as_of ? { as_of: reply.as_of } : {}),
              notes: allWarnings,
              ...(failed.length ? { after: [...failed] } : {}),
            },
            summary: `${symbol ?? "MOEX"}: ${operation}`,
          };
        } catch (error) {
          if (
            context.signal.aborted ||
            !(error instanceof DataError) ||
            !NEXT.has(error.kind) ||
            index === servers.length - 1
          )
            throw error;
          failed.push(`${server.name}: ${error.message}`);
        }
      }
      throw new DataError("not_configured", "No research source is configured", { source: "ru_research" });
    },
    render: renderRuResearch,
  });
}

const FUNDAMENTAL_FIELDS = [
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
] as const;
function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function currency(value: unknown): string | null {
  return textOf(value)?.toUpperCase() ?? null;
}
function numberOf(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value))
  )
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function positive(value: unknown): number | null {
  const number = numberOf(value);
  return number !== null && number > 0 ? number : null;
}
function positiveInteger(value: unknown): number | null {
  const number = positive(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}
function calendarDate(value: string): boolean {
  const ms = Date.parse(`${value}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString().slice(0, 10) === value
  );
}
function instant(value: unknown): string | null {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}
function dateValue(value: unknown): string | null {
  if (typeof value !== "string" || value.startsWith("1970-01-01")) return null;
  return calendarDate(value) ? value : instant(value);
}
function tickerOf(symbol: string): string {
  const { kind, id } = parseInstrument(symbol);
  if (kind !== "security" || !id.startsWith("MOEX:"))
    throw new DataError("unsupported", `Use an explicit MOEX:<TICKER> listing, not ${symbol}`, {
      source: "ru_research",
    });
  if (!isInstrumentKey(symbol))
    throw new DataError("invalid", `Invalid instrument ${symbol}`, { source: "ru_research" });
  return id.slice(5);
}
function malformed(server: string, tool: string): DataError {
  return new DataError("unavailable", `${server}/${tool} returned an unreadable research result`, {
    source: `mcp:${server}/${tool}`,
  });
}
function sourceError(message: string, source: string): DataError {
  const kind: DataErrorKind = /permission.denied|unauthenticated/i.test(message)
    ? "rejected"
    : /rate.limit|resource.exhausted/i.test(message)
      ? "rate_limited"
      : /not.found/i.test(message)
        ? "no_data"
        : /invalid.argument|invalid.date|must.be.before/i.test(message)
          ? "invalid"
          : /token.*not.set/i.test(message)
            ? "not_configured"
            : "unavailable";
  return new DataError(kind, message || "MCP research tool failed", { source });
}
function domainError(error: Row, source: string): DataError {
  const kinds: Record<string, DataErrorKind> = {
    instrument_not_found: "no_data",
    ambiguous_instrument: "invalid",
    invalid_argument: "invalid",
    auth_failed: "rejected",
    token_required: "not_configured",
    rate_limited: "rate_limited",
    upstream_unavailable: "unavailable",
  };
  const code = String(error.code ?? "unknown");
  return new DataError(kinds[code] ?? "unavailable", String(error.message ?? code), { source, code });
}
function boundaryOf(date: string): string {
  const target = Date.parse(`${date}T00:00:00Z`);
  const formatter = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let instant = target;
  for (let i = 0; i < 3; i++)
    instant += target - Date.parse(`${formatter.format(new Date(instant)).replace(" ", "T")}Z`);
  return new Date(instant).toISOString();
}
