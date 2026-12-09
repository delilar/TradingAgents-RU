// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { Fill } from "./quant-foundation.js";
import { financialMetrics, markToMarket } from "./quant-foundation.js";

/** OsEngine DateTime without Kind is exchange Moscow time, never the process timezone. */
export function nativeMoscowTimestamp(value: string): string {
  const local = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?$/.test(value);
  const offset = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?(?:Z|[+-]\d\d:\d\d)$/.test(value);
  if (!local && !offset) throw Error("Explicit native DateTime required");
  const iso = value.replace(/\.(\d{3})\d+/, "\.$1") + (local ? "+03:00" : "");
  if (!Number.isFinite(Date.parse(iso))) throw Error("Invalid native DateTime");
  return new Date(iso).toISOString();
}
const position = z.object({
  state: z.string(),
  direction: z.string(),
  volume: z.number().finite(),
  profit_abs: z.number().finite(),
  commission: z.number().finite().nonnegative(),
});
const reportSchema = z.object({
  positions: z.array(position),
  cash_flows: z.array(z.unknown()),
  statistics_full: z.object({ profit_abs: z.number().finite(), commission: z.number().finite().optional() }),
});
export type NativeExecutionEvidence = {
  provenance: "OSENGINE_MYTRADES";
  complete: true;
  quantity_unit: "SHARES";
  commission_currency: "RUB";
  fills: {
    id: string;
    time: string;
    symbol: string;
    side: "Buy" | "Sell";
    quantity: number;
    price: number;
    commission: number | null;
  }[];
};
export type NativeTesterExecutionEvidence = Omit<
  NativeExecutionEvidence,
  "quantity_unit" | "commission_currency"
