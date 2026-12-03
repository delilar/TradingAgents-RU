// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * T-Invest API as a provider, through the t-invest-mcp server (human-turn/t-invest-mcp v0.2.1, cc6c64b2):
 * quotes and daily price history only, for instruments keyed "MOEX:<TICKER>" (an index such as MOEX:IMOEX
 * among them). Every call goes through the MCP caller, so nothing here starts or talks to the server itself.
 *
 * Listings: the key's ticker is resolved to the server's instrument UID by `find_instrument` (the server does
 * not resolve tickers itself), a share on the TQBR board and an index on SNDX preferred; a bare ticker is a US
 * listing and another venue's key is another source's. Prices are as traded, in RUB for shares and funds; a
 * bond's are in percent of nominal and a future's in points, as the server says. The server writes times as
 * Moscow wall time with their offset, and they are read as such: a daily bar by its session's Moscow date, a
 * quote's time as a UTC instant. The session under way is never a bar.
 */

import { isRecord } from "../../../config/json.js";
import { addDays, errorText } from "../../../contracts/index.js";
import type { DailyBar, DailyBars, DataProvider, Instrument, Quote } from "../../../data/capabilities.js";
import { DataError } from "../../../data/errors.js";
import { parseInstrument } from "../../../data/instrument-key.js";
import type { McpCaller } from "../../../mcp/registry.js";

const NAME = "tinvest";

/** The boards a MOEX ticker is read on, in the order it is preferred: shares on TQBR, indices on SNDX. */
const BOARDS = ["TQBR", "SNDX"];

/** How the server quotes a price (read.ts priceUnit): in currency, in percent of a bond's nominal, in points. */
type Unit = "currency" | "percent_of_nominal" | "points";

/** What `find_instrument` says of one listing (read.ts L294-300). */
type Listing = { uid: string; ticker: string; name: string; classCode: string; instrumentType: string };

export function tinvestProvider(options: {
  caller: McpCaller;
  server?: string;
  now?: () => Date;
}): DataProvider {
  const server = options.server ?? "t-invest";
  const now = options.now ?? (() => new Date());

  /** One tool's answer as the JSON the server puts in its first text item (helpers.ts ok()). */
  const ask = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    let result: unknown;
    try {
      result = await options.caller.call(server, tool, args, signal);
    } catch (cause) {
      if (signal?.aborted) throw cause;
      throw new DataError("unavailable", `T-Invest could not be read (${errorText(cause)})`, {
        source: NAME,
      });
    }
    const text = textOf(result);
    if (isRecord(result) && result.isError === true) throw failed(text);
    try {
      return JSON.parse(text);
    } catch {
      throw new DataError("unavailable", `T-Invest's ${tool} answered in a form we do not read`, {
        source: NAME,
      });
    }
  };

  /** The server's UID of a MOEX ticker: its TQBR (or SNDX) listing, else its only one. */
  const listingOf = async (ticker: string, signal?: AbortSignal): Promise<Listing> => {
    const answer = record(await ask("find_instrument", { query: ticker }, signal));
    const listings = (Array.isArray(answer.items) ? answer.items : []).flatMap((item) => {
      const row = isRecord(item) ? item : {};
      if (row.ticker !== ticker || typeof row.uid !== "string") return [];
      return [
        {
          uid: row.uid,
          ticker,
          name: String(row.name ?? ticker),
          classCode: String(row.classCode ?? ""),
          instrumentType: String(row.instrumentType ?? ""),
        },
      ];
    });
    const preferred = listings.find((one) => BOARDS.includes(one.classCode));
    if (preferred) return preferred;
    const only = listings.length === 1 ? listings[0] : undefined;
    if (only) return only;
    if (listings.length === 0) {
      throw new DataError("no_data", `T-Invest has no instrument with ticker ${ticker}`, { source: NAME });
    }
    throw new DataError(
      "invalid",
      `T-Invest lists ${ticker} on several boards (${listings.map((one) => one.classCode).join(", ")}), and MOEX:${ticker} does not say which`,
      { source: NAME },
    );
  };

  const single = async (key: string, signal?: AbortSignal): Promise<Quote> => {
    const listing = await listingOf(moexTicker(key), signal);
    const answer = await ask("get_last_prices", { instrumentIds: [listing.uid] }, signal);
    const row = (Array.isArray(answer) ? answer : []).find(
      (one) => isRecord(one) && one.instrumentUid === listing.uid,
    );
    if (!isRecord(row) || row.found !== true) {
      throw new DataError("no_data", `T-Invest has no last price for ${key}`, { source: NAME });
    }
    const unit = unitOf(row.priceUnit);
    const time = typeof row.time === "string" ? row.time : "";
    return {
      instrument: instrumentOf(key, listing, unit),
      quote_kind: "last",
      price: priceOf(row.price),
      price_basis: basisOf(unit),
      price_time: instantOf(time),
      session_date: instantOf(time) === null ? null : time.slice(0, 10),
    };
  };

  const daily = async (
    key: string,
    window: { from: string; to: string },
    signal?: AbortSignal,
  ): Promise<DailyBars> => {
    const listing = await listingOf(moexTicker(key), signal);
    // `to` is inclusive on the server and a date is midnight UTC, three hours before the Moscow day starts.
    const answer = record(
      await ask(
        "get_candles",
        { instrumentId: listing.uid, from: window.from, to: addDays(window.to, 1), interval: "day" },
        signal,
      ),
    );
    const candles = Array.isArray(answer.candles) ? answer.candles : [];
    if (candles.length === 0) {
      throw new DataError(
        "no_data",
        `T-Invest has no candles for ${key} from ${window.from} to ${window.to}`,
        {
          source: NAME,
        },
      );
    }
    const unit = unitOf(answer.priceUnit);
    // shortcut: the session under way is not a bar until the Moscow day changes; upgrade: read
    // get_trading_schedules for the session's end.
    const today = moscowDate(now());
    const shown: DailyBar[] = [];
    let missing = 0;
    for (const raw of candles) {
      const row = isRecord(raw) ? raw : {};
      const date = typeof row.time === "string" ? row.time.slice(0, 10) : "";
      if (date < window.from || date > window.to || date === today) continue;
      const close = priceOf(row.close);
      if (close === null) {
        missing++;
        continue;
      }
      shown.push({
        date,
        open: priceOf(row.open),
        high: priceOf(row.high),
        low: priceOf(row.low),
        close,
        volume: volumeOf(row.volume),
        revision: "final",
      });
    }
    shown.sort((a, b) => a.date.localeCompare(b.date));
    const last = shown.at(-1);
    // T-Invest does not say when a bar is final; one with a later session after it is taken as final.
    if (last) last.revision = "provisional";
    const first = shown[0]?.date;
    const through = last?.date ?? null;
    // Inline, the server keeps the newest 1500 candles and says so (read.ts MAX_CANDLES).
    const truncated = answer.truncated === true;
    return {
      instrument: instrumentOf(key, listing, unit),
      price_basis: basisOf(unit),
      bars: shown,
      coverage: {
        from: first ?? null,
        through,
        // T-Invest does not say whether every session is accounted for; a cut-off answer is known incomplete.
        complete: truncated ? false : null,
        ...(truncated ? { complete_reason: "truncated" } : {}),
        missing_sessions: missing,
      },
      // Only a cut-off answer says there are older candles.
      earlier_end: truncated && first !== undefined ? addDays(first, -1) : null,
    };
  };

  return {
    name: NAME,
    capabilities: {
      quotes: {
        quote: (key, call) => single(key, call?.signal),
        // One by one: a listing that has no quote is said, and the rest stand.
        many: async (keys, call) => {
          const answers = await Promise.allSettled(keys.map((key) => single(key, call?.signal)));
          // None answered: the source's own failure is the answer, as for one quote.
          const first = answers[0];
          if (first?.status === "rejected" && answers.every((answer) => answer.status === "rejected")) {
            throw first.reason;
          }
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
        // Both listings from T-Invest, or neither.
        dailyPair: async ([first, second], window, call) => [
          await daily(first, window, call?.signal),
          await daily(second, window, call?.signal),
        ],
      },
    },
  } satisfies DataProvider;
}

