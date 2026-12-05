// SPDX-License-Identifier: Apache-2.0
import { isRecord } from "../../config/json.js";
import { getPublicIss, type PublicIssGet } from "../../mcp/builtin/public-http.js";

type Bounds = { ticker: string; from: string; to: string };
export type OsDataDay = {
  date: string;
  time: string;
  prices: readonly [number, number, number, number, number];
};

// MOEX stock-market sessions in the verified historical interval, including weekend sessions.
const calendar = {
  from: "2026-05-01",
  to: "2026-11-30",
  sources: ["https://www.moex.com/n96571", "https://www.moex.com/n95564", "https://www.moex.com/n103931"],
  closed: new Set([
    "2026-05-09", "2026-05-10", "2026-06-20", "2026-06-21", "2026-08-01", "2026-08-02",
    "2026-08-15", "2026-08-16", "2026-09-12", "2026-09-13", "2026-10-24", "2026-10-25",
    "2026-11-28", "2026-11-29",
  ]),
};

const sberDividend = {
  type: "cash_dividend",
  ticker: "SBER",
  last_eligible_purchase_date: "2026-07-17",
  record_date: "2026-07-20",
  next_calendar_session: "2026-07-18",
  exchange_trading_date: "2026-07-20",
  amount: 37.64,
  currency: "RUB",
  sources: [
    "https://www.sberbank.com/ru/investor-relations/corporate-governance/annual-meeting-2026",
    "https://www.sberbank.com/ru/investor-relations/retail-shareholder-information/faq/6402?question=17624",
    "https://www.moex.com/n102316",
  ],
};

export async function checkOsDataQuality(
  bounds: Bounds,
  days: readonly OsDataDay[],
  signal?: AbortSignal,
  getIss: PublicIssGet = getPublicIss,
) {
  const dates = new Set(days.map(({ date }) => date));
  const schedule = checkCalendar(bounds, dates);
  const knownActions = bounds.ticker === sberDividend.ticker &&
    bounds.to >= sberDividend.next_calendar_session && bounds.from <= sberDividend.record_date;
  return {
    calendar: schedule,
    iss_chart: await checkChart(bounds, days, signal, getIss),
    corporate_actions: {
      coverage: "partial" as const,
      prices_adjusted: false,
      dividends_in_tester: false,
      known_events: knownActions ? [sberDividend] : [],
    },
  };
}

function checkCalendar({ from, to }: Bounds, actual: ReadonlySet<string>) {
  if (from < calendar.from || to > calendar.to) return { status: "not_covered" as const };

  const missing: string[] = [];
  const unexpected: string[] = [];
  let expected = 0;
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 86_400_000) {
    const day = new Date(ms).toISOString().slice(0, 10);
    if (calendar.closed.has(day)) {
      if (actual.has(day)) unexpected.push(day);
    } else {
      expected++;
      if (!actual.has(day)) missing.push(day);
    }
  }
  return {
    status: missing.length || unexpected.length ? "differences" as const : "matched" as const,
    basis: "MOEX TQBR market calendar dates, including weekend sessions" as const,
    timezone: "Europe/Moscow" as const,
    expected,
    missing,
    unexpected,
    sources: calendar.sources,
  };
}

async function checkChart({ ticker, from, to }: Bounds, days: readonly OsDataDay[], signal: AbortSignal | undefined, getIss: PublicIssGet) {
  const path = `/iss/engines/stock/markets/shares/boards/TQBR/securities/${encodeURIComponent(ticker)}/candles.json`;
  try {
    const observed = new Map<string, readonly unknown[]>();
    const chartSignal = AbortSignal.timeout(45_000);
    const requestSignal = signal ? AbortSignal.any([signal, chartSignal]) : chartSignal;
    for (let page = 0; page < 25; page++) {
      const result = await getIss(path, { from, till: to, interval: "24", start: String(observed.size) }, requestSignal);
      const table = isRecord(result) && result.candles;
      if (!isRecord(table) || !Array.isArray(table.columns) || !Array.isArray(table.data)) throw new Error("Invalid ISS candles table");
      const columns = table.columns;
      const indexes = ["begin", "open", "high", "low", "close", "volume"].map((name) => columns.indexOf(name));
      if (indexes.some((index) => index < 0)) throw new Error("Missing ISS candle columns");
      if (!table.data.length) return compareChart(days, observed);
      for (const row of table.data) {
        if (!Array.isArray(row)) throw new Error("Invalid ISS candle");
        const [begin, ...prices] = indexes.map((index) => row[index]);
        if (typeof begin !== "string" || !/^\d{4}-\d{2}-\d{2} 00:00:00$/.test(begin) ||
            prices.some((value) => typeof value !== "number" || !Number.isFinite(value))) throw new Error("Invalid ISS candle");
        const date = begin.slice(0, 10);
        if (date < from || date > to || observed.has(date)) throw new Error("Invalid ISS date or repeated page");
        observed.set(date, prices);
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { status: "unavailable" as const, source: "MOEX ISS TQBR daily chart" as const };
}

function compareChart(days: readonly OsDataDay[], charts: ReadonlyMap<string, readonly unknown[]>) {
  const native = new Set(days.map(({ date }) => date));
  const missing = [...charts.keys()].filter((date) => !native.has(date));
  const extra: string[] = [];
  const differentOhlcv: string[] = [];
  const differentTime: string[] = [];
  for (const day of days) {
    if (day.time !== "000000") differentTime.push(day.date);
    const chart = charts.get(day.date);
    if (!chart) extra.push(day.date);
    else if (day.prices.some((value, i) => value !== chart[i])) differentOhlcv.push(day.date);
  }
  return {
    status: missing.length || extra.length || differentOhlcv.length || differentTime.length ? "differences" as const : "matched" as const,
    source: "MOEX ISS TQBR daily chart" as const,
    date_basis: "Europe/Moscow calendar date encoded at 00:00" as const,
    bars: charts.size,
    missing_from_osdata: missing,
    extra_in_osdata: extra,
    different_ohlcv: differentOhlcv,
    different_time: differentTime,
  };
}
