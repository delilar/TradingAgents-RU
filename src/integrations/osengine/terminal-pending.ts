// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { auditNativeEquity, nativeMoscowTimestamp } from "./native-equity.js";
import { auditTerminalReconciliation, type TerminalCandleContext } from "./terminal-reconciliation.js";

const num = z.number().finite(),
  positive = num.positive(),
  nonnegative = num.nonnegative(),
  text = z.string().min(1);
const near = (a: number, b: number, tolerance = 1e-8) => Math.abs(a - b) <= tolerance;
const securityType = z.enum(["None", "Stock"]),
  lot = positive.int();
const nativeUnits = {
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
  lot_size: lot,
  price_step: positive,
  price_step_cost: positive,
  money_per_price_unit: z.literal(1),
};
const identity = {
  position_ref: text,
  position_number_native: num.int(),
  bot_name: text,
  position_symbol: text,
  leg: z.enum(["open", "close"]),
  side: z.enum(["Buy", "Sell"]),
  order_number_user_native: num.int(),
  order_number_market_native: text,
};
const order = z.object({
  ...identity,
  ...nativeUnits,
  order_ref: text,
  time_create_native: text,
  time_create_kind: z.literal("Unspecified"),
  security_lot_size: lot,
  security_type: securityType,
  type_order: text,
  is_stop_or_profit: z.boolean(),
  state: z.enum(["Done", "Active"]),
  price: positive,
  requested_native_quantity: positive,
  executed_native_quantity: nonnegative,
  requested_instrument_quantity: positive,
  executed_instrument_quantity: nonnegative,
  requested_shares_quantity: positive.nullable(),
  executed_shares_quantity: nonnegative.nullable(),
});
const row = z.object({
  ...identity,
  ...nativeUnits,
  order_ref: text,
  execution_id: text,
  trade_number_native: text,
  trade_parent_order_native: text,
  trade_position_native: text,
  symbol: text,
  time_native: text,
  date_time_kind: z.literal("Unspecified"),
  native_quantity: positive,
  signed_native_quantity: num,
  instrument_quantity: positive,
  shares_quantity: positive.nullable(),
  signed_shares_quantity: num.nullable(),
  price: positive,
  commission: z.null(),
  fee_provenance: z.literal("POSITION_CUMULATIVE_ONLY"),
});
const position = z.object({
  number: num.int(),
  bot_name: text,
  security_name: text,
  direction: z.literal("Long"),
  state: z.enum(["Done", "Opening"]),
  open_time: text,
  close_time: text,
  entry_price: positive,
  close_price: nonnegative,
  volume: nonnegative,
  commission: nonnegative,
  profit_abs: num,
});
const metadata = z.object({
  position_ref: text,
  number: num.int(),
  bot_name: text,
  symbol: text,
  position_state: z.enum(["Done", "Opening"]),
  open_native_quantity: nonnegative,
  max_native_quantity: nonnegative,
  lot_size: lot,
  security_lot_size: lot,
  security_type: securityType,
  price_step: positive,
  price_step_cost: positive,
  money_per_price_unit: z.literal(1),
  position_commission_total: nonnegative,
  commission_provenance: z.literal("NATIVE_POSITION_COMMISSION_TOTAL_NOT_PER_FILL"),
  commission_type: z.enum(["Percent", "None"]),
  commission_value: nonnegative,
});
const evidenceSchema = z.object({
  tester_settings: z.object({ time_start: text, time_end: text, start_portfolio: positive }),
  cash_flows: z.array(z.unknown()).length(0),
  statistics_full: z.object({ profit_abs: num, commission: nonnegative }),
  positions: z.array(position).min(1),
  execution_export: z.object({
    schema_version: z.literal(1),
    provenance: z.literal("OSENGINE_MYTRADES"),
    complete: z.literal(true),
    issues: z.array(z.unknown()).length(0),
    orders_provenance: z.literal("NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED"),
    requested_end_native: text,
    cutoff_native: text,
    cutoff_date_time_kind: z.literal("Unspecified"),
    cash_flows: z.array(z.unknown()).length(0),
    commission_currency: z.null(),
    rows: z.array(row),
    orders: z.array(order).min(1),
    position_commissions: z.array(metadata).min(1),
  }),
});

