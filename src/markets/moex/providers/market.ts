// SPDX-License-Identifier: Apache-2.0
/**
 * Normalized quotes and daily bars through konstantinmk/market-mcp, pinned at
 * 8cd695488b82c2fefef97dcf2cee96cabc2cabd4. See its tools/market.py (schemas), models.py
 * (Decimal strings and envelopes), app.py (structured errors), domain.py (quote units and paging).
 * https://github.com/konstantinmk/market-mcp/tree/8cd695488b82c2fefef97dcf2cee96cabc2cabd4/src/market_mcp
 * Every call goes through the application's policy-checked MCP caller; no direct market HTTP calls.
 */
import { isRecord } from "../../../config/json.js";
import { errorText } from "../../../contracts/index.js";
import type { DailyBar, DailyBars, DataProvider, Instrument, Quote } from "../../../data/capabilities.js";
import { DataError, type DataErrorKind } from "../../../data/errors.js";
import { isInstrumentKey, parseInstrument } from "../../../data/instrument-key.js";
import type { McpCaller } from "../../../mcp/registry.js";

const NAME = "market-mcp";
const PAGE_LIMIT = 50;
type Metadata = {
  source: string;
  as_of: string | null;
  retrieved_at: string;
  stale: boolean | null;
  delay_minutes?: number;
  volume_unit?: string;
  price_unit?: string;
  notice?: string;
};
type MarketInstrument = Instrument & {
  identifiers: {
    secid: string;
    board: string | null;
    uid: string | null;
    isin: string | null;
    figi: string | null;
  };
  lot: number | null;
};
type MarketQuote = Quote & { metadata: Metadata };
type MarketBars = DailyBars & { metadata: Metadata };
type Listing = {
  ticker: string;
  row: Record<string, unknown>;
  board: string | null;
  kind: string | null;
  lot: number | null;
};

