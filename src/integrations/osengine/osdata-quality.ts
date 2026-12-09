// SPDX-License-Identifier: Apache-2.0
import { isRecord } from "../../config/json.js";
import { getPublicIss, type PublicIssGet } from "../../mcp/builtin/public-http.js";
import { resolveOsDataListing } from "./osdata-market-evidence.js";
import type { ResearchTimeframe } from "./research-strategies.js";
import { sber2023Dividend } from "./sber-2023-corporate-actions.js";

type Bounds = { ticker: string; from: string; to: string; timeframe?: ResearchTimeframe };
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
    "2026-05-09",
    "2026-05-10",
    "2026-06-20",
    "2026-06-21",
    "2026-08-01",
    "2026-08-02",
    "2026-08-15",
    "2026-08-16",
    "2026-09-12",
    "2026-09-13",
    "2026-10-24",
    "2026-10-25",
    "2026-11-28",
    "2026-11-29",
  ]),
};

// Cash equity holiday schedule. This check concerns exchange dates, not intraday close timestamps.
const historicalTqbrCalendar = {
  from: "2023-01-09",
  to: "2023-12-29",
  sources: ["https://www.moex.com/n51887?nt=113", "https://www.moex.com/n65144?nt=106"],
  closed: new Set(["2023-02-23", "2023-03-08", "2023-05-01", "2023-05-09", "2023-06-12"]),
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
  const timeframe = bounds.timeframe ?? "Day";
  const listingTimeout = AbortSignal.timeout(20_000);
  const listingSignal = signal ? AbortSignal.any([signal, listingTimeout]) : listingTimeout;
  const listing = await resolveOsDataListing(bounds.ticker, getIss, listingSignal).catch(() => {
    signal?.throwIfAborted();
    return null;
  });
  const knownActions =
    bounds.ticker === sberDividend.ticker &&
    bounds.to >= sberDividend.next_calendar_session &&
    bounds.from <= sberDividend.record_date;
  const knownHistorical =
    bounds.ticker === sber2023Dividend.ticker &&
    bounds.to >= sber2023Dividend.last_eligible_purchase_date &&
    bounds.from <= sber2023Dividend.record_date;
  return {
    calendar: schedule,
    iss_chart:
      timeframe !== "Min30"
        ? await checkChart(bounds, days, signal, getIss)
        : {
            status: "not_covered" as const,
            source: "MOEX ISS intraday phase/coverage not certified",
            different_ohlcv: [],
            different_time: [],
          },
    market_metadata: {
      schema_version: 1,
      listing,
      identity_status: listing ? "CURRENT_REFERENCE_ONLY" : "UNAVAILABLE",
      historical_lot_verified: false,
      price_basis: "RAW_UNADJUSTED_AS_TRADED",
      volume_unit: "UNKNOWN",
      timestamp_basis: "bar_start",
      timezone: "Europe/Moscow",
      complete_session_phases_verified: false,
      bar_availability_verified: false,
      executable_orderbook_coverage_verified: false,
      resolution: timeframe === "Day" ? "DAY_BAR" : timeframe === "Hour1" ? "HOUR_BAR" : "MIN30_BAR",
      permits_admission: false,
    },
    corporate_actions: {
      coverage: "partial" as const,
      prices_adjusted: false,
      dividends_in_tester: false,
      known_events: [...(knownActions ? [sberDividend] : []), ...(knownHistorical ? [sber2023Dividend] : [])],
    },
  };
}

export function checkCalendar({ from, to }: Bounds, actual: ReadonlySet<string>) {
  const historical = from >= historicalTqbrCalendar.from && to <= historicalTqbrCalendar.to;
  const selected = historical ? historicalTqbrCalendar : calendar;
  if (from < selected.from || to > selected.to || from > to) return { status: "not_covered" as const };

  const missing: string[] = [];
  const unexpected = [...actual].filter((day) => day < from || day > to).sort();
  let expected = 0;
  for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 86_400_000) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const weekday = new Date(ms).getUTCDay();
    if (selected.closed.has(day) || (historical && (weekday === 0 || weekday === 6))) {
      if (actual.has(day)) unexpected.push(day);
    } else {
      expected++;
      if (!actual.has(day)) missing.push(day);
    }
  }
  return {
    status: missing.length || unexpected.length ? ("differences" as const) : ("matched" as const),
    basis: historical
      ? "Published 2023 MOEX cash equity trading dates"
      : "MOEX TQBR market calendar dates, including weekend sessions",
    timezone: "Europe/Moscow" as const,
    expected,
    missing,
    unexpected,
    sources: selected.sources,
  };
}

