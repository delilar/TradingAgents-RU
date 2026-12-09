// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { executionCost, positionSize } from "./quant-foundation.js";

const positive = z.number().finite().positive(),
  nonnegative = z.number().finite().nonnegative();
const fraction = positive.max(1),
  stamp = z.iso.datetime({ offset: true });
export const positionSizingSchema = z.strictObject({
  schema_version: z.literal(1),
  model: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("fixed_volume"), target_shares: positive.int() }),
    z.strictObject({ mode: z.literal("fixed_notional"), target_notional: positive }),
    z.strictObject({ mode: z.literal("capital_percent"), capital_fraction: fraction }),
    z.strictObject({ mode: z.literal("risk_stop"), risk_fraction: fraction, stop_distance: positive }),
    z.strictObject({
      mode: z.literal("atr_risk"),
      risk_fraction: fraction,
      atr_period: positive.int().max(1000),
      atr_multiple: positive,
    }),
    z.strictObject({
      mode: z.literal("volatility_normalized"),
      target_annual_volatility: positive.max(10),
      vol_period: positive.int().min(2).max(1000),
      periods_per_year: positive,
      capital_fraction: fraction,
    }),
  ]),
  context: z.strictObject({
    decision_at: stamp,
    equity: positive.nullable(),
    cash: nonnegative.nullable(),
    reference_price: positive.nullable(),
    native_shares_per_contract: positive.int().nullable(),
    exchange_lot_shares: positive.int().nullable(),
    max_position_value: nonnegative.nullable(),
    max_aggregate_exposure: nonnegative.nullable(),
    current_aggregate_exposure: nonnegative.nullable(),
    existing_shares: nonnegative.int().nullable(),
    available_volume_shares: nonnegative.nullable(),
    max_volume_fraction: fraction,
    commission_fraction: nonnegative.max(1).nullable(),
    slippage_steps: nonnegative.int().nullable(),
    tick_size: positive.nullable(),
    fixed_order_fee: nonnegative.nullable(),
  }),
  closed_bars: z
    .array(
      z.strictObject({
        start: stamp,
        closed_at: stamp,
        open: positive,
        high: positive,
        low: positive,
        close: positive,
        volume: nonnegative,
      }),
    )
    .max(10001),
});
export type PositionSizingInput = z.infer<typeof positionSizingSchema>;
const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
/** Historical long-only target position sizing, with no ledger writes or order placement. */
export function calculatePositionSizing(raw: unknown) {
  const input = positionSizingSchema.parse(raw),
    c = input.context,
    m = input.model;
  const unavailable = (reason: string) => ({
    schema_version: 1 as const,
    status: "UNAVAILABLE" as const,
    reason,
    shares: null,
    native_contracts: null,
    exchange_lots: null,
  });
  for (const [key, value] of Object.entries(c))
    if (value === null) return unavailable(`Unknown required input: ${key}`);
  const equity = c.equity!,
    cash = c.cash!,
    price = c.reference_price!,
    existing = c.existing_shares!,
    nativeLot = c.native_shares_per_contract!,
    exchangeLot = c.exchange_lot_shares!;
  if (c.current_aggregate_exposure! + 1e-8 < existing * price)
    return unavailable("Aggregate exposure excludes existing symbol inventory");
  const quantum = (nativeLot / gcd(nativeLot, exchangeLot)) * exchangeLot;
  if (!Number.isSafeInteger(quantum)) return unavailable("Nonrepresentable native/exchange lot conversion");
  // The caller must pass completed bars only, including an independently verified close time.
  const bars = input.closed_bars;
  if (
    bars.some(
      (b, i) =>
        Date.parse(b.start) >= Date.parse(b.closed_at) ||
        Date.parse(b.closed_at) > Date.parse(c.decision_at) ||
        (i > 0 && Date.parse(b.start) < Date.parse(bars[i - 1]!.closed_at)) ||
        b.low > Math.min(b.open, b.close) ||
        b.high < Math.max(b.open, b.close),
    )
  )
    return unavailable("Invalid, overlapping or future/unclosed risk bars");
  const one = executionCost({
    quantity: 1,
    price,
    commission_fraction: c.commission_fraction!,
    slippage_steps: c.slippage_steps!,
    tick_size: c.tick_size!,
  });
  let riskPerShare: number | null = null;
  let requested: number,
    atr: number | null = null,
    annualVol: number | null = null,
    stopDistance: number | null = null,
    riskBudget: number | null = null;
  if (m.mode === "fixed_volume") requested = m.target_shares - existing;
  else if (m.mode === "fixed_notional") requested = m.target_notional / one.fill_price - existing;
  else if (m.mode === "capital_percent")
    requested = (equity * m.capital_fraction) / one.fill_price - existing;
  else if (m.mode === "risk_stop" || m.mode === "atr_risk") {
    if (m.mode === "risk_stop") stopDistance = m.stop_distance;
    else {
      if (bars.length < m.atr_period + 1)
        return unavailable("Insufficient closed bars for ATR and preceding close");
      const xs = bars.slice(-(m.atr_period + 1));
      atr =
        xs
          .slice(1)
          .reduce(
            (sum, b, i) =>
              sum + Math.max(b.high - b.low, Math.abs(b.high - xs[i]!.close), Math.abs(b.low - xs[i]!.close)),
            0,
          ) / m.atr_period;
      if (!(atr > 0)) return unavailable("Zero or invalid ATR cannot determine stop risk");
      stopDistance = atr * m.atr_multiple;
    }
    riskBudget = equity * m.risk_fraction;
    if (stopDistance + c.slippage_steps! * c.tick_size! >= price)
      return unavailable("Stop level must remain positive");
    const stopExit = executionCost({
      quantity: -1,
      price: price - stopDistance,
      commission_fraction: c.commission_fraction!,
      slippage_steps: c.slippage_steps!,
      tick_size: c.tick_size!,
    });
    riskPerShare = one.fill_price - stopExit.fill_price + one.commission + stopExit.commission;
    const primitive = positionSize({
      capital: equity,
      price,
      lot: quantum,
      risk_fraction: m.risk_fraction,
      stop_distance: stopDistance,
      max_capital_fraction: 1,
      available_volume: c.available_volume_shares!,
      max_volume_fraction: c.max_volume_fraction,
    });
    if (primitive.quantity === null) return unavailable("Risk sizing primitive unavailable");
    // Position target risk is applied to whole symbol inventory at this explicitly supplied stop distance.
    requested = Math.min(
      Math.max(0, riskBudget - 2 * c.fixed_order_fee!) / riskPerShare - existing,
      primitive.quantity,
    );
  } else {
    if (bars.length < m.vol_period + 1) return unavailable("Insufficient completed closes for volatility");
    const xs = bars.slice(-(m.vol_period + 1)),
      returns = xs.slice(1).map((b, i) => b.close / xs[i]!.close - 1),
      mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    annualVol = Math.sqrt(
      (returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1)) * m.periods_per_year,
    );
    if (!(annualVol > 0)) return unavailable("Zero volatility cannot normalize target position");
    requested =
      (equity * m.capital_fraction * Math.min(1, m.target_annual_volatility / annualVol)) / one.fill_price -
      existing;
  }
  const unitCash = one.fill_price + one.commission;
  const limits = {
    requested: Math.max(0, requested),
    cash: Math.max(0, cash - c.fixed_order_fee!) / unitCash,
    position: Math.max(0, c.max_position_value! - existing * one.fill_price) / one.fill_price,
    aggregate: Math.max(0, c.max_aggregate_exposure! - c.current_aggregate_exposure!) / one.fill_price,
    liquidity: c.available_volume_shares! * c.max_volume_fraction,
  };
  let shares = Math.floor(Math.min(...Object.values(limits)) / quantum) * quantum;
  // Floating point multiplication must never overspend cash by rounding an integer lot up.
  while (shares > 0 && shares * unitCash + c.fixed_order_fee! > cash) shares -= quantum;
  const orderCost = shares > 0 ? shares * unitCash + c.fixed_order_fee! : 0;
  return {
    schema_version: 1 as const,
    status: shares > 0 ? ("SIZED" as const) : ("NO_ORDER" as const),
    reason: shares > 0 ? null : "Target already held or constraints cannot fund a complete common lot",
    shares,
    native_contracts: shares / nativeLot,
    exchange_lots: shares / exchangeLot,
    quantity_basis: "COMMON_NATIVE_AND_EXCHANGE_SHARE_MULTIPLE",
    lot_quantum_shares: quantum,
    existing_shares: existing,
    target_total_shares: existing + shares,
    limits_shares: limits,
    estimated_fill_price: one.fill_price,
    commission: shares * one.commission,
    fixed_order_fee: shares > 0 ? c.fixed_order_fee! : 0,
    estimated_cash_debit: orderCost,
    cash_remaining: cash - orderCost,
    risk: {
      atr,
      stop_distance: stopDistance,
      risk_budget: riskBudget,
      risk_per_share_including_costs: riskPerShare,
      estimated_total_stop_loss:
        riskPerShare === null
          ? null
          : (existing + shares) * riskPerShare + (shares > 0 ? 2 * c.fixed_order_fee! : 0),
      annual_volatility: annualVol,
    },
    input_basis: {
      decision_at: c.decision_at,
      mode: m.mode,
      closed_bars: bars.length,
      volatility_annualization: m.mode === "volatility_normalized" ? m.periods_per_year : null,
    },
  };
}