export function marketProvider(options: {
  caller: McpCaller;
  server?: string;
  now?: () => Date;
}): DataProvider {
  const server = options.server ?? NAME;
  const now = options.now ?? (() => new Date());
  const ask = async (
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted();
    let raw: unknown;
    try {
      raw = await options.caller.call(server, tool, args, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new DataError("unavailable", `Market MCP could not be read: ${errorText(error)}`, {
        source: NAME,
      });
    }
    signal?.throwIfAborted();
    if (!isRecord(raw)) throw malformed(tool);
    const text = Array.isArray(raw.content)
      ? raw.content
          .filter(isRecord)
          .filter((item) => item.type === "text" && typeof item.text === "string")
          .map((item) => item.text)
          .join("\n")
      : "";
    if (raw.isError === true)
      throw new DataError("unavailable", `Market MCP ${tool}: ${text || "tool failed"}`, { source: NAME });
    let payload: unknown = raw.structuredContent;
    if (payload === undefined) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw malformed(tool);
      }
    }
    if (!isRecord(payload)) throw malformed(tool);
    if (isRecord(payload.error)) throw serverError(payload.error);
    if (!("data" in payload) || (payload.source !== "moex" && payload.source !== "tinvest"))
      throw malformed(tool);
    return payload;
  };
  const listingOf = async (key: string, signal?: AbortSignal): Promise<Listing> => {
    const ticker = tickerOf(key);
    const answer = await ask("find_instrument", { query: ticker, limit: 50 }, signal);
    if (!Array.isArray(answer.data)) throw malformed("instrument search");
    const candidates = answer.data
      .filter(isRecord)
      .filter(
        (row) =>
          String(row.ticker ?? "").toUpperCase() === ticker ||
          String(row.secid ?? "").toUpperCase() === ticker,
      );
    const preferred = ["TQBR", "SNDX"].flatMap((board) => candidates.filter((row) => row.board === board));
    const row = preferred[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
    if (!row) {
      if (!candidates.length)
        throw new DataError("no_data", `Market MCP has no exact instrument ${ticker}`, { source: NAME });
      throw new DataError(
        "invalid",
        `Market MCP lists ${ticker} on several boards; specify a supported primary listing`,
        {
          source: NAME,
          candidates: candidates.map((item) => ({
            symbol: `${ticker}:${String(item.board ?? "unknown")}`,
            name: String(item.name ?? ticker),
          })),
        },
      );
    }
    const resolvedTicker = textOf(row.ticker) ?? textOf(row.secid) ?? ticker;
    return {
      ticker: resolvedTicker,
      row,
      board: textOf(row.board),
      kind: textOf(row.kind),
      lot: positiveInteger(row.lot),
    };
  };
  const quote = async (key: string, signal?: AbortSignal): Promise<MarketQuote> => {
    const listing = await listingOf(key, signal);
    const answer = await ask("get_quote", queryOf(listing), signal);
    if (!isRecord(answer.data) || answer.data.ticker !== listing.ticker) throw malformed("quote");
    const row = answer.data;
    if (listing.board && row.board !== listing.board) throw malformed("quote board");
    const metadata = metadataOf(answer, now());
    const time = instantOf(row.updated_at);
    const price = decimal(row.price);
    return {
      instrument: instrumentOf(key, listing, row.currency),
      price,
      quote_kind: row.price_type === "close" ? "last_close" : textOf(row.price_type),
      price_basis:
        decimal(row.price_pct_of_face) !== null
          ? "dirty price including accrued interest"
          : listing.kind === "future" || listing.kind === "index"
            ? "points"
            : "as traded",
      price_time: time,
      session_date: time ? moscowDate(new Date(time)) : null,
      stale: typeof answer.stale === "boolean" ? answer.stale : null,
      market_state: textOf(row.trading_status),
      change_percent: decimal(row.change_day_pct),
      day: { volume: nonnegative(row.volume) },
      field_states: {
        market_data: { reason: metadataNote(metadata) },
        ...(price === null ? { price: { reason: "Market MCP did not supply a valid price" } } : {}),
        ...(time === null
          ? {
              price_time: {
                reason:
                  "Market MCP did not supply the quote's observation time; as_of is cache retrieval time",
              },
            }
          : {}),
      },
      metadata,
    };
  };
  const daily = async (
    key: string,
    window: { from: string; to: string },
    signal?: AbortSignal,
  ): Promise<MarketBars> => {
    tickerOf(key);
    if (!validDate(window.from) || !validDate(window.to) || window.from > window.to)
      throw new DataError("invalid", "Daily history needs valid ISO dates with from <= to", { source: NAME });
    const listing = await listingOf(key, signal);
    const today = moscowDate(now());
    const bars = new Map<string, DailyBar>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let missing = 0;
    let incomplete: string | undefined;
    let metadata: Metadata | undefined;
    for (let page = 0; page < PAGE_LIMIT; page++) {
      const answer = await ask(
        "get_candles",
        {
          ...queryOf(listing),
          interval: "day",
          date_from: window.from,
          date_to: window.to,
          ...(cursor ? { cursor } : {}),
        },
        signal,
      );
      if (!Array.isArray(answer.data) || answer.ticker !== listing.ticker || answer.interval !== "day")
        throw malformed("daily candles");
      if (listing.board && answer.board !== listing.board) throw malformed("candle board");
      const currentMetadata = metadataOf(answer, now());
      if (
        metadata &&
        (metadata.source !== currentMetadata.source ||
          metadata.volume_unit !== currentMetadata.volume_unit ||
          metadata.price_unit !== currentMetadata.price_unit)
      )
        throw malformed("inconsistent candle sources or units across pages");
      metadata ??= currentMetadata;
      for (const value of answer.data) {
        if (!isRecord(value) || !validDate(String(value.time))) {
          missing++;
          continue;
        }
        const date = String(value.time);
        if (date < window.from || date > window.to || date >= today) continue;
        if (value.complete !== true) {
          missing++;
          incomplete = "unfinished_sessions_omitted";
          continue;
        }
        const close = decimal(value.close);
        if (close === null) {
          missing++;
          incomplete = "invalid_candles_omitted";
          continue;
        }
        let volume = nonnegative(value.volume);
        let volumeReason: string | undefined;
        if (answer.volume_unit === "lots") {
          if (listing.lot !== null && volume !== null) volume *= listing.lot;
          else {
            volume = null;
            volumeReason = "Source volume is in lots and a verified lot size is unavailable";
          }
        } else if (answer.volume_unit !== "securities") {
          volume = null;
          volumeReason = "Source did not specify the volume unit";
        }
        if (volume !== null && !Number.isSafeInteger(volume)) {
          volume = null;
          volumeReason = "Volume is outside the safe integer range";
        }
        const bar: DailyBar = {
          date,
          open: decimal(value.open),
          high: decimal(value.high),
          low: decimal(value.low),
          close,
          volume,
          revision: "provisional",
          ...(volumeReason ? { field_states: { volume: { reason: volumeReason } } } : {}),
        };
        const previous = bars.get(date);
        if (previous && JSON.stringify(previous) !== JSON.stringify(bar))
          throw malformed(`conflicting candles for ${date}`);
        bars.set(date, bar);
      }
      const next = textOf(answer.next_cursor);
      if (!next) break;
      if (cursors.has(next)) throw malformed("repeating candle cursor");
      cursors.add(next);
      cursor = next;
      if (page === PAGE_LIMIT - 1) incomplete = "page_limit_reached";
    }
    const sorted = [...bars.values()].sort((a, b) => a.date.localeCompare(b.date));
    return {
      instrument: instrumentOf(key, listing),
      price_basis:
        metadata?.price_unit === "pct_of_face"
          ? "percent_of_nominal"
          : listing.kind === "future" || listing.kind === "index"
            ? "points"
            : "as traded",
      bars: sorted,
      coverage: {
        from: sorted[0]?.date ?? null,
        through: sorted.at(-1)?.date ?? null,
        complete: incomplete || missing ? false : null,
        ...(incomplete || missing ? { complete_reason: incomplete ?? "invalid_candles_omitted" } : {}),
        missing_sessions: missing,
      },
      // Pages go oldest -> newest. A stopped forward page is not an older-history continuation.
      earlier_end: null,
      metadata: metadata as Metadata,
    };
  };
  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: (key, call) => quote(key, call?.signal),
        many: async (keys, call) => {
          const answers = await Promise.allSettled(keys.map((key) => quote(key, call?.signal)));
          call?.signal?.throwIfAborted();
          return {
            quotes: answers.flatMap((answer, i) =>
              answer.status === "fulfilled" ? [{ instrument: keys[i] as string, quote: answer.value }] : [],
            ),
            errors: answers.flatMap((answer, i) =>
              answer.status === "rejected"
                ? [
                    {
                      instrument: keys[i] as string,
                      message: errorText(answer.reason),
                      ...(answer.reason instanceof DataError ? { kind: answer.reason.kind } : {}),
                    },
                  ]
                : [],
            ),
          };
        },
      },
      priceHistory: {
        daily: (key, window, call) => daily(key, window, call?.signal),
        dailyPair: async ([first, second], window, call) => [
          await daily(first, window, call?.signal),
          await daily(second, window, call?.signal),
        ],
      },
    },
  };
}