async function checkChart(
  { ticker, from, to, timeframe }: Bounds,
  days: readonly OsDataDay[],
  signal: AbortSignal | undefined,
  getIss: PublicIssGet,
) {
  const path = `/iss/engines/stock/markets/shares/boards/TQBR/securities/${encodeURIComponent(ticker)}/candles.json`;
  const daily = timeframe !== "Hour1";
  const source = daily ? "MOEX ISS TQBR daily chart" : "MOEX ISS TQBR hourly chart";
  try {
    const observed = new Map<string, readonly unknown[]>();
    const chartSignal = AbortSignal.timeout(45_000);
    const requestSignal = signal ? AbortSignal.any([signal, chartSignal]) : chartSignal;
    for (let page = 0; page < 25; page++) {
      const result = await getIss(
        path,
        { from, till: to, interval: daily ? "24" : "60", start: String(observed.size) },
        requestSignal,
      );
      const table = isRecord(result) && result.candles;
      if (!isRecord(table) || !Array.isArray(table.columns) || !Array.isArray(table.data))
        throw new Error("Invalid ISS candles table");
      const columns = table.columns;
      const indexes = ["begin", "open", "high", "low", "close", "volume"].map((name) =>
        columns.indexOf(name),
      );
      if (indexes.some((index) => index < 0)) throw new Error("Missing ISS candle columns");
      if (!table.data.length) return compareChart(days, observed, daily, source);
      for (const row of table.data) {
        if (!Array.isArray(row)) throw new Error("Invalid ISS candle");
        const [begin, ...prices] = indexes.map((index) => row[index]);
        if (
          typeof begin !== "string" ||
          !(
            daily ? /^\d{4}-\d{2}-\d{2} 00:00:00$/ : /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/
          ).test(begin) ||
          prices.some((value) => typeof value !== "number" || !Number.isFinite(value))
        )
          throw new Error("Invalid ISS candle");
        const date = begin.slice(0, 10);
        const key = daily ? date : begin;
        if (date < from || date > to || observed.has(key))
          throw new Error("Invalid ISS date or repeated page");
        observed.set(key, prices);
      }
    }
  } catch {
    signal?.throwIfAborted();
  }
  return { status: "unavailable" as const, source };
}

function compareChart(
  days: readonly OsDataDay[],
  charts: ReadonlyMap<string, readonly unknown[]>,
  daily: boolean,
  source: string,
) {
  const key = ({ date, time }: OsDataDay) =>
    daily ? date : `${date} ${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}`;
  const native = new Set(days.map(key));
  const missing = [...charts.keys()].filter((date) => !native.has(date));
  const extra: string[] = [];
  const differentOhlcv: string[] = [];
  const differentTime: string[] = [];
  for (const day of days) {
    const label = key(day);
    if (daily && day.time !== "000000") differentTime.push(label);
    const chart = charts.get(label);
    if (!chart) extra.push(label);
    else if (day.prices.some((value, i) => value !== chart[i])) differentOhlcv.push(label);
  }
  return {
    status:
      missing.length || extra.length || differentOhlcv.length || differentTime.length
        ? ("differences" as const)
        : ("matched" as const),
    source,
    date_basis: daily
      ? "Europe/Moscow calendar date encoded at 00:00"
      : "Europe/Moscow hourly bar start (not availability)",
    bars: charts.size,
    missing_from_osdata: missing,
    extra_in_osdata: extra,
    different_ohlcv: differentOhlcv,
    different_time: differentTime,
  };
}
