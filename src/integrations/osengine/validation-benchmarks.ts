// SPDX-License-Identifier: Apache-2.0
import { isRecord } from "../../config/json.js";
import { createPublicMoexService } from "../../mcp/builtin/moex-public.js";

type Board = "TQBR" | "SNDX";
type Source = Pick<ReturnType<typeof createPublicMoexService>, "getCandles">;
type Closes = ReadonlyMap<string, number>;

export type ValidationBenchmarkSeries = {
  symbol: string;
  board: Board;
  status: "ok" | "missing_bounds" | "unavailable";
  /** Number of observations in this series, before intersection. */
  observed_count: number;
  /** Number of sessions shared by the equity and index. */
  count: number;
  first: string | null;
  last: string | null;
  start_close: number | null;
  end_close: number | null;
  gross_return_percent: number | null;
  missing_bounds: string[];
};

export type ValidationBenchmarks = {
  status: "complete" | "partial" | "unavailable";
  source: "MOEX ISS";
  requested_from: string;
  requested_to: string;
  equity: ValidationBenchmarkSeries;
  index: ValidationBenchmarkSeries;
  /** Arithmetic difference between gross returns in percentage points. */
  gross_excess_return_percent: number | null;
  warnings: string[];
};

/**
 * Compare one share bought and held with the IMOEX price index, using completed Moscow session closes.
 * The endpoints must be exactly the requested dates in both series. Do not move comparison boundaries
 * to adjacent sessions when a series is missing them. This is price-only, with no corporate-action
 * adjustments, dividends, costs, or tracking assumptions, and does not validate the exchange calendar.
 */
export async function validationBenchmarks(
  ticker: string,
  from: string,
  to: string,
  signal?: AbortSignal,
  source: Source = createPublicMoexService(),
): Promise<ValidationBenchmarks> {
  if (!/^[A-Z0-9]{1,16}$/.test(ticker) || !actualDate(from) || !actualDate(to) || from >= to)
    throw new Error("Expected a MOEX equity ticker and increasing ISO benchmark date bounds.");
  signal?.throwIfAborted();

  async function load(symbol: string, board: Board): Promise<Closes> {
    const closes = new Map<string, number>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      signal?.throwIfAborted();
      const page: Record<string, unknown> = await source.getCandles(
        { ticker: symbol, board, date_from: from, date_to: to, ...(cursor ? { cursor } : {}) },
        signal,
      );
      if (!Array.isArray(page.data)) throw new Error("Expected completed benchmark data.");
      for (const row of page.data) {
        if (
          !isRecord(row) ||
          typeof row.time !== "string" ||
          !actualDate(row.time) ||
          row.time < from ||
          row.time > to ||
          closes.has(row.time) ||
          row.complete !== true ||
          typeof row.close !== "number" ||
          !Number.isFinite(row.close) ||
          row.close <= 0
        )
          throw new Error("Benchmark series has malformed, incomplete or duplicate closing data.");
        closes.set(row.time, row.close);
      }
      cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
      if (cursor && (cursors.has(cursor) || cursors.size >= 25))
        throw new Error("Benchmark history pagination did not finish.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return closes;
  }

  const [shareResult, indexResult] = await Promise.allSettled([load(ticker, "TQBR"), load("IMOEX", "SNDX")]);
  signal?.throwIfAborted();
  const shareCloses = shareResult.status === "fulfilled" ? shareResult.value : undefined;
  const indexCloses = indexResult.status === "fulfilled" ? indexResult.value : undefined;
  const shared =
    shareCloses && indexCloses ? [...shareCloses.keys()].filter((date) => indexCloses.has(date)).sort() : [];
  const first = shared[0] ?? null;
  const last = shared.at(-1) ?? null;
  const aligned = first === from && last === to;

  function summarize(symbol: string, board: Board, closes?: Closes): ValidationBenchmarkSeries {
    const start = closes?.get(from) ?? null;
    const end = closes?.get(to) ?? null;
    const gross = aligned && start !== null && end !== null ? (end / start - 1) * 100 : null;
    return {
      symbol,
      board,
      status: !closes ? "unavailable" : aligned ? "ok" : "missing_bounds",
      observed_count: closes?.size ?? 0,
      count: shared.length,
      first,
      last,
      start_close: start,
      end_close: end,
      gross_return_percent: gross !== null && Number.isFinite(gross) ? gross : null,
      missing_bounds: [from, to].filter((date) => !closes?.has(date)),
    };
  }

  const equity = summarize(ticker, "TQBR", shareCloses);
  const index = summarize("IMOEX", "SNDX", indexCloses);
  const equityReturn = equity.gross_return_percent;
  const indexReturn = index.gross_return_percent;
  const difference = equityReturn !== null && indexReturn !== null ? equityReturn - indexReturn : null;
  const complete = difference !== null && Number.isFinite(difference);
  const differingSessions =
    shareCloses && indexCloses && (shareCloses.size !== shared.length || indexCloses.size !== shared.length);
  const warnings = [
    "Price-only comparison of completed Moscow session closes; no dividends, corporate-action adjustments, commissions, or slippage.",
  ];
  if (!complete)
    warnings.push(
      "An exact shared boundary close is missing or unavailable; returns are omitted and dates are not shifted.",
    );
  if (differingSessions)
    warnings.push(
      "The observed trading dates differ between the two series; the observation count excludes unmatched dates.",
    );

  return {
    status:
      complete && !differingSessions ? "complete" : !shareCloses && !indexCloses ? "unavailable" : "partial",
    source: "MOEX ISS",
    requested_from: from,
    requested_to: to,
    equity,
    index,
    gross_excess_return_percent: complete ? difference : null,
    warnings,
  };
}

function actualDate(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