function tickerOf(key: string): string {
  const { kind, id } = parseInstrument(key);
  if ((kind !== "security" && kind !== "future") || !id.startsWith("MOEX:"))
    throw new DataError("unsupported", `Market MCP serves explicit MOEX:<TICKER> listings, not ${key}`, {
      source: NAME,
    });
  if (!isInstrumentKey(key))
    throw new DataError("invalid", `Invalid MOEX instrument key: ${key}`, { source: NAME });
  return id.slice(5);
}
function queryOf(listing: Listing): Record<string, unknown> {
  return { ticker: listing.ticker, ...(listing.board ? { board: listing.board } : {}) };
}
function instrumentOf(key: string, listing: Listing, currency?: unknown): MarketInstrument {
  return {
    key,
    name: textOf(listing.row.name),
    venue: "MOEX",
    currency: textOf(currency ?? listing.row.currency)?.toUpperCase() ?? null,
    classification: { instrument_type: listing.kind },
    identifiers: {
      secid: textOf(listing.row.secid) ?? listing.ticker,
      board: listing.board,
      uid: textOf(listing.row.instrument_uid),
      isin: textOf(listing.row.isin),
      figi: textOf(listing.row.figi),
    },
    lot: listing.lot,
  };
}
function metadataOf(answer: Record<string, unknown>, now: Date): Metadata {
  return {
    source: String(answer.source),
    as_of: instantOf(answer.as_of),
    retrieved_at: now.toISOString(),
    stale: typeof answer.stale === "boolean" ? answer.stale : null,
    ...(nonnegative(answer.delay_minutes) !== null
      ? { delay_minutes: nonnegative(answer.delay_minutes) as number }
      : {}),
    ...(textOf(answer.volume_unit) ? { volume_unit: String(answer.volume_unit) } : {}),
    ...(textOf(answer.price_unit) ? { price_unit: String(answer.price_unit) } : {}),
    ...(isRecord(answer.notice) && textOf(answer.notice.message)
      ? { notice: String(answer.notice.message) }
      : {}),
  };
}
function metadataNote(metadata: Metadata): string {
  return [
    `upstream ${metadata.source}`,
    metadata.as_of ? `server cache as_of ${metadata.as_of}` : "server as_of unavailable",
    `retrieved ${metadata.retrieved_at}`,
    ...(metadata.delay_minutes !== undefined ? [`delayed ${metadata.delay_minutes} minutes`] : []),
    ...(metadata.notice ? [metadata.notice] : []),
  ].join("; ");
}
function serverError(error: Record<string, unknown>): DataError {
  const code = String(error.code ?? "unknown");
  const kinds: Record<string, DataErrorKind> = {
    instrument_not_found: "no_data",
    ambiguous_instrument: "invalid",
    invalid_argument: "invalid",
    auth_failed: "rejected",
    token_required: "not_configured",
    portfolio_disabled: "not_configured",
    rate_limited: "rate_limited",
    upstream_unavailable: "unavailable",
    internal_error: "unavailable",
  };
  return new DataError(kinds[code] ?? "unavailable", `Market MCP: ${String(error.message ?? code)}`, {
    source: NAME,
    code,
    ...(typeof error.retriable === "boolean" ? { retry: error.retriable ? "later" : "never" } : {}),
  });
}
function malformed(part: string): DataError {
  return new DataError("unavailable", `Market MCP returned malformed ${part}`, { source: NAME });
}
function textOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function decimal(value: unknown): number | null {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))
  )
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}
function nonnegative(value: unknown): number | null {
  const number = decimal(value);
  return number !== null && number >= 0 ? number : null;
}
function positiveInteger(value: unknown): number | null {
  const number = decimal(value);
  return number !== null && Number.isSafeInteger(number) && number > 0 ? number : null;
}
function instantOf(value: unknown): string | null {
  if (typeof value !== "string" || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function validDate(date: string): boolean {
  const time = Date.parse(`${date}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(time) &&
    new Date(time).toISOString().slice(0, 10) === date
  );
}
function moscowDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(date);
}
