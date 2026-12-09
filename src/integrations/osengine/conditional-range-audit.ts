// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { verifyNativeConditionalPair } from "./native-conditional-evidence.js";
import { nativeMoscowTimestamp } from "./native-equity.js";

const STRATEGY_SHA = "sha256:e901f179413f7c060f7d37632eeaee45b476adff72b6f4f339055fc4732b4cec";
const side = z.enum(["Buy", "Sell"]);
const price = z.number().finite().positive();
const candleSchema = z.object({
  date: z.iso.date(),
  time: z.string().regex(/^\d{6}$/),
  prices: z.tuple([price, price, price, price, z.number().nonnegative()]),
});
const exitSchema = z.object({
  robots: z.tuple([
    z.object({
      parameters: z.array(z.object({ name: z.string(), value: z.string().nullable() })),
    }),
  ]),
  execution_export: z.object({
    rows: z.array(
      z.object({
        execution_id: z.string(),
        position_ref: z.string(),
        position_number_native: z.number().int(),
        leg: z.enum(["open", "close"]),
        side,
        time_native: z.string(),
        price,
      }),
    ),
  }),
});
const timestamp = (bar: z.infer<typeof candleSchema>) =>
  nativeMoscowTimestamp(`${bar.date}T${bar.time.slice(0, 2)}:${bar.time.slice(2, 4)}:${bar.time.slice(4)}`);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-7;
// Archived SBER security uses 2 decimals and a RUB 0.01 step. .NET decimal Round is midpoint-to-even.
function roundSberPrice(value: number) {
  const kopecks = value * 100,
    lower = Math.floor(kopecks);
  return (near(kopecks - lower, 0.5) ? (lower % 2 === 0 ? lower : lower + 1) : Math.round(kopecks)) / 100;
}
const clean = (n: number) => Number(n.toFixed(8));
const below = (a: number, b: number) => a < b - 1e-7;
const above = (a: number, b: number) => a > b + 1e-7;
const location = (price: number, low: number, high: number) =>
  below(price, low) ? "BELOW_LOW" : above(price, high) ? "ABOVE_HIGH" : "IN_RANGE";

type Side = z.infer<typeof side>;
export type ConditionalRangeInput = {
  side: Side;
  submitted: number;
  fill: number;
  tick: number;
  stopSteps: number;
  open: number;
  high: number;
  low: number;
};

/** Exact archived native CheckOrdersInCandleTest conditional branch and ExecuteOnBoardOrder.
 * Does not assert that either the submitted reference or post-slippage price traded. */
export function explainConditionalRange(input: ConditionalRangeInput) {
  const { side, submitted, fill, tick, stopSteps, open, high, low } = input;
  if (
    ![submitted, fill, tick, open, high, low].every((v) => Number.isFinite(v) && v > 0) ||
    !Number.isInteger(stopSteps) ||
    stopSteps < 0 ||
    low > open ||
    high < open
  )
    throw Error("INVALID_CONDITIONAL_RANGE_INPUT");
  const gapFallback = side === "Buy" ? low > submitted : high < submitted;
  const reference = gapFallback ? open : submitted;
  const expected = clean(reference + (side === "Buy" ? 1 : -1) * stopSteps * tick);
  if (!near(fill, expected)) throw Error("CONDITIONAL_RANGE_FILL_MISMATCH");
  const referenceLocation = location(reference, low, high),
    fillLocation = location(fill, low, high);
  return {
    native_branch: gapFallback ? ("OPEN_FALLBACK" as const) : ("RETAIN_SUBMITTED" as const),
    fallback_condition: side === "Buy" ? ("LOW_GT_REFERENCE" as const) : ("HIGH_LT_REFERENCE" as const),
    fallback_taken: gapFallback,
    reference: clean(reference),
    reference_location: referenceLocation,
    fill_location: fillLocation,
    slippage_ticks: stopSteps,
    expected_fill: expected,
    outside_reason:
      fillLocation === "IN_RANGE"
        ? null
        : referenceLocation !== "IN_RANGE"
          ? ("SUBMITTED_REFERENCE_OUTSIDE_RETAINED" as const)
          : ("POST_REFERENCE_ADVERSE_SLIPPAGE" as const),
    outside_distance: clean(
      fillLocation === "BELOW_LOW" ? low - fill : fillLocation === "ABOVE_HIGH" ? fill - high : 0,
    ),
  };
}