export type TerminalPendingNativeOptions = TerminalCandleContext & { capital: number };
export const TERMINAL_PENDING_NATIVE_RULE = "OSENGINE_TERMINAL_PENDING_NATIVE_V1" as const;
const basis = {
  rule_version: TERMINAL_PENDING_NATIVE_RULE,
  market_units_certified: false,
  market_currency_certified: false,
  quantity_unit: "NATIVE_TESTER_INSTRUMENT_UNITS",
  currency_unit: "NATIVE_TESTER_CURRENCY",
  primary_metrics_changed: false,
} as const;
const fail = (reason: string) => ({
  ...basis,
  status: "NOT_APPLICABLE" as const,
  reason,
  equity: null,
  terminal_reconciliation: null,
  pending_orders: [],
});
const same = (a: unknown, b: unknown) => a === b;
const key = (p: { number: number; bot_name: string; symbol: string }) =>
  JSON.stringify([p.number, p.bot_name, p.symbol]);
const wallclock = (value: string) => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?$/.test(value))
    throw Error("Expected native wall-clock timestamp");
  // The legacy ledger uses millisecond timestamps. Refuse precision it cannot preserve.
  if (/\.\d{3}\d*[1-9]\d*$/.test(value))
    throw Error("Native timestamp has unsupported sub-millisecond precision");
  const ms = Date.parse(nativeMoscowTimestamp(value));
  if (new Date(ms + 3 * 3600000).toISOString().slice(0, 19) !== value.slice(0, 19))
    throw Error("Invalid native wall-clock date or time");
  return ms;
};

/** Separate diagnostic for an all-closed ledger plus active, entirely unfilled opening orders
 * created exactly at requested cutoff. Does not certify MOEX shares, RUB, or exchange readiness.
 * Historical snapshots and the original assessment are never modified. */
