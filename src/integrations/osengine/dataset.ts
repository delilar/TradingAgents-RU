// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "../../config/json.js";
import { createPublicMoexService } from "../../mcp/builtin/moex-public.js";

export async function prepareTesterDataset(
  folder: string,
  input: { ticker: string; from: string; to: string },
  source = createPublicMoexService(),
) {
  const { ticker, from, to } = input;
  if (!/^[A-Z0-9]{1,16}$/.test(ticker) || !actualDate(from) || !actualDate(to) || from >= to)
    throw new Error("Expected a MOEX equity ticker and increasing ISO date bounds.");
  const bars = new Map<string, string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let omitted = 0;
  do {
    const page: Record<string, unknown> = await source.getCandles({
      ticker,
      board: "TQBR",
      date_from: from,
      date_to: to,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(page.data)) throw new Error("MOEX did not return daily bars.");
    if (typeof page.omitted_sessions === "number") omitted += page.omitted_sessions;
    for (const row of page.data) {
      if (
        !isRecord(row) ||
        typeof row.time !== "string" ||
        !actualDate(row.time) ||
        row.time < from ||
        row.time > to ||
        row.complete !== true ||
        bars.has(row.time)
      )
        throw new Error("Invalid, duplicate or incomplete MOEX session in the dataset.");
      const { open, high, low, close, volume } = row;
      if (
        !positive(open) ||
        !positive(high) ||
        !positive(low) ||
        !positive(close) ||
        high < Math.max(open, close) ||
        low > Math.min(open, close) ||
        typeof volume !== "number" ||
        !Number.isSafeInteger(volume) ||
        volume < 0
      )
        throw new Error(`Invalid MOEX OHLCV row at ${row.time}.`);
      bars.set(row.time, [row.time.replaceAll("-", ""), "000000", open, high, low, close, volume].join(","));
    }
    cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
    if (cursor && (cursors.has(cursor) || cursors.size >= 25))
      throw new Error("MOEX history pagination did not finish.");
    if (cursor) cursors.add(cursor);
  } while (cursor);
  const dates = [...bars.keys()].sort();
  const first = dates[0];
  const last = dates.at(-1);
  if (!first || !last || dates.length < 60 || omitted > 0)
    throw new Error("Insufficient complete daily MOEX observations.");
  const dataset = `${dates.map((date) => bars.get(date)).join("\n")}\n`;
  const name = `${ticker}.txt`;
  const notes = {
    source: "MOEX ISS public exchange history",
    ticker,
    board: "TQBR",
    timeframe: "Day",
    date_label: "Europe/Moscow trading date encoded at 00:00",
    requested_from: from,
    requested_to: to,
    first,
    last,
    candles: dates.length,
    omitted,
    gaps_over_three_days: dates.slice(1).flatMap((date, i) => {
      const previous = dates[i];
      return previous && Date.parse(date) - Date.parse(previous) > 3 * 86_400_000
        ? [{ after: previous, before: date }]
        : [];
    }),
    calendar_verified: false,
    corporate_adjustments: "not_applied",
    sha256: createHash("sha256").update(dataset).digest("hex"),
    name,
  };
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, name), dataset, { flag: "wx" });
  return notes;
}

function actualDate(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