> & { quantity_unit: "NATIVE_TESTER_INSTRUMENT_UNITS"; commission_currency: "NATIVE_TESTER_CURRENCY" };
type LedgerExecutionEvidence = NativeExecutionEvidence | NativeTesterExecutionEvidence;
export type NativeLedgerMode = "NATIVE_TESTER_UNITS_V1";
export type NativeEquityMark = { time: string; prices: Record<string, number>; available_at: string };
export type IgnoredUnfilled = {
  position_ref: string;
  number: number;
  bot_name: string;
  symbol: string;
  state: "OpeningFail";
  orders: Record<string, unknown>[];
};
/** A failed order can be excluded from money accounting only with complete zero-execution proof. */
export function verifiedUnfilled(raw: unknown): {
  raw: unknown;
  ignored: IgnoredUnfilled[];
  error: string | null;
} {
  const base = z.object({ positions: z.array(z.record(z.string(), z.unknown())) }).safeParse(raw);
  if (!base.success) return { raw, ignored: [], error: null };
  const failed = base.data.positions.filter((p) => p.state === "OpeningFail");
  if (!failed.length) return { raw, ignored: [], error: null };
  const unavailable = (error: string) => ({ raw, ignored: [] as IgnoredUnfilled[], error });
  const zero = z.literal(0),
    text = z.string().min(1);
  const exportProof = z
    .object({
      execution_export: z.object({
        schema_version: z.literal(1),
        provenance: z.literal("OSENGINE_MYTRADES"),
        complete: z.literal(true),
        orders_provenance: z.literal("NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED"),
        rows: z.array(z.object({ position_ref: text, order_ref: text })),
        orders: z.array(
          z
            .object({
              order_ref: text,
              position_ref: text,
              position_number_native: z.number().int(),
              bot_name: text,
              position_symbol: text,
              leg: z.enum(["open", "close"]),
              side: z.enum(["Buy", "Sell"]),
              state: z.enum(["Fail", "Cancel", "Done", "Active", "None", "Partial"]),
              requested_native_quantity: z.number().finite().positive(),
              executed_native_quantity: z.number().finite().nonnegative(),
            })
            .passthrough(),
        ),
        position_commissions: z.array(z.record(z.string(), z.unknown())),
      }),
    })
    .safeParse(raw);
  if (!exportProof.success)
    return unavailable("OpeningFail exclusion requires complete native orders and execution coverage");
  const e = exportProof.data.execution_export,
    ignored: IgnoredUnfilled[] = [],
    refs = new Set<string>(),
    orderRefs = new Set(e.orders.map((o) => o.order_ref));
  if (orderRefs.size !== e.orders.length)
    return unavailable("Duplicate native order references in unfilled proof");
  for (const candidate of failed) {
    const parsed = z
      .object({
        number: z.number().int(),
        bot_name: text,
        security_name: text,
        state: z.literal("OpeningFail"),
        volume: zero,
        profit_abs: zero,
        commission: zero,
      })
      .safeParse(candidate);
    if (!parsed.success) return unavailable("OpeningFail has unknown or nonzero volume, profit or fees");
    const p = parsed.data,
      matching = e.position_commissions.filter(
        (m) => m.number === p.number && m.bot_name === p.bot_name && m.symbol === p.security_name,
      );
    if (matching.length !== 1)
      return unavailable("OpeningFail position metadata coverage is incomplete or ambiguous");
    const m = z
      .object({
        position_ref: text,
        position_state: z.literal("OpeningFail"),
        open_native_quantity: zero,
        max_native_quantity: zero,
        position_commission_total: zero,
      })
      .safeParse(matching[0]);
    if (!m.success || refs.has(m.data.position_ref))
      return unavailable("OpeningFail inventory or fee metadata is unverified");
    const reference = m.data.position_ref,
      orders = e.orders.filter((o) => o.position_ref === reference);
    if (
      !orders.length ||
      orders.some(
        (o) =>
          o.executed_native_quantity !== 0 ||
          o.position_number_native !== p.number ||
          o.bot_name !== p.bot_name ||
          o.position_symbol !== p.security_name ||
          !["Fail", "Cancel"].includes(o.state),
      )
    )
      return unavailable("OpeningFail needs covered zero-executed rejected/cancelled native orders");
    if (
      e.rows.some(
        (row) => row.position_ref === reference || orders.some((order) => row.order_ref === order.order_ref),
      )
    )
      return unavailable("OpeningFail has MyTrades and cannot be ignored as unfilled");
    refs.add(reference);
    ignored.push({
      position_ref: reference,
      number: p.number,
      bot_name: p.bot_name,
      symbol: p.security_name,
      state: "OpeningFail",
      orders,
    });
  }
  const source = raw as Record<string, unknown>,
    originalExport = source.execution_export as Record<string, unknown>;
  return {
    raw: {
      ...source,
      positions: base.data.positions.filter((p) => p.state !== "OpeningFail"),
      execution_export: {
        ...originalExport,
        position_commissions: e.position_commissions.filter((p) => !refs.has(String(p.position_ref))),
      },
    },
    ignored,
    error: null,
  };
}
/** Missing executed trades deliberately do not fall back to synthetic aggregate-position fills. */
export function nativeEquityEvidence(
  raw: unknown,
  initialCapital: number,
  marks: NativeEquityMark[],
  executions: LedgerExecutionEvidence | null = null,
  mode?: NativeLedgerMode,
) {
  const unfilled = verifiedUnfilled(raw);
  const parsedReport = reportSchema.safeParse(raw);
  if (!parsedReport.success)
    return {
      status: "NOT_APPLICABLE" as const,
      reason: unfilled.error ?? "Native aggregate position metadata is incomplete",
      aggregate: null,
      ignored_unfilled_count: unfilled.ignored.length,
      ignored_unfilled: unfilled.ignored,
      realized_pnl: null,
      unrealized_pnl: null,
      net_pnl: null,
      fees: null,
      commission_reconciled: null,
      equity_complete: false,
      native_reconciled: null,
      points: null,
      cash: null,
      market_value: null,
      accounting_identity_reconciled: null,
    };
  const report = parsedReport.data,
    closed = report.positions.filter((p) => p.state === "Done" && p.volume > 0),
    open = report.positions.filter((p) => p.state !== "Done" && p.volume > 0);
  const aggregateNet = report.positions.reduce((s, p) => s + p.profit_abs, 0),
    aggregateFees = report.positions.reduce((s, p) => s + p.commission, 0);
  const aggregate = {
    closed_trades: closed.length,
    open_positions: open.length,
    ignored_unfilled_positions: report.positions.filter((p) => p.volume === 0).length,
    reported_net: report.statistics_full.profit_abs,
    position_net_sum: aggregateNet,
    position_commission_sum: aggregateFees,
    net_matches: Math.abs(aggregateNet - report.statistics_full.profit_abs) < 1e-6,
    commission_matches:
      report.statistics_full.commission === undefined
        ? null
        : Math.abs(aggregateFees - report.statistics_full.commission) < 0.001,
  };
  const unavailable = (reason: string) => ({
    status: "NOT_APPLICABLE" as const,
    reason,
    aggregate,
    ignored_unfilled_count: unfilled.ignored.length,
    ignored_unfilled: unfilled.ignored,
    realized_pnl: null,
    unrealized_pnl: null,
    net_pnl: null,
    fees: null,
    commission_reconciled: null,
    equity_complete: false,
    native_reconciled: null,
    points: null,
    cash: null,
    market_value: null,
    accounting_identity_reconciled: null,
  });
  if (unfilled.error) return unavailable(unfilled.error);
  if (report.cash_flows.length)
    return unavailable("Native cash movements require explicit normalized cash-flow ledger");
  const moneyPositions = reportSchema.parse(unfilled.raw).positions;
  if (moneyPositions.some((p) => !["Done", "Open"].includes(p.state)))
    return unavailable("Unknown native position state cannot be ignored");
  if (moneyPositions.some((p) => p.direction !== "Long"))
    return unavailable("Short or unknown position direction unsupported");
  if (!executions)
    return unavailable(
      "Exact MyTrades executions and execution-level commissions are absent; position aggregates are insufficient",
    );
  if (
    executions.provenance !== "OSENGINE_MYTRADES" ||
    executions.complete !== true ||
    (mode === "NATIVE_TESTER_UNITS_V1"
      ? executions.quantity_unit !== "NATIVE_TESTER_INSTRUMENT_UNITS" ||
        executions.commission_currency !== "NATIVE_TESTER_CURRENCY"
      : executions.quantity_unit !== "SHARES" || executions.commission_currency !== "RUB")
  )
    return unavailable(
      mode === "NATIVE_TESTER_UNITS_V1"
        ? "Verified complete native tester unit executions required"
        : "Verified complete share executions in RUB required",
    );
  const ids = new Set<string>(),
    fills: Fill[] = [];
  let fees = 0;
  for (const f of executions.fills) {
    if (
      !f.id ||
      ids.has(f.id) ||
      f.commission === null ||
      !Number.isFinite(f.commission) ||
      f.commission < 0 ||
      !Number.isFinite(f.quantity) ||
      f.quantity <= 0 ||
      !Number.isFinite(f.price) ||
      f.price <= 0 ||
      !["Buy", "Sell"].includes(f.side)
    )
      return unavailable("Invalid duplicate execution or missing commission");
    ids.add(f.id);
    fees += f.commission;
    fills.push({
      time: nativeMoscowTimestamp(f.time),
      symbol: f.symbol,
      quantity: f.quantity * (f.side === "Buy" ? 1 : -1),
      price: f.price,
      fee: f.commission,
    });
  }
  const normalized = marks.map((m) => {
    const time = nativeMoscowTimestamp(m.time),
      available = nativeMoscowTimestamp(m.available_at);
    if (Date.parse(available) > Date.parse(time))
      throw Error("Mark contains future unavailable candle close");
    return { time, prices: m.prices };
  });
  const equity = markToMarket(initialCapital, fills, normalized, report.statistics_full.profit_abs);
  const complete = equity.net_pnl !== null,
    last = equity.points.at(-1),
    commissionReconciled = Math.abs(fees - aggregateFees) < 1e-6 && aggregate.commission_matches !== false;
  const identity =
    complete && last?.equity !== null && last?.equity !== undefined && last.unrealized_pnl !== null
      ? Math.abs(last.equity - initialCapital - last.realized_pnl - last.unrealized_pnl) < 1e-6
      : null;
  return {
    status: "COMPUTED" as const,
    aggregate,
    ignored_unfilled_count: unfilled.ignored.length,
    ignored_unfilled: unfilled.ignored,
    realized_pnl: equity.unprocessed_fills ? null : equity.realized_pnl,
    unrealized_pnl: equity.unprocessed_fills ? null : equity.unrealized_pnl,
    net_pnl: equity.net_pnl,
    fees: equity.unprocessed_fills ? null : fees,
    commission_reconciled: equity.unprocessed_fills ? null : commissionReconciled,
    equity_complete: complete,
    native_reconciled: complete
      ? equity.reconciled && commissionReconciled && aggregate.net_matches && identity === true
      : null,
    points: equity.points,
    cash: complete && last ? last.cash : null,
    market_value:
      complete && last?.equity !== null && last?.equity !== undefined ? last.equity - last.cash : null,
    accounting_identity_reconciled: identity,
    unprocessed_fills: equity.unprocessed_fills,
    mark_observations: normalized.length,
    missing_mark_observations: equity.points.filter((p) => p.missing.length > 0).length,
  };
}

