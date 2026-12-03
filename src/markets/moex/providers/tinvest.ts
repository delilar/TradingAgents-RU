// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * T-Invest API as a provider, through t-invest-mcp v0.2.1 (tag/npm commit ad279f0d;
 * later audit commit cc6c64b2 has identical runtime source):
 * quotes and daily price history only, for instruments keyed "MOEX:<TICKER>" that its catalogue covers.
 * A listing absent from that catalogue is unsupported so another Russian provider can be tried.
 * Every call goes through the MCP caller, so nothing here starts or talks to the server itself.
 *
 * Listings: the key's ticker is resolved to the server's instrument UID by `find_instrument` (the server does
 * not resolve tickers itself), a share on the TQBR board and an index on SNDX preferred; a bare ticker is a US
 * listing and another venue's key is another source's. Prices are as traded; currency and identifiers come
 * from the instrument card. A bond's prices are in percent of nominal and a future's in points. Times are
 * Moscow wall time with their offset, and they are read as such: a daily bar by its session's Moscow date, a
 * quote's time as a UTC instant. The session under way is never a bar.
 */

import { isRecord } from "../../../config/json.js";
import { addDays, errorText } from "../../../contracts/index.js";
import type { DailyBar, DailyBars, DataProvider, Instrument, Quote } from "../../../data/capabilities.js";
import { DataError } from "../../../data/errors.js";
import { isInstrumentKey, parseInstrument } from "../../../data/instrument-key.js";
import type { McpCaller } from "../../../mcp/registry.js";

const NAME = "tinvest";

/** The boards a MOEX ticker is read on, in the order it is preferred: shares on TQBR, indices on SNDX. */
const BOARDS = ["TQBR", "SNDX"];

/** How the server quotes a price (read.ts priceUnit): in currency, in percent of a bond's nominal, in points. */
type Unit = "currency" | "percent_of_nominal" | "points";

/** What `find_instrument` says of one listing (read.ts L294-300). */
type Listing = { uid: string; ticker: string; name: string; classCode: string; instrumentType: string };
type MoexInstrument = Instrument & {
  identifiers: { secid: string; uid: string; isin: string | null; board: string };
  lot: number | null;
  country: string | null;
};

export function tinvestProvider(options: {
  caller: McpCaller;
  server?: string;
  now?: () => Date;
}): DataProvider {
  const server = options.server ?? "t-invest";
  const now = options.now ?? (() => new Date());

  /** One tool's answer as the JSON the server puts in its first text item (helpers.ts ok()). */
  const ask = async (tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    signal?.throwIfAborted();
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
    if (!Array.isArray(answer.items)) throw malformed("instrument search");
    const listings = answer.items.flatMap((item) => {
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
    const preferred = BOARDS.flatMap((board) => listings.filter((one) => one.classCode === board))[0];
    if (preferred) return preferred;
    const only = listings.length === 1 ? listings[0] : undefined;
    if (only) return only;
    if (listings.length === 0) {
      if (answer.truncated === true)
        throw new DataError("unavailable", `T-Invest's truncated search did not resolve ${ticker}`, {
          source: NAME,
        });
      throw new DataError("unsupported", `T-Invest's catalogue does not cover ticker ${ticker}`, {
        source: NAME,
        code: "instrument_not_covered",
      });
    }
    throw new DataError(
      "invalid",
      `T-Invest lists ${ticker} on several boards (${listings.map((one) => one.classCode).join(", ")}), and MOEX:${ticker} does not say which`,
      { source: NAME },
    );
  };

  const metadataOf = async (key: string, listing: Listing, signal?: AbortSignal): Promise<MoexInstrument> => {
    const card = record(await ask("get_instrument", { instrumentId: listing.uid }, signal));
    if (card.uid !== listing.uid || card.ticker !== listing.ticker) throw malformed("instrument card");
    return {
      key,
      name: listing.name,
      venue: "MOEX",
      currency: typeof card.currency === "string" && card.currency ? card.currency.toUpperCase() : null,
      classification: { instrument_type: listing.instrumentType || null },
      identifiers: {
        secid: listing.ticker,
        uid: listing.uid,
        isin: typeof card.isin === "string" && card.isin ? card.isin : null,
        board: listing.classCode,
      },
      lot: typeof card.lot === "number" && Number.isSafeInteger(card.lot) && card.lot > 0 ? card.lot : null,
      country: typeof card.countryOfRisk === "string" && card.countryOfRisk ? card.countryOfRisk : null,
    };
  };

  const single = async (key: string, signal?: AbortSignal): Promise<Quote> => {
    const listing = await listingOf(moexTicker(key), signal);
    const answer = await ask("get_last_prices", { instrumentIds: [listing.uid] }, signal);
    if (!Array.isArray(answer)) throw malformed("last prices");
    const row = answer.find((one) => isRecord(one) && one.instrumentUid === listing.uid);
    if (!isRecord(row) || row.found !== true) {
      throw new DataError("no_data", `T-Invest has no last price for ${key}`, { source: NAME });
    }
    const unit = unitOf(row.priceUnit);
    const time = typeof row.time === "string" ? row.time : "";
    return {
      instrument: await metadataOf(key, listing, signal),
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
    if (!validDate(window.from) || !validDate(window.to) || window.from > window.to) {
      throw new DataError("invalid", "Daily history needs valid ISO dates with from <= to", { source: NAME });
    }
    const listing = await listingOf(moexTicker(key), signal);
    // Explicit Moscow-midnight instants include the whole first day; bare ISO dates mean midnight UTC.
    const answer = record(
      await ask(
        "get_candles",
        {
          instrumentId: listing.uid,
          from: moscowMidnight(window.from),
          to: moscowMidnight(addDays(window.to, 1)),
          interval: "day",
        },
        signal,
      ),
    );
    if (!Array.isArray(answer.candles)) throw malformed("candles");
    const candles = answer.candles;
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
      if (!validDate(date) || instantOf(String(row.time)) === null) {
        missing++;
        continue;
      }
      if (date < window.from || date > window.to || date >= today) continue;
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
      instrument: await metadataOf(key, listing, signal),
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
          call?.signal?.throwIfAborted();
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
  if (!isInstrumentKey(key) || !ticker)
    throw new DataError("invalid", `Invalid MOEX instrument key: ${key}`, { source: NAME });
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
  return typeof volume === "number" && Number.isFinite(volume) && volume >= 0 ? volume : null;
}

function malformed(part: string): DataError {
  return new DataError("unavailable", `T-Invest returned malformed ${part}`, { source: NAME });
}

function validDate(date: string): boolean {
  const parsed = new Date(`${date}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === date
  );
}

/** Midnight of a Moscow calendar day, including the historical UTC+4 offset. */
function moscowMidnight(date: string): string {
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
  for (let i = 0; i < 3; i++) {
    const wall = formatter.format(new Date(instant)).replace(" ", "T");
    instant += target - Date.parse(`${wall}Z`);
  }
  return new Date(instant).toISOString();
}