export function auditTerminalPendingNativeV1(raw: unknown, options: TerminalPendingNativeOptions) {
  try {
    const parsed = evidenceSchema.safeParse(raw);
    if (!parsed.success)
      return fail("Complete native order, execution, position, fee, and cash-flow evidence required");
    const r = parsed.data,
      e = r.execution_export;
    const start = wallclock(r.tester_settings.time_start),
      cutoff = wallclock(r.tester_settings.time_end),
      snapshot = wallclock(e.cutoff_native);
    if (
      wallclock(e.requested_end_native) !== cutoff ||
      snapshot < cutoff ||
      start >= cutoff ||
      !near(options.capital, r.tester_settings.start_portfolio) ||
      options.time_zone !== "Europe/Moscow" ||
      options.timestamp_basis !== "bar_start"
    )
      return fail("Requested interval, snapshot time, initial capital or candle time provenance mismatch");
    const positions = new Map(r.positions.map((p) => [key({ ...p, symbol: p.security_name }), p]));
    const commissions = new Map(e.position_commissions.map((m) => [m.position_ref, m]));
    const orders = new Map(e.orders.map((o) => [o.order_ref, o]));
    if (
      positions.size !== r.positions.length ||
      commissions.size !== e.position_commissions.length ||
      positions.size !== commissions.size ||
      new Set(e.position_commissions.map(key)).size !== positions.size ||
      orders.size !== e.orders.length ||
      new Set(e.orders.map((o) => JSON.stringify([o.bot_name, o.order_number_user_native]))).size !==
        orders.size ||
      new Set(e.orders.map((o) => JSON.stringify([o.bot_name, o.order_number_market_native]))).size !==
        orders.size ||
      new Set(e.rows.map((f) => f.execution_id)).size !== e.rows.length ||
      new Set(e.rows.map((f) => JSON.stringify([f.bot_name, f.trade_number_native]))).size !== e.rows.length
    )
      return fail("Duplicate or incomplete native position/order/execution identities");
    if (
      new Set(
        e.position_commissions.map((m) =>
          JSON.stringify([
            m.symbol,
            m.security_type,
            m.lot_size,
            m.security_lot_size,
            m.price_step,
            m.price_step_cost,
            m.money_per_price_unit,
          ]),
        ),
      ).size !== 1
    )
      return fail("Inconsistent native security or lot metadata across positions");
    const fillsByOrder = new Map<string, z.infer<typeof row>[]>();
    for (const f of e.rows) {
      const o = orders.get(f.order_ref);
      if (
        !o ||
        !Object.keys(identity).every((k) => same(f[k as keyof typeof f], o[k as keyof typeof o])) ||
        f.symbol !== f.position_symbol ||
        f.trade_parent_order_native !== o.order_number_market_native ||
        f.trade_position_native !== String(o.position_number_native) ||
        f.price_step !== o.price_step ||
        f.price_step_cost !== o.price_step_cost ||
        f.lot_size !== o.lot_size ||
        !near(f.instrument_quantity, f.native_quantity * f.lot_size) ||
        (o.security_type === "None"
          ? f.shares_quantity !== null || f.signed_shares_quantity !== null
          : f.shares_quantity === null ||
            f.signed_shares_quantity === null ||
            !near(f.shares_quantity, f.instrument_quantity) ||
            !near(f.signed_shares_quantity, f.signed_native_quantity * f.lot_size)) ||
        !near(f.signed_native_quantity, (f.side === "Buy" ? 1 : -1) * f.native_quantity) ||
        wallclock(f.time_native) < wallclock(o.time_create_native) ||
        wallclock(f.time_native) > cutoff
      )
        return fail("Unlinked, inconsistent, earlier-than-order or post-cutoff MyTrade");
      const list = fillsByOrder.get(f.order_ref) ?? [];
      list.push(f);
      fillsByOrder.set(f.order_ref, list);
    }
    const ordersByPosition = new Map<string, z.infer<typeof order>[]>();
    for (const o of e.orders) {
      const m = commissions.get(o.position_ref);
      const t = wallclock(o.time_create_native);
      if (
        !m ||
        o.position_number_native !== m.number ||
        o.bot_name !== m.bot_name ||
        o.position_symbol !== m.symbol ||
        o.price_step !== m.price_step ||
        o.price_step_cost !== m.price_step_cost ||
        !near(o.price_step_cost, o.price_step) ||
        o.lot_size !== m.lot_size ||
        o.security_lot_size !== m.security_lot_size ||
        o.security_type !== m.security_type ||
        m.lot_size !== m.security_lot_size ||
        (m.security_type === "None" && m.lot_size !== 1) ||
        !near(o.requested_instrument_quantity, o.requested_native_quantity * o.lot_size) ||
        !near(o.executed_instrument_quantity, o.executed_native_quantity * o.lot_size) ||
        (o.security_type === "None"
          ? o.requested_shares_quantity !== null || o.executed_shares_quantity !== null
          : o.requested_shares_quantity === null ||
            o.executed_shares_quantity === null ||
            !near(o.requested_shares_quantity, o.requested_instrument_quantity) ||
            !near(o.executed_shares_quantity, o.executed_instrument_quantity)) ||
        o.executed_native_quantity > o.requested_native_quantity ||
        !near(
          o.executed_native_quantity,
          (fillsByOrder.get(o.order_ref) ?? []).reduce((n, f) => n + f.native_quantity, 0),
        ) ||
        o.side !== (o.leg === "open" ? "Buy" : "Sell") ||
        t < start ||
        t > cutoff
      )
        return fail("Native order identity, quantity, time, or execution coverage mismatch");
      if (o.state === "Done" && !near(o.requested_native_quantity, o.executed_native_quantity))
        return fail("Done order has residual unfilled quantity");
      const list = ordersByPosition.get(o.position_ref) ?? [];
      list.push(o);
      ordersByPosition.set(o.position_ref, list);
    }
    const pendingOrders = [];
    const pendingRefs = new Set<string>();
    for (const m of e.position_commissions) {
      const p = positions.get(key(m)),
        linked = ordersByPosition.get(m.position_ref) ?? [];
      if (
        !p ||
        p.state !== m.position_state ||
        p.security_name.replace(/\.txt$/, "") !== options.ticker ||
        !linked.length ||
        !near(p.volume, m.max_native_quantity) ||
        !near(p.commission, m.position_commission_total) ||
        wallclock(p.open_time) < start ||
        wallclock(p.open_time) > cutoff ||
        wallclock(p.close_time) < wallclock(p.open_time) ||
        wallclock(p.close_time) > cutoff
      )
        return fail("Position metadata does not match reported position and linked orders");
      if (p.state === "Done") {
        if (linked.some((o) => o.state !== "Done") || p.volume <= 0 || m.open_native_quantity !== 0)
          return fail("Nonterminal money position requires another accounting rule");
        const fills = linked.flatMap((o) => fillsByOrder.get(o.order_ref) ?? []);
        const buys = fills.filter((f) => f.leg === "open"),
          sells = fills.filter((f) => f.leg === "close");
        if (
          !buys.length ||
          !sells.length ||
          Math.min(...buys.map((f) => wallclock(f.time_native))) !== wallclock(p.open_time) ||
          Math.max(...sells.map((f) => wallclock(f.time_native))) !== wallclock(p.close_time)
        )
          return fail("Executed position entry/exit timestamps do not reconcile");
        const averagePrice = (items: typeof fills) =>
          items.reduce((n, f) => n + f.price * f.native_quantity, 0) /
          items.reduce((n, f) => n + f.native_quantity, 0);
        if (!near(averagePrice(buys), p.entry_price) || !near(averagePrice(sells), p.close_price))
          return fail("Executed position entry/exit prices do not reconcile");
        continue;
      }
      if (
        linked.length !== 1 ||
        p.volume !== 0 ||
        p.profit_abs !== 0 ||
        p.commission !== 0 ||
        p.close_price !== 0 ||
        m.max_native_quantity !== 0 ||
        m.open_native_quantity !== 0 ||
        m.position_commission_total !== 0 ||
        wallclock(p.open_time) !== cutoff ||
        wallclock(p.close_time) !== cutoff
      )
        return fail(
          "Opening position does not demonstrate zero inventory, gains, fees and one terminal order",
        );
      const o = linked[0]!;
      if (
        o.state !== "Active" ||
        o.leg !== "open" ||
        o.type_order !== "Market" ||
        o.is_stop_or_profit ||
        wallclock(o.time_create_native) !== cutoff ||
        o.executed_native_quantity !== 0 ||
        fillsByOrder.has(o.order_ref) ||
        !near(p.entry_price, o.price)
      )
        return fail("Opening position is not a verified zero-fill active terminal Market order");
      pendingRefs.add(m.position_ref);
      pendingOrders.push({
        position_ref: m.position_ref,
        position_number: m.number,
        bot_name: m.bot_name,
        symbol: m.symbol,
        order_ref: o.order_ref,
        state: o.state,
        order_created_at: new Date(cutoff).toISOString(),
        requested_native_quantity: o.requested_native_quantity,
        executed_native_quantity: 0,
        unfilled_native_quantity: o.requested_native_quantity,
        requested_instrument_quantity: o.requested_instrument_quantity,
        unfilled_instrument_quantity: o.requested_instrument_quantity,
        order_price: o.price,
        requested_notional_native: o.requested_instrument_quantity * o.price,
        reserved_cash_native: null,
        reservation_evidence: "NOT_EXPORTED",
        cash_effect_native: 0,
        equity_effect_native: 0,
        fees_native: 0,
        inventory_native: 0,
        shares_quantity: null,
        reported_native_shares_quantity: o.requested_shares_quantity,
        native_lot_size: o.lot_size,
        native_security_type: o.security_type,
      });
    }
    if (!pendingOrders.length) return fail("No verified active terminal opening order");
    for (const c of options.candles)
      if (/^\d{6}$/.test(c.time))
        wallclock(`${c.date}T${c.time.slice(0, 2)}:${c.time.slice(2, 4)}:${c.time.slice(4)}`);
    const positionFees = r.positions.reduce((n, p) => n + p.commission, 0);
    if (!near(positionFees, r.statistics_full.commission, 0.000050001))
      return fail("Native reported commission differs from position totals beyond four-decimal rounding");
    if (
      options.candles.some(
        (c) =>
          !/^\d{6}$/.test(c.time) ||
          c.prices.length !== 5 ||
          !c.prices.every(Number.isFinite) ||
          Math.min(...c.prices.slice(0, 4)) <= 0 ||
          c.prices[4] < 0 ||
          c.prices[2] > Math.min(c.prices[0], c.prices[3]) ||
          c.prices[1] < Math.max(c.prices[0], c.prices[3]),
      )
    )
      return fail("Invalid terminal candle provenance or OHLCV");
    const original = raw as Record<string, unknown>,
      originalExport = original.execution_export as Record<string, unknown>;
    const filtered = {
      ...original,
      positions: (original.positions as Record<string, unknown>[]).filter((p) => p.state !== "Opening"),
      execution_export: {
        ...originalExport,
        position_commissions: (originalExport.position_commissions as Record<string, unknown>[]).filter(
          (m) => !pendingRefs.has(String(m.position_ref)),
        ),
        orders: (originalExport.orders as Record<string, unknown>[]).filter(
          (o) => !pendingRefs.has(String(o.position_ref)),
        ),
      },
    };
    const duration =
      options.timeframe === "Day" ? 86400000 : options.timeframe === "Hour1" ? 3600000 : 1800000;
    const terminalBars = options.candles.filter(
      (c) =>
        wallclock(`${c.date}T${c.time.slice(0, 2)}:${c.time.slice(2, 4)}:${c.time.slice(4)}`) + duration ===
        cutoff,
    );
    if (terminalBars.length !== 1) return fail("No unique exact completed terminal candle");
    const equity = auditNativeEquity(filtered, {
      capital: options.capital,
      ticker: options.ticker,
      timeframe: options.timeframe,
      candles: options.candles,
      ledgerMode: "NATIVE_TESTER_UNITS_V1",
    });
    const last = equity.points?.at(-1);
    if (
      equity.status !== "COMPUTED" ||
      !equity.equity_complete ||
      !equity.native_reconciled ||
      !equity.commission_reconciled ||
      !equity.accounting_identity_reconciled ||
      equity.unprocessed_fills !== 0 ||
      !last ||
      Date.parse(last.time) !== cutoff ||
      last.holdings.length ||
      equity.market_value !== 0 ||
      equity.cash === null ||
      last.equity === null ||
      !near(equity.cash, last.equity, 1e-6)
    )
      return fail(
        equity.execution_normalization_reason ??
          "Cash, fees, PnL, inventory or exact causal terminal equity mark does not reconcile",
      );
    const terminal = auditTerminalReconciliation(filtered, equity, options);
    if (terminal.status !== "IDENTICAL" || !terminal.native_reconciled)
      return fail("Terminal mark does not reconcile");
    return {
      ...basis,
      status: "COMPUTED" as const,
      reason: null,
      pending_orders: pendingOrders,
      requested_cutoff: new Date(cutoff).toISOString(),
      native_snapshot_time: new Date(snapshot).toISOString(),
      pending_order_count: pendingOrders.length,
      native_order_count: e.orders.length,
      native_execution_count: e.rows.length,
      position_count: r.positions.length,
      money_position_count: r.positions.length - pendingRefs.size,
      causal_terminal_mark: {
        price: terminalBars[0]!.prices[3],
        available_at: new Date(cutoff).toISOString(),
        open_label: new Date(cutoff - duration).toISOString(),
        price_basis: "COMPLETED_NATIVE_CANDLE",
      },
      equity: {
        ...equity,
        market_units_certified: false,
        market_currency_certified: false,
        quantity_unit: basis.quantity_unit,
        currency_unit: basis.currency_unit,
      },
      terminal_reconciliation: {
        ...terminal,
        rule_version: TERMINAL_PENDING_NATIVE_RULE,
        verified_pending_count: pendingOrders.length,
        market_units_certified: false,
      },
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Invalid native terminal evidence");
  }
}