/** Candle labels are bar starts; closes become available only at the explicit end. */
export function auditNativeEquity(
  raw: unknown,
  options: {
    capital: number;
    ticker: string;
    timeframe: "Day" | "Hour1" | "Min30";
    candles: readonly {
      date: string;
      time: string;
      prices: readonly [number, number, number, number, number];
    }[];
    cutoff?: string;
    executions?: NativeExecutionEvidence | null;
    moexRubleSharesVerified?: boolean;
    ledgerMode?: NativeLedgerMode;
  },
) {
  const metadata = z.object({ tester_settings: z.object({ time_end: z.string() }) }).safeParse(raw);
  const cutoff = options.cutoff ?? (metadata.success ? metadata.data.tester_settings.time_end : null);
  if (cutoff === null) throw Error("Explicit historical cutoff is required");
  const cutoffMs = Date.parse(nativeMoscowTimestamp(cutoff));
  const duration = options.timeframe === "Day" ? 86400000 : options.timeframe === "Hour1" ? 3600000 : 1800000;
  const marks: NativeEquityMark[] = [];
  for (const bar of options.candles) {
    if (!/^\d{6}$/.test(bar.time)) throw Error("HHmmss candle label required");
    const local = `${bar.date}T${bar.time.slice(0, 2)}:${bar.time.slice(2, 4)}:${bar.time.slice(4, 6)}`;
    const end = Date.parse(nativeMoscowTimestamp(local)) + duration;
    if (end > cutoffMs) continue;
    const time = new Date(end).toISOString();
    marks.push({ time, available_at: time, prices: { [options.ticker]: bar.prices[3] } });
  }
  const automatic = normalizeNativeExecutions(
    raw,
    options.ticker,
    options.moexRubleSharesVerified === true,
    options.ledgerMode,
  );
  const evidence = nativeEquityEvidence(
    raw,
    options.capital,
    marks,
    options.executions ?? automatic.executions,
    options.ledgerMode,
  );
  const closedPnl =
    evidence.status === "COMPUTED" && evidence.unprocessed_fills === 0 ? automatic.closed_net_pnl : null;
  const marked =
    evidence.points === null
      ? null
      : financialMetrics(
          [options.capital, ...evidence.points.map((p) => p.equity)],
          options.timeframe === "Day" ? 252 : options.timeframe === "Hour1" ? 252 * 9 : 252 * 18,
          closedPnl,
        );
  return {
    ...evidence,
    fee_basis: options.executions ? "EXPLICIT_EXECUTION_FEES" : automatic.fee_basis,
    quantity_basis: options.executions ? "EXPLICIT_SHARE_QUANTITY" : automatic.quantity_basis,
    execution_normalization_reason: automatic.reason,
    position_inventories: "position_inventories" in automatic ? automatic.position_inventories : null,
    metrics: marked,
    metrics_status: "PROVISIONAL_CALENDAR_AND_CORPORATE_ACTIONS_UNVERIFIED",
    confirmed_drawdown: null,
    mark_basis: "MOEX_MOSCOW_BAR_END_NO_CARRY_FORWARD",
    cutoff: new Date(cutoffMs).toISOString(),
    available_marks: marks.length,
    excluded_incomplete_bars: options.candles.length - marks.length,
  };
}

