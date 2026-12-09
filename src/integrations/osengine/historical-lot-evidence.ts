// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

const text = z.string().min(1);
const lot = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const positive = z.number().finite().positive();
const nonnegative = z.number().finite().nonnegative();

const evidenceSchema = z.object({
  ticker: text,
  board: z.literal("TQBR"),
  isin: text,
  date: z.iso.date(),
  shares_per_lot: lot,
  source: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      ["moex.com", "www.moex.com", "fs.moex.com", "iss.moex.com", "ftp.moex.com"].includes(url.hostname)
    );
  }),
  locator: text,
  observed_on: z.iso.date(),
});

export type HistoricalLotObservation = z.infer<typeof evidenceSchema>;

/** Direct dated TQBR instrument-card observations only, not inferred effective periods. */
export const SBER_2023_LOT_OBSERVATIONS: readonly HistoricalLotObservation[] = Object.freeze([
  Object.freeze({
    ticker: "SBER",
    board: "TQBR",
    isin: "RU0009029540",
    date: "2023-07-31",
    shares_per_lot: 10,
    source: "https://www.moex.com/files/45f4r2h2atbb1tff7dqmvmbqc8#page=2",
    locator: "August 2023 MOEX presentation, slide 2, SBER instrument card dated 31.07.2023",
    observed_on: "2026-12-09",
  }),
]);

const contextSchema = z.object({
  ticker: text,
  board: z.literal("TQBR"),
  isin: text,
  from: z.iso.date(),
  to: z.iso.date(),
  // The actual market-observations candle dates, not a synthesized weekday calendar.
  marketDates: z.array(z.iso.date()).min(1),
});
const unit = z.literal("NATIVE_TESTER_LOTS");
const fillSchema = z.object({
  execution_id: text,
  order_ref: text,
  position_ref: text,
  symbol: text,
  position_symbol: text,
  time_native: text,
  quantity_unit: unit,
  lot_size: positive,
  native_quantity: positive,
  instrument_quantity: positive,
  shares_quantity: positive.nullable(),
});
const orderSchema = z.object({
  order_ref: text,
  position_ref: text,
  position_symbol: text,
  time_create_native: text,
  quantity_unit: unit,
  lot_size: positive,
  security_lot_size: positive,
  security_type: text,
  requested_native_quantity: positive,
  executed_native_quantity: nonnegative,
  requested_shares_quantity: positive.nullable(),
  executed_shares_quantity: nonnegative.nullable(),
});
const positionSchema = z.object({
  position_ref: text,
  symbol: text,
  lot_size: positive,
  security_lot_size: positive,
  security_type: text,
});
const reportSchema = z.object({
  execution_export: z.object({
    schema_version: z.literal(1),
    provenance: z.literal("OSENGINE_MYTRADES"),
    complete: z.literal(true),
    rows: z.array(fillSchema).min(1),
    orders: z.array(orderSchema).min(1),
    position_commissions: z.array(positionSchema).min(1),
  }),
});

function uniqueMap<T>(rows: readonly T[], key: (row: T) => string) {
  const map = new Map<string, T>();
  for (const row of rows) {
    const id = key(row);
    if (map.has(id)) throw new Error(`Duplicate native identity: ${id}`);
    map.set(id, row);
  }
  return map;
}

function nativeDate(timestamp: string) {
  const parsed = z.iso.datetime({ local: true }).safeParse(timestamp);
  if (!parsed.success || !/^\d{4}-\d{2}-\d{2}T/.test(timestamp)) {
    throw new Error(`Invalid native timestamp: ${timestamp}`);
  }
  return timestamp.slice(0, 10);
}

/**
 * Read-only comparison of archival native quantities to externally reviewed, dated lot observations.
 * Does not infer shares from unknown security types, rewrite fills, accept a current lot as historical,
 * or establish trading-calendar completeness outside the supplied dataset.
 */