type PairInput = Parameters<typeof verifyNativeConditionalPair>[0];
type Archive = PairInput["base"];
type VerifiedPair = Extract<
  ReturnType<typeof verifyNativeConditionalPair>,
  { status: "OBSERVED_CONDITIONAL_PAIR" }
>;
type Observation = VerifiedPair["pairs"][number]["baseline"];

function auditRun(archive: Archive, observations: Observation[], steps: number) {
  const market = z
    .object({ timeframe: z.literal("Day"), ticker: z.literal("SBER"), candles: z.array(candleSchema).min(2) })
    .parse(archive.market);
  const exportReport = exitSchema.parse(archive.report);
  const strategy = z.object({ strategy: z.literal("IntersectionOfTwoEma") }).parse(archive.request).strategy;
  z.object({ strategy_version: z.literal(STRATEGY_SHA) }).parse(archive.provenance);
  const params = exportReport.robots[0].parameters;
  const lookup = (name: string) => {
    const matches = params.filter((p) => p.name === name);
    if (matches.length !== 1 || matches[0]?.value == null) throw Error("UNVERIFIED_STRATEGY_PARAMETERS");
    return matches[0].value;
  };
  if (lookup("Regime") !== "OnlyLong" || lookup("Order type") !== "Market")
    throw Error("UNSUPPORTED_RANGE_STRATEGY_SCOPE");
  const percent = (name: string) => {
    const p = lookup(name);
    if (!/^\d+(?:[,.]\d+)?$/.test(p)) throw Error("UNVERIFIED_STRATEGY_PERCENT");
    const val = Number(p.replace(",", "."));
    if (!Number.isFinite(val) || val <= 0 || val >= 100) throw Error("UNVERIFIED_STRATEGY_PERCENT");
    return val;
  };
  const targetPct = percent("Profit percent"),
    stopPct = percent("Stop percent");
  const bars = new Map(market.candles.map((bar, i) => [timestamp(bar), i]));
  if (
    market.candles.some((b, i) => {
      const prev = market.candles[i - 1];
      return prev && timestamp(b) <= timestamp(prev);
    })
  )
    throw Error("UNORDERED_MARKET_CANDLES");
  const executions = exportReport.execution_export.rows;
  const ids = new Map(executions.map((r) => [r.execution_id, r]));
  const explanations = observations.map((o) => {
    const index = bars.get(o.time);
    const close = ids.get(o.execution_id);
    const bar = index === undefined ? undefined : market.candles[index];
    if (
      !bar ||
      index === undefined ||
      !close ||
      close.leg !== "close" ||
      close.side !== o.side ||
      !near(close.price, o.price)
    )
      throw Error("CONDITIONAL_RANGE_ARCHIVE_MISMATCH");
    const entries = executions.filter((e) => e.position_ref === close.position_ref && e.leg === "open");
    const entry = entries[0],
      prev = market.candles[index - 1];
    if (entries.length !== 1 || !entry || entry.side !== "Buy" || close.side !== "Sell" || !prev)
      throw Error("UNSUPPORTED_RANGE_POSITION_SCOPE");
    if (!near(o.tick, 0.01)) throw Error("UNSUPPORTED_SBER_PRICE_STEP");
    const [open, high, low, candleClose] = bar.prices;
    const model = explainConditionalRange({
      side: o.side,
      submitted: o.submitted_reference,
      fill: o.price,
      tick: o.tick,
      stopSteps: steps,
      open,
      high,
      low,
    });
    if (
      model.fallback_taken !== o.gap_fallback ||
      !near(model.reference, o.matching_reference) ||
      (model.fill_location !== "IN_RANGE") !== o.outside_ohlc
    )
      throw Error("CONDITIONAL_RANGE_OBSERVATION_MISMATCH");
    const profit = clean(entry.price * (1 + targetPct / 100)),
      stop = clean(entry.price * (1 - stopPct / 100));
    const fits = (value: number) => near(o.submitted_reference, roundSberPrice(value));
    const targetSignal = fits(profit) !== fits(stop) ? (fits(profit) ? "Profit" : "Stop") : null;
    const target = targetSignal === "Profit" ? profit : targetSignal === "Stop" ? stop : null;
    if (
      o.activation &&
      (o.activation.kind !== targetSignal || target === null || !near(o.activation.price, target))
    )
      throw Error("CONDITIONAL_RANGE_STRATEGY_TRACE_MISMATCH");
    const previousIsEntry = timestamp(prev) === nativeMoscowTimestamp(entry.time_native);
    const priorEntryCandleExceedsTarget =
      previousIsEntry && targetSignal === "Profit" && target !== null && above(prev.prices[3], target);
    const candleEntirelyAboveTarget = targetSignal === "Profit" && target !== null && above(low, target);
    const thresholdCrossingGap =
      target === null
        ? null
        : targetSignal === "Profit"
          ? below(prev.prices[3], target) && above(open, target)
          : above(prev.prices[3], target) && below(open, target);
    const targetSeenAtOpen = o.activation ? near(o.activation.last_market_price, open) : null;
    return {
      execution_id: close.execution_id,
      order_ref: o.order_ref,
      position: close.position_number_native,
      execution_time_native: close.time_native,
      entry_execution_id: entry.execution_id,
      entry_time_native: entry.time_native,
      entry_price: entry.price,
      side: o.side,
      previous_candle: { date: prev.date, ohlc: prev.prices.slice(0, 4) },
      execution_candle: { date: bar.date, ohlc: [open, high, low, candleClose] },
      tick: o.tick,
      native_branch_evidence: o.activation ? ("NATIVE_TRACE" as const) : ("SOURCE_RECONSTRUCTION" as const),
      signal_kind: o.activation?.kind ?? null,
      signal_evidence: o.activation ? ("NATIVE_TRACE" as const) : ("UNTRACED" as const),
      formula_candidate: targetSignal,
      formula_candidate_price: target,
      formula_rounded_reference: target === null ? null : roundSberPrice(target),
      activation_price: o.activation?.price ?? null,
      activation_last_market_price: o.activation?.last_market_price ?? null,
      activation_price_equals_candle_open: targetSeenAtOpen,
      prior_entry_candle_close_exceeds_profit_target: priorEntryCandleExceedsTarget,
      execution_candle_entirely_above_profit_target: candleEntirelyAboveTarget,
      observed_close_to_open_crosses_target: thresholdCrossingGap,
      submitted_reference: o.submitted_reference,
      matching_reference: o.matching_reference,
      empirical_fill: o.price,
      ...model,
    };
  });
  const outsideRows = explanations.filter((x) => x.fill_location !== "IN_RANGE");
  return {
    run: archive.run,
    strategy,
    profit_percent: targetPct,
    stop_percent: stopPct,
    slippage_steps: steps,
    conditional_fills_checked: explanations.length,
    native_fallback_count: explanations.filter((o) => o.fallback_taken).length,
    outside_count: outsideRows.length,
    outside_native_profit_trace_count: outsideRows.filter((o) => o.signal_kind === "Profit").length,
    outside_retained_reference_count: outsideRows.filter(
      (o) => o.outside_reason === "SUBMITTED_REFERENCE_OUTSIDE_RETAINED",
    ).length,
    outside_prior_entry_close_exceeds_profit_target_count: outsideRows.filter(
      (o) => o.prior_entry_candle_close_exceeds_profit_target,
    ).length,
    outside_close_to_open_crosses_target_count: outsideRows.filter(
      (o) => o.observed_close_to_open_crosses_target,
    ).length,
    outside_rows: outsideRows,
  };
}