/** Supported stock cash commission model, verified against each native position total. */
export function normalizeNativeExecutions(
  raw: unknown,
  ticker: string,
  moexRubleSharesVerified: boolean,
  mode?: NativeLedgerMode,
) {
  const unfilled = verifiedUnfilled(raw);
  const unavailable = (reason: string) => ({
    executions: null,
    fee_basis: null,
    quantity_basis: null,
    closed_net_pnl: null,
    ignored_unfilled_count: unfilled.ignored.length,
    ignored_unfilled: unfilled.ignored,
    reason,
  });
  if (unfilled.error) return unavailable(unfilled.error);
  if (mode !== "NATIVE_TESTER_UNITS_V1" && !moexRubleSharesVerified)
    return unavailable("MOEX RUB share dataset/timezone provenance has not been explicitly verified");
  const numeric = z.number().finite();
  const parsed = z
    .object({
      positions: z.array(
        z.object({
          number: numeric.int(),
          bot_name: z.string(),
          security_name: z.string(),
          direction: z.literal("Long"),
          state: z.enum(["Done", "Open"]),
          volume: numeric.nonnegative(),
          commission: numeric.nonnegative(),
          profit_abs: numeric.optional(),
        }),
      ),
      execution_export: z.object({
        schema_version: z.literal(1),
        provenance: z.literal("OSENGINE_MYTRADES"),
        complete: z.literal(true),
        rows: z.array(
          z.object({
            execution_id: z.string(),
            position_ref: z.string(),
            position_symbol: z.string(),
            side: z.enum(["Buy", "Sell"]),
            time_native: z.string(),
            native_quantity: numeric.positive(),
            shares_quantity: numeric.positive().nullable(),
            instrument_quantity: numeric.positive().optional(),
            lot_size: numeric.positive(),
            money_per_price_unit: numeric,
            price: numeric.positive(),
          }),
        ),
        position_commissions: z.array(
          z.object({
            position_ref: z.string(),
            number: numeric.int(),
            bot_name: z.string(),
            symbol: z.string(),
            position_state: z.enum(["Done", "Open"]),
            open_native_quantity: numeric.nonnegative(),
            max_native_quantity: numeric.nonnegative(),
            lot_size: numeric.positive(),
            security_lot_size: numeric.positive(),
            security_type: z.string(),
            money_per_price_unit: numeric,
            position_commission_total: numeric.nonnegative(),
            commission_type: z.enum(["Percent", "None"]),
            commission_value: numeric.nonnegative(),
          }),
        ),
      }),
    })
    .safeParse(unfilled.raw);
  if (!parsed.success)
    return unavailable("Missing, incomplete or unsupported native execution export metadata");
  const e = parsed.data.execution_export,
    byPosition = new Map(e.position_commissions.map((p) => [p.position_ref, p]));
  if (byPosition.size !== e.position_commissions.length)
    return unavailable("Duplicate position commission metadata");
  const identity = (p: { number: number; bot_name: string; symbol: string }) =>
    JSON.stringify([p.number, p.bot_name, p.symbol]);
  const reported = new Map(
    parsed.data.positions.map((p) => [identity({ ...p, symbol: p.security_name }), p]),
  );
  if (reported.size !== parsed.data.positions.length || reported.size !== e.position_commissions.length)
    return unavailable("Position coverage mismatch between executions and native report");
  const metadataIdentities = new Set<string>(),
    positionInventories: {
      position_ref: string;
      max_native_quantity: number;
      total_open_native_quantity: number;
      total_close_native_quantity: number;
      peak_native_inventory: number;
      open_native_quantity: number;
      native_max_volume_basis: "SUM_EXECUTED_OPEN_ORDERS";
    }[] = [];
  for (const p of e.position_commissions) {
    const key = identity(p),
      r = reported.get(key);
    if (
      metadataIdentities.has(key) ||
      !r ||
      r.state !== p.position_state ||
      Math.abs(r.volume - p.max_native_quantity) > 1e-8 ||
      Math.abs(r.commission - p.position_commission_total) > 1e-6
    )
      return unavailable("Position metadata does not match native report");
    metadataIdentities.add(key);
    const rows = e.rows
      .filter((row) => row.position_ref === p.position_ref)
      .sort(
        (a, b) =>
          Date.parse(nativeMoscowTimestamp(a.time_native)) - Date.parse(nativeMoscowTimestamp(b.time_native)),
      );
    let buys = 0,
      sells = 0,
      inventory = 0,
      peakInventory = 0;
    for (const row of rows) {
      if (row.side === "Buy") {
        buys += row.native_quantity;
        inventory += row.native_quantity;
      } else {
        sells += row.native_quantity;
        inventory -= row.native_quantity;
      }
      if (inventory < -1e-8) return unavailable("Execution inventory turns negative");
      peakInventory = Math.max(peakInventory, inventory);
    }
    if (
      Math.abs(buys - p.max_native_quantity) > 1e-8 ||
      Math.abs(inventory - p.open_native_quantity) > 1e-8 ||
      (p.position_state === "Done" && inventory > 1e-8)
    )
      return unavailable("Executed buy/sell volumes do not cover native position inventory");
    positionInventories.push({
      position_ref: p.position_ref,
      max_native_quantity: p.max_native_quantity,
      total_open_native_quantity: buys,
      total_close_native_quantity: sells,
      peak_native_inventory: peakInventory,
      open_native_quantity: inventory,
      native_max_volume_basis: "SUM_EXECUTED_OPEN_ORDERS",
    });
  }

  const totals = new Map<string, number>(),
    fills: NativeExecutionEvidence["fills"] = [];
  for (const row of e.rows) {
    const p = byPosition.get(row.position_ref);
    if (
      !p ||
      p.symbol !== row.position_symbol ||
      p.symbol.replace(/\.txt$/, "") !== ticker ||
      !["stock", "stocks", "none"].includes(p.security_type.toLowerCase()) ||
      p.money_per_price_unit !== 1 ||
      row.money_per_price_unit !== 1 ||
      p.lot_size !== p.security_lot_size ||
      row.lot_size !== p.lot_size ||
      (row.shares_quantity !== null &&
        Math.abs(row.native_quantity * row.lot_size - row.shares_quantity) > 1e-8)
    )
      return unavailable("Unknown stock currency/quantity multiplier or inconsistent security metadata");
    const quantity = row.native_quantity * row.lot_size;
    if (
      mode === "NATIVE_TESTER_UNITS_V1" &&
      (row.instrument_quantity === undefined ||
        Math.abs(row.instrument_quantity - quantity) > 1e-8 ||
        (p.security_type.toLowerCase() === "none"
          ? p.lot_size !== 1 || row.shares_quantity !== null
          : row.shares_quantity === null))
    )
      return unavailable(
        "Native tester units mode requires consistent instrument quantities with unclassified lot1 or explicitly classified stock evidence",
      );
    if (
      row.shares_quantity === null &&
      (p.security_type.toLowerCase() !== "none" ||
        row.instrument_quantity === undefined ||
        Math.abs(row.instrument_quantity - quantity) > 1e-8)
    )
      return unavailable(
        "Missing share quantity requires verified MOEX stock provenance and matching native instrument quantity",
      );
    if (row.instrument_quantity !== undefined && Math.abs(row.instrument_quantity - quantity) > 1e-8)
      return unavailable("Inconsistent native instrument quantity");
    const commission = p.commission_type === "None" ? 0 : (quantity * row.price * p.commission_value) / 100;
    totals.set(p.position_ref, (totals.get(p.position_ref) ?? 0) + commission);
    fills.push({
      id: row.execution_id,
      time: row.time_native,
      symbol: ticker,
      side: row.side,
      quantity,
      price: row.price,
      commission,
    });
  }
  for (const p of e.position_commissions)
    if (Math.abs((totals.get(p.position_ref) ?? 0) - p.position_commission_total) > 1e-6)
      return unavailable("Executed-turnover commission does not reconcile with native position total");
  const closedPnl: number[] = [];
  let closedPnlComplete = true;
  for (const p of e.position_commissions) {
    if (p.position_state !== "Done" || p.max_native_quantity === 0) continue;
    const actual =
      e.rows
        .filter((r) => r.position_ref === p.position_ref)
        .reduce(
          (net, r) => net + (r.side === "Sell" ? 1 : -1) * r.native_quantity * r.lot_size * r.price,
          0,
        ) - (totals.get(p.position_ref) ?? 0);
    const r = reported.get(identity(p))!;
    if (r.profit_abs === undefined) {
      closedPnlComplete = false;
      continue;
    }
    if (Math.abs(actual - r.profit_abs) > 1e-6)
      return unavailable("Executed closed-position PnL does not reconcile with native position result");
    closedPnl.push(actual);
  }
  const executions: LedgerExecutionEvidence =
    mode === "NATIVE_TESTER_UNITS_V1"
      ? {
          provenance: "OSENGINE_MYTRADES",
          complete: true,
          quantity_unit: "NATIVE_TESTER_INSTRUMENT_UNITS",
          commission_currency: "NATIVE_TESTER_CURRENCY",
          fills,
        }
      : {
          provenance: "OSENGINE_MYTRADES",
          complete: true,
          quantity_unit: "SHARES",
          commission_currency: "RUB",
          fills,
        };
  return {
    executions,
    fee_basis: "VERIFIED_PERCENT_MODEL",
    quantity_basis:
      mode === "NATIVE_TESTER_UNITS_V1"
        ? "VERIFIED_NATIVE_TESTER_INSTRUMENT_UNITS"
        : "VERIFIED_MOEX_SHARE_DATASET_NATIVE_LOT",
    closed_net_pnl: closedPnlComplete ? closedPnl : null,
    position_inventories: positionInventories,
    ignored_unfilled_count: unfilled.ignored.length,
    ignored_unfilled: unfilled.ignored,
    reason: null,
  };
}