/** The ticker a MOEX key names; anything else is another source's (a bare ticker is a US listing). */
function moexTicker(key: string): string {
  const { kind, id } = parseInstrument(key);
  const [mic, ticker] = id.includes(":") ? (id.split(":", 2) as [string, string]) : [undefined, id];
  if (kind !== "security" || mic !== "MOEX") {
    throw new DataError("unsupported", `T-Invest serves MOEX listings only (MOEX:<TICKER>), not ${key}`, {
      source: NAME,
    });
  }
  return ticker;
}

/** The text of a tool result's first content item, where the server puts its JSON (helpers.ts ok()). */
function textOf(result: unknown): string {
  const content = isRecord(result) ? result.content : undefined;
  const first = Array.isArray(content) ? content[0] : undefined;
  return isRecord(first) && first.type === "text" && typeof first.text === "string" ? first.text : "";
}

/** A tool's `isError` text (helpers.ts fail(): "Error: <message>", a gRPC hint appended) as a DataError. */
function failed(text: string): DataError {
  const message = text.replace(/^Error:\s*/, "");
  const kind = /invalid argument|must be before/i.test(message)
    ? "invalid"
    : /not found/i.test(message)
      ? "no_data"
      : /permission denied|unauthenticated/i.test(message)
        ? "rejected"
        : /rate limit/i.test(message)
          ? "rate_limited"
          : /TINKOFF_API_TOKEN is not set/i.test(message)
            ? "not_configured"
            : "unavailable";
  return new DataError(kind, `T-Invest: ${message}`, { source: NAME });
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new DataError("unavailable", "T-Invest answered in a form we do not read", { source: NAME });
  }
  return value;
}

/** A Moscow wall time with its offset ("2026-06-12T15:30:00+03:00", helpers.ts toMsk) as a UTC instant. */
function instantOf(msk: string): string | null {
  const ms = Date.parse(msk);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The Moscow calendar date of `instant`, the exchange's session date. */
function moscowDate(instant: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(instant);
}

function unitOf(value: unknown): Unit | null {
  return value === "currency" || value === "percent_of_nominal" || value === "points" ? value : null;
}

/** How the prices are quoted; "as traded" is what the application calls an unadjusted one. */
function basisOf(unit: Unit | null): string | null {
  return unit === "currency" ? "as traded" : unit;
}

/** A price as the server gives it (helpers.ts toNumber writes a missing one as 0): null when there is none. */
function priceOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function volumeOf(value: unknown): number | null {
  const volume = typeof value === "string" ? Number(value) : value;
  return typeof volume === "number" && Number.isFinite(volume) && volume > 0 ? volume : null;
}

function instrumentOf(key: string, listing: Listing, unit: Unit | null): Instrument {
  return {
    key,
    name: listing.name,
    // The server does not say the currency; a MOEX share or fund trades in RUB, nothing else here does.
    currency: unit === "currency" && ["share", "etf"].includes(listing.instrumentType) ? "RUB" : null,
    classification: { instrument_type: listing.instrumentType || null },
  };
}