/** Development-only range diagnostics for verified archived SBER daily long-only EMA pairs. No admission. */
export function auditConditionalRangePair(input: PairInput) {
  const pair = verifyNativeConditionalPair(input);
  if (pair.status !== "OBSERVED_CONDITIONAL_PAIR")
    return { status: "UNVERIFIED" as const, reason: pair.reason, permits_admission: false as const };
  try {
    const schema = z.object({ spec: z.object({ slippage_steps: z.number().int().nonnegative() }) });
    const base = auditRun(
      input.base,
      pair.pairs.map((p) => p.baseline),
      schema.parse(input.base.request).spec.slippage_steps,
    );
    const stress = auditRun(
      input.stress,
      pair.pairs.map((p) => p.stress),
      schema.parse(input.stress.request).spec.slippage_steps,
    );
    return {
      status: "DEVELOPMENT_DIAGNOSTICS_ONLY" as const,
      reason: null,
      permits_admission: false as const,
      trigger_identity_verified: pair.trigger_identity_verified,
      base,
      stress,
    };
  } catch (error) {
    return {
      status: "UNVERIFIED" as const,
      reason:
        error instanceof z.ZodError
          ? "CONDITIONAL_RANGE_SCHEMA_UNSUPPORTED"
          : error instanceof Error
            ? error.message
            : "CONDITIONAL_RANGE_UNVERIFIABLE",
      permits_admission: false as const,
    };
  }
}
