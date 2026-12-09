// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { nativeMoscowTimestamp, verifiedUnfilled } from "./native-equity.js";

const num = z.number().finite();
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-6;
export type TerminalCandleContext = {
  ticker: string;
  timeframe: "Day" | "Hour1" | "Min30";
  time_zone: "Europe/Moscow";
  timestamp_basis: "bar_start";
  candles: readonly {
    date: string;
    time: string;
    prices: readonly [number, number, number, number, number];
  }[];
};
/** Diagnostic attribution only. It never rewrites primary equity or blesses unavailable closes. */
export function auditTerminalReconciliation(
  raw: unknown,
  independent: unknown,
  context: TerminalCandleContext,
) {
  const unfilled = verifiedUnfilled(raw);
  const base = {
    ignored_unfilled_count: unfilled.ignored.length,
    ignored_unfilled: unfilled.ignored,
    rule_version: "OSENGINE_TERMINAL_CLOSE_ATTRIBUTION_V1",
    primary_metrics_changed: false,
    native_reconciled: false,
  };
  const unavailable = (reason: string) => ({ ...base, status: "UNEXPLAINED", reason });
  if (unfilled.error) return unavailable(unfilled.error);
  const report = z
    .object({
      statistics_full: z.object({ profit_abs: num }),
      cash_flows: z.array(z.unknown()),
      positions: z.array(
        z.object({
          number: num,
          bot_name: z.string(),
          security_name: z.string(),
          direction: z.literal("Long"),
          state: z.enum(["Done", "Open"]),
          entry_price: num,
          profit_abs: num,
          commission: num,
        }),
      ),
      execution_export: z.object({
        complete: z.literal(true),
        cutoff_native: z.string(),
        requested_end_native: z.string(),
        position_commissions: z.array(
          z.object({
            number: num,
            bot_name: z.string(),
            symbol: z.string(),
            position_state: z.string(),
            open_native_quantity: num,
            max_native_quantity: num,
            lot_size: num,
            money_per_price_unit: num,
            position_commission_total: num,
          }),
        ),
      }),
    })
    .safeParse(unfilled.raw);
  const audit = z
    .object({
      status: z.literal("COMPUTED"),
      equity_complete: z.literal(true),
      native_reconciled: z.boolean(),
      net_pnl: num,
      realized_pnl: num,
      fees: num,
      fee_basis: z.literal("VERIFIED_PERCENT_MODEL"),
      cutoff: z.string(),
      points: z.array(z.object({ time: z.string(), equity: num, unrealized_pnl: num })),
    })
    .safeParse(independent);
  if (!report.success || !audit.success)
    return unavailable("Complete verified native and independent evidence required");
  if (context.time_zone !== "Europe/Moscow" || context.timestamp_basis !== "bar_start")
    return unavailable("Explicit MOEX bar-start provenance required");
  const r = report.data,
    a = audit.data,
    last = a.points.at(-1);
  if (!last || r.cash_flows.length)
    return unavailable("Missing marked terminal point or unsupported cash movements");
  const cutoff = Date.parse(nativeMoscowTimestamp(a.cutoff)),
    nativeTime = Date.parse(nativeMoscowTimestamp(r.execution_export.cutoff_native)),
    requested = Date.parse(nativeMoscowTimestamp(r.execution_export.requested_end_native));
  if (cutoff !== requested || Date.parse(last.time) !== cutoff)
    return unavailable("Causal terminal mark must equal requested cutoff");
  const duration = context.timeframe === "Day" ? 86400000 : context.timeframe === "Hour1" ? 3600000 : 1800000;
  const bars = context.candles.map((c) => {
    if (!/^\d{6}$/.test(c.time) || !c.prices.every(Number.isFinite)) throw Error("Invalid terminal candle");
    const start = Date.parse(
      nativeMoscowTimestamp(`${c.date}T${c.time.slice(0, 2)}:${c.time.slice(2, 4)}:${c.time.slice(4)}`),
    );
    return { start, end: start + duration, close: c.prices[3] };
  });
  const completed = bars
    .filter((b) => b.end <= cutoff)
    .sort((x, y) => x.end - y.end)
    .at(-1);
  if (!completed || completed.end !== cutoff)
    return unavailable("No exact completed candle at requested cutoff");
  const open = r.positions.filter((p) => p.state === "Open");
  if (open.length === 0)
    return near(a.net_pnl, r.statistics_full.profit_abs)
      ? { ...base, status: "IDENTICAL", native_reconciled: true, delta: 0 }
      : unavailable("No open positions to explain terminal price difference");
  const components = [];
  let attribution = 0,
    openFees = 0;
  for (const p of open) {
    const m = r.execution_export.position_commissions.filter(
      (m) => m.number === p.number && m.bot_name === p.bot_name && m.symbol === p.security_name,
    );
    if (
      m.length !== 1 ||
      m[0]!.position_state !== "Open" ||
      m[0]!.money_per_price_unit !== 1 ||
      p.security_name.replace(/\.txt$/, "") !== context.ticker
    )
      return unavailable("Open-position identity or monetary units are unverified");
    if (!near(m[0]!.max_native_quantity, m[0]!.open_native_quantity))
      return unavailable("Partial close or scale history requires a dedicated terminal attribution rule");
    const quantity = m[0]!.open_native_quantity * m[0]!.lot_size;
    if (!(quantity > 0) || !near(p.commission, m[0]!.position_commission_total))
      return unavailable("Invalid open quantity or fee evidence");
    const implied = p.entry_price + (p.profit_abs + p.commission) / quantity;
    const matches = bars.filter(
      (b) => b.start <= nativeTime && b.end > nativeTime && b.end > cutoff && near(b.close, implied),
    );
    if (matches.length !== 1)
      return unavailable("Native implied mark does not uniquely match incomplete terminal candle");
    const terminal = matches[0]!,
      delta = quantity * (implied - completed.close);
    attribution += delta;
    openFees += p.commission;
    components.push({
      position_number: p.number,
      quantity,
      causal_price: completed.close,
      native_implied_price: implied,
      delta,
      terminal_bar_start: new Date(terminal.start).toISOString(),
      terminal_bar_available_at: new Date(terminal.end).toISOString(),
      terminal_close_causally_available: false,
    });
  }
  const realized =
    r.positions.filter((p) => p.state === "Done").reduce((sum, p) => sum + p.profit_abs, 0) - openFees;
  const reportedFees = r.positions.reduce((sum, p) => sum + p.commission, 0),
    observedDelta = r.statistics_full.profit_abs - a.net_pnl;
  if (!near(realized, a.realized_pnl) || !near(reportedFees, a.fees) || !near(attribution, observedDelta))
    return unavailable("Fees, realized PnL or residual delta prevent unique price attribution");
  return {
    ...base,
    status: "EXPLAINED_NONCAUSAL_TERMINAL_MARK",
    delta: observedDelta,
    attributed_delta: attribution,
    residual: observedDelta - attribution,
    native_snapshot_time: new Date(nativeTime).toISOString(),
    requested_cutoff: new Date(requested).toISOString(),
    snapshot_after_requested_cutoff: nativeTime > requested,
    components,
  };
}
