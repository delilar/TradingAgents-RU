// SPDX-License-Identifier: Apache-2.0
/**
 * Built-in read-only public MOEX MCP. Primary ISS schemas checked against:
 * https://iss.moex.com/iss/reference/
 * /iss/securities/{SECID}.json; /iss/engines/stock/markets/{shares|index}/boards/{BOARD}/securities/{SECID}.json;
 * /iss/history/engines/stock/markets/{shares|index}/boards/{BOARD}/securities/{SECID}.json.
 * No external Python runtime, credentials, order endpoints or filesystem data are used.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { getPublicIss, type PublicIssGet } from "./public-http.js";

type Row = Record<string, unknown>;
type Listing = {
  ticker: string;
  board: string;
  market: "shares" | "index";
  kind: "share" | "etf" | "index";
  name: string | null;
  currency: string | null;
  lot: number | null;
  isin: string | null;
};
export type PublicMoexOptions = { getJson?: PublicIssGet; now?: () => Date };
const BOARDS = ["TQBR", "TQTF", "TQIF", "TQTD", "TQTE", "SNDX"];
const ticker = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/);
const board = z.enum(BOARDS as [string, ...string[]]);
const date = z.string().refine(validDate, "A real YYYY-MM-DD calendar date");
const findInput = z.object({
  query: z.string().trim().min(1).max(100),
  limit: z.number().int().min(1).max(50).default(10),
});
const quoteInput = z.object({ ticker, board: board.optional() });
const candleInput = quoteInput.extend({
  interval: z.literal("day").default("day"),
  date_from: date.optional(),
  date_to: date.optional(),
  cursor: z.string().max(1024).optional(),
});
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
class IssError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retriable = false,
  ) {
    super(message);
  }
}

export function createPublicMoexService(options: PublicMoexOptions = {}) {
  const get = options.getJson ?? getPublicIss;
  const now = options.now ?? (() => new Date());
  const cache = new Map<string, { at: number; listing: Listing }>();
  const ask = async (
    path: string,
    parameters: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    try {
      const result = await get(path, parameters, signal);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof IssError) throw error;
      const status = record(error)?.status;
      throw new IssError(
        status === 429 ? "rate_limited" : "upstream_unavailable",
        error instanceof Error ? error.message : "MOEX ISS request failed",
        true,
      );
    }
  };
  const envelope = (data: unknown, extra: Row = {}) => ({
    data,
    source: "moex",
    as_of: now().toISOString(),
    retrieved_at: now().toISOString(),
    stale: true,
    delay_minutes: 15,
    ...extra,
  });
  const listingOf = async (key: string, selectedBoard?: string, signal?: AbortSignal): Promise<Listing> => {
    const secid = ticker.parse(key).toUpperCase();
    if (selectedBoard !== undefined) board.parse(selectedBoard);
    const cacheKey = `${secid}:${selectedBoard ?? ""}`;
    const existing = cache.get(cacheKey);
    if (existing && now().getTime() - existing.at < 300_000) return existing.listing;
    const raw = await ask(
      `/iss/securities/${encodeURIComponent(secid)}.json`,
      { "iss.only": "description,boards" },
      signal,
    );
    const descriptions = blocks(raw, "description");
    const description = Object.fromEntries(
      descriptions
        .filter((item) => typeof item.name === "string")
        .map((item) => [String(item.name), item.value]),
    );
    const all = blocks(raw, "boards");
    const supported = all.filter(
      (row) =>
        row.engine === "stock" &&
        ["shares", "index"].includes(String(row.market)) &&
        BOARDS.includes(String(row.boardid)) &&
        (!selectedBoard || row.boardid === selectedBoard),
    );
    if (!supported.length) {
      if (all.length)
        throw new IssError(
          "unsupported_instrument",
          `${secid}${selectedBoard ? `/${selectedBoard}` : ""}: built-in public feed supports stock shares/funds and SNDX indices only`,
        );
      throw new IssError("instrument_not_found", `MOEX ISS has no listing for ${secid}`);
    }
    supported.sort(
      (a, b) =>
        Number(b.is_primary === 1) - Number(a.is_primary === 1) ||
        Number(b.is_traded === 1) - Number(a.is_traded === 1) ||
        BOARDS.indexOf(String(a.boardid)) - BOARDS.indexOf(String(b.boardid)),
    );
    const chosen = supported[0] as Row;
    const market = chosen.market as "shares" | "index";
    const selected = String(chosen.boardid);
    const details = await ask(
      `/iss/engines/stock/markets/${market}/boards/${selected}/securities/${encodeURIComponent(secid)}.json`,
      { "iss.only": "securities" },
      signal,
    );
    const reference = blocks(details, "securities").find(
      (row) => upper(row.SECID) === secid && row.BOARDID === selected,
    );
    if (!reference)
      throw new IssError(
        "upstream_unavailable",
        `MOEX ISS reference row is missing for ${secid}/${selected}`,
        true,
      );
    const listing: Listing = {
      ticker: String(reference.SECID),
      board: selected,
      market,
      kind: market === "index" ? "index" : selected === "TQBR" ? "share" : "etf",
      name: text(reference.SECNAME ?? reference.NAME ?? description.NAME ?? reference.SHORTNAME),
      currency: currency(reference.CURRENCYID ?? chosen.currencyid),
      lot: positiveInteger(reference.LOTSIZE),
      isin: text(reference.ISIN ?? description.ISIN),
    };
    cache.set(cacheKey, { at: now().getTime(), listing });
    return listing;
  };
  const instrument = (listing: Listing) => ({
    ticker: listing.ticker,
    secid: listing.ticker,
    board: listing.board,
    kind: listing.kind,
    name: listing.name,
    currency: listing.currency,
    lot: listing.lot,
    isin: listing.isin,
    engine: "stock",
    market: listing.market,
  });
  return {
    async findInstrument(input: z.input<typeof findInput>, signal?: AbortSignal) {
      const parsed = findInput.parse(input);
      // Resolve exact SECIDs before broad text search (ISS may put similarly named bonds/indices first).
      if (ticker.safeParse(parsed.query).success) {
        try {
          return envelope([instrument(await listingOf(parsed.query, undefined, signal))], {
            stale: false,
            delay_minutes: null,
          });
        } catch (error) {
          if (!(error instanceof IssError) || error.code !== "instrument_not_found") throw error;
        }
      }
      const raw = await ask(
        "/iss/securities.json",
        { q: parsed.query, limit: "100", "iss.only": "securities" },
        signal,
      );
      const rows = blocks(raw, "securities").filter(
        (row) =>
          BOARDS.includes(String(row.primary_boardid)) &&
          ["stock_shares", "stock_dr", "stock_etf", "stock_ppif", "stock_index"].includes(String(row.group)),
      );
      rows.sort(
        (a, b) =>
          Number(upper(b.secid) === upper(parsed.query)) - Number(upper(a.secid) === upper(parsed.query)) ||
          Number(b.is_traded === 1) - Number(a.is_traded === 1),
      );
      return envelope(
        rows.slice(0, parsed.limit).map((row) => ({
          ticker: text(row.secid),
          secid: text(row.secid),
          board: text(row.primary_boardid),
          kind:
            row.group === "stock_index"
              ? "index"
              : ["stock_etf", "stock_ppif"].includes(String(row.group))
                ? "etf"
                : "share",
          name: text(row.name ?? row.shortname),
          isin: text(row.isin),
          currency: null,
          lot: null,
        })),
        { stale: false, delay_minutes: null, truncated: rows.length > parsed.limit },
      );
    },
    async getQuote(input: z.input<typeof quoteInput>, signal?: AbortSignal) {
      const parsed = quoteInput.parse(input);
      const listing = await listingOf(parsed.ticker, parsed.board, signal);
      const raw = await ask(
        `/iss/engines/stock/markets/${listing.market}/boards/${listing.board}/securities/${encodeURIComponent(listing.ticker)}.json`,
        { "iss.only": "securities,marketdata,dataversion" },
        signal,
      );
      const reference = blocks(raw, "securities").find(
        (row) => row.SECID === listing.ticker && row.BOARDID === listing.board,
      );
      const market = blocks(raw, "marketdata").find(
        (row) => row.SECID === listing.ticker && row.BOARDID === listing.board,
      );
      if (!reference || !market)
        throw new IssError(
          "upstream_unavailable",
          `MOEX ISS quote row is missing for ${listing.ticker}/${listing.board}`,
          true,
        );
      const last = number(listing.kind === "index" ? market.CURRENTVALUE : market.LAST);
      const close = number(
        listing.kind === "index" ? market.LASTVALUE : (market.LCLOSEPRICE ?? reference.PREVPRICE),
      );
      const current = last ?? close;
      const version = blocks(raw, "dataversion")[0];
      const updated = last !== null ? quoteTime(market, version) : null;
      return envelope(
        {
          ticker: listing.ticker,
          board: listing.board,
          price: current,
          price_type: last !== null ? "last" : "close",
          updated_at: updated,
          currency: currency(reference.CURRENCYID) ?? listing.currency,
          volume: nonnegative(market.VOLTODAY),
          change_day_pct: number(market.LASTTOPREVPRICE ?? market.LASTCHANGEPRC),
          trading_status: text(market.TRADINGSTATUS),
          observation_time_basis: updated
            ? "ISS TIME/UPDATETIME with the exchange's SYSTIME or trade-date calendar; not application retrieval time"
            : null,
        },
        {
          ...(last === null && close !== null
            ? {
                notice: {
                  code: "market_closed",
                  message:
                    "Only a source close price is available; its observation timestamp is not supplied.",
                },
              }
            : {}),
          ...(current === null
            ? {
                notice: {
                  code: "price_unavailable",
                  message: "ISS did not supply a current or close price.",
                },
              }
            : {}),
        },
      );
    },
    async getCandles(input: z.input<typeof candleInput>, signal?: AbortSignal) {
      const parsed = candleInput.parse(input);
      const today = moscowDate(now());
      const from = parsed.date_from ?? plusDays(today, -365);
      const to = parsed.date_to ?? today;
      if (from > to || from < "1900-01-01" || to > plusDays(today, 366))
        throw new IssError(
          "invalid_argument",
          "Invalid daily history range (1900 onward, from <= to, no more than one year into the future)",
        );
      const listing = await listingOf(parsed.ticker, parsed.board, signal);
      const scope = { ticker: listing.ticker, board: listing.board, from, to };
      let offset = 0;
      if (parsed.cursor) {
        let value: unknown;
        try {
          value = JSON.parse(Buffer.from(parsed.cursor, "base64url").toString("utf8"));
        } catch {
          throw new IssError("invalid_argument", "Invalid history cursor");
        }
        const cursor = record(value);
        if (
          !cursor ||
          JSON.stringify(cursor.scope) !== JSON.stringify(scope) ||
          !Number.isSafeInteger(cursor.offset) ||
          Number(cursor.offset) < 0 ||
          Number(cursor.offset) > 1_000_000
        )
          throw new IssError(
            "invalid_argument",
            "History cursor belongs to another query or is outside supported bounds",
          );
        offset = Number(cursor.offset);
      }
      const raw = await ask(
        `/iss/history/engines/stock/markets/${listing.market}/boards/${listing.board}/securities/${encodeURIComponent(listing.ticker)}.json`,
        { from, till: to, start: String(offset), "iss.only": "history,history.cursor" },
        signal,
      );
      const rows = blocks(raw, "history");
      const page = blocks(raw, "history.cursor")[0];
      const total = nonnegative(page?.TOTAL);
      const pageSize = positiveInteger(page?.PAGESIZE) ?? 100;
      const result: Row[] = [];
      let omitted = 0;
      for (const row of rows) {
        if (row.SECID !== listing.ticker || row.BOARDID !== listing.board)
          throw new IssError("upstream_unavailable", "MOEX ISS history contains a different listing", true);
        const day = String(row.TRADEDATE ?? "");
        if (!validDate(day))
          throw new IssError(
            "upstream_unavailable",
            "MOEX ISS history contains an invalid session date",
            true,
          );
        if (day < from || day > to || day >= today) {
          omitted++;
          continue;
        }
        const close = number(row.CLOSE);
        if (close === null) {
          omitted++;
          continue;
        }
        result.push({
          time: day,
          open: number(row.OPEN),
          high: number(row.HIGH),
          low: number(row.LOW),
          close,
          volume: nonnegative(row.VOLUME),
          complete: true,
        });
      }
      result.sort((a, b) => String(a.time).localeCompare(String(b.time)));
      const nextOffset = offset + rows.length;
      const more = rows.length > 0 && (total === null ? rows.length >= pageSize : nextOffset < total);
      const next = more
        ? Buffer.from(JSON.stringify({ scope, offset: nextOffset })).toString("base64url")
        : null;
      return envelope(result, {
        ticker: listing.ticker,
        board: listing.board,
        interval: "day",
        volume_unit: "securities",
        price_unit: listing.kind === "index" ? "points" : "currency",
        total,
        omitted_sessions: omitted,
        ...(next ? { next_cursor: next } : {}),
        stale: false,
        delay_minutes: null,
        coverage_complete: null,
        price_basis: "as traded; no dividend or split adjustment is inferred",
      });
    },
  };
}

export function createPublicMoexServer(options: PublicMoexOptions = {}): McpServer {
  const service = createPublicMoexService(options);
  const server = new McpServer({ name: "tradingagents-public-moex", version: "1.0.0" });
  const reply = async (run: () => Promise<Row>) => {
    let value: Row;
    try {
      value = await run();
    } catch (error) {
      value = {
        error: {
          code: error instanceof IssError ? error.code : "upstream_unavailable",
          message: error instanceof Error ? error.message : "Public MOEX request failed",
          retriable: error instanceof IssError ? error.retriable : false,
        },
      };
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: value };
  };
  server.registerTool(
    "find_instrument",
    {
      description: "Find a public MOEX equity/fund or SNDX index. No broker identifiers or account access.",
      inputSchema: findInput.shape,
      annotations: READ_ONLY,
    },
    (input, context) => reply(() => service.findInstrument(input, context.signal)),
  );
  server.registerTool(
    "get_quote",
    {
      description:
        "Public ISS quote, normally delayed 15 minutes; observation and retrieval times remain separate.",
      inputSchema: quoteInput.shape,
      annotations: READ_ONLY,
    },
    (input, context) => reply(() => service.getQuote(input, context.signal)),
  );
  server.registerTool(
    "get_candles",
    {
      description:
        "Daily public ISS history of completed Moscow sessions. Raw prices, securities volume, forward cursor pages; no completeness guarantee.",
      inputSchema: candleInput.shape,
      annotations: READ_ONLY,
    },
    (input, context) => reply(() => service.getCandles(input, context.signal)),
  );
  return server;
}

export async function runPublicMoexMcp(): Promise<void> {
  const server = createPublicMoexServer();
  process.stdin.once("end", () => {
    void server.close();
  });
  await server.connect(new StdioServerTransport());
}

function record(value: unknown): Row | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null;
}
function blocks(payload: unknown, name: string): Row[] {
  const block = record(record(payload)?.[name]);
  if (
    !block ||
    !Array.isArray(block.columns) ||
    !Array.isArray(block.data) ||
    !block.columns.every((column) => typeof column === "string")
  )
    throw new IssError("upstream_unavailable", `MOEX ISS has no valid ${name} block`, true);
  return block.data.map((row) => {
    if (!Array.isArray(row) || row.length !== (block.columns as unknown[]).length)
      throw new IssError("upstream_unavailable", `Malformed ISS ${name} row`, true);
    return Object.fromEntries((block.columns as string[]).map((column, i) => [column, row[i]]));
  });
}
function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}
function upper(value: unknown): string {
  return String(value ?? "").toUpperCase();
}
function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function nonnegative(value: unknown): number | null {
  const result = number(value);
  return result !== null && result >= 0 ? result : null;
}
function positiveInteger(value: unknown): number | null {
  const result = number(value);
  return result !== null && Number.isSafeInteger(result) && result > 0 ? result : null;
}
function currency(value: unknown): string | null {
  const code = text(value)?.toUpperCase();
  return code ? (["SUR", "RUR"].includes(code) ? "RUB" : code) : null;
}
function validDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
function plusDays(value: string, days: number): string {
  return new Date(Date.parse(`${value}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}
function moscowDate(value: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(value);
}
function moscowInstant(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}$/.test(value) || !validDate(value.slice(0, 10))) return null;
  const target = Date.parse(`${value.replace(" ", "T")}Z`);
  if (!Number.isFinite(target)) return null;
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
  let result = target;
  for (let i = 0; i < 3; i++)
    result += target - Date.parse(`${formatter.format(new Date(result)).replace(" ", "T")}Z`);
  return new Date(result).toISOString();
}
function quoteTime(row: Row, version: Row | undefined): string | null {
  const system = typeof row.SYSTIME === "string" ? moscowInstant(row.SYSTIME) : null;
  const date = system ? moscowDate(new Date(system)) : text(row.TRADEDATE ?? version?.trade_date);
  const clock = text(row.TIME) ?? text(row.UPDATETIME);
  if (!date || !validDate(date) || !clock || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return null;
  let observed = moscowInstant(`${date}T${clock}`);
  if (observed && system && observed > system) observed = moscowInstant(`${plusDays(date, -1)}T${clock}`);
  return observed;
}