export function collectHistoricalLotEvidence(
  contextInput: unknown,
  nativeReport: unknown,
  observationsInput: unknown = SBER_2023_LOT_OBSERVATIONS,
) {
  const context = contextSchema.parse(contextInput);
  const observations = z.array(evidenceSchema).parse(observationsInput);
  const native = reportSchema.parse(nativeReport).execution_export;
  const dates = [...context.marketDates].sort();
  if (
    new Set(dates).size !== dates.length ||
    context.from > context.to ||
    dates[0] !== context.from ||
    dates.at(-1) !== context.to
  ) {
    throw new Error("Market dates must be unique and span the requested dataset period");
  }
  const marketDates = new Set(dates);
  const matchesSymbol = (symbol: string) => symbol === context.ticker || symbol === `${context.ticker}.txt`;
  const checkDate = (timestamp: string) => {
    const date = nativeDate(timestamp);
    if (!marketDates.has(date)) throw new Error(`Native record outside market dates: ${timestamp}`);
    return date;
  };
  const byDate = new Map<string, HistoricalLotObservation>();
  for (const item of observations) {
    if (item.date > item.observed_on) throw new Error("Reference observation predates its own market date");
    if (
      item.ticker !== context.ticker ||
      item.board !== context.board ||
      item.isin !== context.isin ||
      !marketDates.has(item.date)
    )
      continue;
    const prior = byDate.get(item.date);
    if (prior && prior.shares_per_lot !== item.shares_per_lot) {
      throw new Error(`Conflicting historical lot evidence: ${item.date}`);
    }
    if (!prior) byDate.set(item.date, item);
  }
  const positions = uniqueMap(native.position_commissions, (row) => row.position_ref);
  const orders = uniqueMap(native.orders, (row) => row.order_ref);
  uniqueMap(native.rows, (row) => row.execution_id);
  const nativeLots = new Set<number>();
  const nativeTypes = new Set<string>();
  const unitIssues: string[] = [];
  let datedOrders = 0;
  let datedFills = 0;
  let datedOrderMismatches = 0;
  let datedFillMismatches = 0;
  const checkQuantity = (quantity: number, shares: number | null, type: string, lotSize: number) => {
    if (
      type !== "Stock" ||
      shares === null ||
      !Number.isSafeInteger(quantity) ||
      !Number.isSafeInteger(lotSize) ||
      shares !== quantity * lotSize ||
      !Number.isSafeInteger(shares)
    ) {
      unitIssues.push("UNVERIFIED_SHARE_QUANTITY");
    }
  };
  for (const p of positions.values()) {
    if (!matchesSymbol(p.symbol)) throw new Error("Native position instrument mismatch");
    nativeLots.add(p.lot_size);
    nativeLots.add(p.security_lot_size);
    nativeTypes.add(p.security_type);
    if (p.lot_size !== p.security_lot_size || p.security_type !== "Stock")
      unitIssues.push("POSITION_UNITS_NOT_STOCK");
  }
  for (const order of orders.values()) {
    const position = positions.get(order.position_ref);
    if (
      !position ||
      !matchesSymbol(order.position_symbol) ||
      position.symbol !== order.position_symbol ||
      position.lot_size !== order.lot_size ||
      position.security_lot_size !== order.security_lot_size ||
      position.security_type !== order.security_type
    )
      throw new Error("Native order/position unit identity mismatch");
    const date = checkDate(order.time_create_native);
    const reference = byDate.get(date);
    if (reference) {
      datedOrders++;
      if (reference.shares_per_lot !== order.lot_size || reference.shares_per_lot !== order.security_lot_size)
        datedOrderMismatches++;
    }
    if (order.executed_native_quantity > order.requested_native_quantity)
      throw new Error("Native order overfill");
    checkQuantity(
      order.requested_native_quantity,
      order.requested_shares_quantity,
      order.security_type,
      order.lot_size,
    );
    checkQuantity(
      order.executed_native_quantity,
      order.executed_shares_quantity,
      order.security_type,
      order.lot_size,
    );
  }
  for (const fill of native.rows) {
    const order = orders.get(fill.order_ref);
    if (
      !order ||
      order.position_ref !== fill.position_ref ||
      fill.position_symbol !== order.position_symbol ||
      fill.symbol !== fill.position_symbol ||
      fill.lot_size !== order.lot_size
    ) {
      throw new Error("Native fill/order unit identity mismatch");
    }
    const date = checkDate(fill.time_native);
    const reference = byDate.get(date);
    if (reference) {
      datedFills++;
      if (reference.shares_per_lot !== fill.lot_size) datedFillMismatches++;
    }
    if (fill.instrument_quantity !== fill.native_quantity * fill.lot_size)
      unitIssues.push("NATIVE_INSTRUMENT_QUANTITY_MISMATCH");
    checkQuantity(fill.native_quantity, fill.shares_quantity, order.security_type, fill.lot_size);
  }
  const coveredDates = dates.filter((date) => byDate.has(date));
  const missingDates = dates.filter((date) => !byDate.has(date));
  const referenceLots = [...new Set(coveredDates.map((date) => byDate.get(date)?.shares_per_lot))];
  const configurationComparison =
    nativeLots.size === 1 && referenceLots.length > 0
      ? referenceLots.every((reference) => nativeLots.has(reference as number))
        ? "MATCH"
        : "MISMATCH"
      : "UNVERIFIED";
  return {
    schema_version: 1,
    scope: context,
    coverage:
      coveredDates.length === 0 ? "NONE" : missingDates.length > 0 ? "PARTIAL" : "ALL_SUPPLIED_MARKET_DATES",
    coveredDates,
    missingDates,
    observations: coveredDates.map((date) => byDate.get(date)),
    nativeLotSizes: [...nativeLots].sort((a, b) => a - b),
    nativeSecurityTypes: [...nativeTypes].sort(),
    nativeOrders: native.orders.length,
    nativeFills: native.rows.length,
    configurationComparison,
    datedOrders,
    datedFills,
    datedOrderMismatches,
    datedFillMismatches,
    unitIssues: [...new Set(unitIssues)].sort(),
    verified:
      missingDates.length === 0 &&
      configurationComparison === "MATCH" &&
      datedOrderMismatches === 0 &&
      datedFillMismatches === 0 &&
      unitIssues.length === 0,
  };
}
