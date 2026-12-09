// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { executionCost } from "./quant-foundation.js";

export const EXECUTION_MODEL_VERSION = "conservative-native-delta-v1";
export const CONSERVATIVE_FRICTION_VERSION = "conservative-fixed-fill-friction-v1";
export const NATIVE_EXECUTION_MODEL_VERSION = "osengine-candle-native-v1";
export const NATIVE_MARKET_STRESS_MODEL = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
export const CONDITIONAL_TRACE_ENGINE_SHA256 =
  "a904ed475c0383ea08b931a083582cf93e242d100e966e0d4913a7a8b3e6caf1";
export const CONDITIONAL_EXECUTION_V2 = "osengine-causal-conditional-v2";
export const CONDITIONAL_EXECUTION_V21 = "osengine-causal-conditional-v2.1";
export const conditionalExecutionModel = z.enum([CONDITIONAL_EXECUTION_V2, CONDITIONAL_EXECUTION_V21]);

/** A research run must bind to its actual isolated binary. This check grants no market admission. */
export function verifyConditionalExecutionMode(
  requested: z.infer<typeof conditionalExecutionModel> | undefined,
  config: Record<string, unknown>,
  binaryHash: string | undefined,
  requireCandle: boolean,
) {
  if ((config.conditional_execution_model ?? undefined) !== requested)
    throw new Error("Requested and active conditional execution models differ");
  if (!requested) return;
  if (
    !binaryHash ||
    !/^[0-9a-f]{64}$/.test(binaryHash) ||
    config.engine_sha256 !== binaryHash ||
    config.candle_market_slippage_model !== NATIVE_MARKET_STRESS_MODEL ||
    (requireCandle && config.tester_data_type !== "Candle")
  )
    throw new Error(
      "Conditional candle research requires matching native binary, adverse ticks and Candle mode",
    );
}
/** Only binaries with paired native Candle Market reruns under the named research model. */
export const VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES: readonly string[] = [
  "735e47772f4c5cdc3b3753064bd1c18a9c920161d297cc44c997069e0d332e96",
];
export function verifyNativeMarketStressMode(config: Record<string, unknown>, requireCandle: boolean) {
  if (
    config.candle_market_slippage_model !== NATIVE_MARKET_STRESS_MODEL ||
    typeof config.engine_sha256 !== "string" ||
    !VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES.includes(config.engine_sha256) ||
    (requireCandle && config.tester_data_type !== "Candle")
  )
    throw new Error(
      "The frozen Market stress policy requires the verified isolated OsTester build in adverse-ticks Candle mode",
    );
}
export function verifyResearchMarketStressMode(
  config: Record<string, unknown>,
  requireCandle: boolean,
  localHash?: string,
) {
  if (config.engine_sha256 !== CONDITIONAL_TRACE_ENGINE_SHA256)
    return verifyNativeMarketStressMode(config, requireCandle);
  if (
    localHash !== CONDITIONAL_TRACE_ENGINE_SHA256 ||
    config.candle_market_slippage_model !== NATIVE_MARKET_STRESS_MODEL ||
    (requireCandle && config.tester_data_type !== "Candle")
  )
    throw new Error("Diagnostic replay requires the matching archived trace DLL and native candle policy");
}
export const nativeExecutionPolicySchema = z.strictObject({
  version: z.literal(NATIVE_EXECUTION_MODEL_VERSION),
  order_type: z.literal("Limit"),
  native_slippage_steps: z.literal(0),
});
export const executionSensitivitySchema = z.strictObject({
  version: z.enum([EXECUTION_MODEL_VERSION, CONSERVATIVE_FRICTION_VERSION]),
  fixed_fill_only: z.literal(true),
  targets: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(64),
        slippage_steps: z.number().int().min(0).max(1000),
        commission_fraction: z.number().min(0).max(1),
      }),
    )
    .min(1)
    .max(8),
});
/** Pinned DLL verified by 14 actual CheckOrdersInCandleTest synthetic harness cases. */
export const VERIFIED_CANDLE_ENGINE_SHA256 =
  "4201ca7b6cfe21afc627b11562ca70c3997f32bca1b4ada381f0ec6a95f9bc6c";
/** Each entry has its own preserved 14-case actual native-method reflection result. */
export const VERIFIED_CANDLE_ENGINE_HASHES = [
  VERIFIED_CANDLE_ENGINE_SHA256,
  "686ae932afbd9d0c79e1777074e240098a6fab9c0716adfde2ab3aba6731f602",
] as const;
const id = z.string().min(1).max(300);
const time = z.string().datetime({ offset: true });
const price = z.number().finite().positive();
export const executionModelInput = z.strictObject({
  signal: z.strictObject({ id, time }),
  order: z.strictObject({
    id,
    signal_id: id,
    time,
    type: z.enum(["Market", "Limit"]),
    side: z.enum(["Buy", "Sell"]),
    limit_price: price.nullable(),
  }),
  trade: z.strictObject({
    id,
    parent_order_id: id,
    time,
    side: z.enum(["Buy", "Sell"]),
    quantity_shares: price,
    price,
    native_fee: z.number().finite().nonnegative().nullable(),
    fee_provenance: z.enum(["NATIVE_PER_FILL", "DERIVED_ENGINE_MODEL_RECONCILED", "UNVERIFIED"]),
    applied_model_version: z.string().optional(),
  }),
  reference: z
    .strictObject({
      price,
      time,
      source: z.literal("ACTUAL_MATCHED_NATIVE_CANDLE"),
      quantity_unit_verified: z.literal(true),
      money_per_price_unit: price,
    })
    .nullable(),
  baseline: z.strictObject({
    steps: z.number().int().nonnegative().nullable(),
    proof: z.enum(["PINNED_CANDLE_MARKET_ZERO", "MATCHED_NATIVE_LIMIT_CONFIG", "UNVERIFIED"]),
    engine_sha256: z.string().regex(/^[0-9a-fA-F]{64}$/),
  }),
  tick_size: price,
  target_slippage_steps: z.number().int().nonnegative().max(1000),
  target_commission_fraction: z.number().finite().min(0).max(1),
});
export type ExecutionModelInput = z.input<typeof executionModelInput>;

/** Adjust a verified baseline once, preserving native facts and replacing, rather than adding, fees.
 * This is fixed-fill execution sensitivity, not a resimulation of strategy decisions/size/stop paths.
 */
export function repriceExecution(raw: unknown) {
  const x = executionModelInput.parse(raw);
  const unavailable = (reason: string) => ({
    status: "NOT_APPLICABLE" as const,
    model_version: EXECUTION_MODEL_VERSION,
    trade_id: x.trade.id,
    reason,
    native_price: x.trade.price,
    adjusted_price: null,
    incremental_slippage_cost: null,
    replacement_commission: null,
    incremental_commission: null,
    net_pnl_adjustment: null,
  });
  if (x.trade.applied_model_version) return unavailable("EXECUTION_ALREADY_ADJUSTED");
  if (
    x.order.signal_id !== x.signal.id ||
    x.trade.parent_order_id !== x.order.id ||
    x.trade.side !== x.order.side
  )
    return unavailable("SIGNAL_ORDER_TRADE_LINK_MISMATCH");
  if (
    Date.parse(x.signal.time) > Date.parse(x.order.time) ||
    Date.parse(x.order.time) >= Date.parse(x.trade.time)
  )
    return unavailable("NONCAUSAL_EXECUTION_TIMING");
  if (!x.reference) return unavailable("MATCHED_NATIVE_REFERENCE_UNAVAILABLE");
  if (Date.parse(x.reference.time) !== Date.parse(x.trade.time))
    return unavailable("REFERENCE_EXECUTION_TIME_MISMATCH");
  if (x.baseline.steps === null || x.baseline.proof === "UNVERIFIED")
    return unavailable("NATIVE_SLIPPAGE_BASELINE_UNVERIFIED");
  if (!VERIFIED_CANDLE_ENGINE_HASHES.some((hash) => hash === x.baseline.engine_sha256.toLowerCase()))
    return unavailable("ENGINE_EXECUTION_SEMANTICS_NOT_VERIFIED");
  if (
    x.order.type === "Market" &&
    (x.baseline.proof !== "PINNED_CANDLE_MARKET_ZERO" || x.baseline.steps !== 0)
  )
    return unavailable("MARKET_BASELINE_MUST_BE_VERIFIED_NATIVE_ZERO");
  if (x.order.type === "Limit" && x.baseline.proof !== "MATCHED_NATIVE_LIMIT_CONFIG")
    return unavailable("LIMIT_BASELINE_CONFIG_UNVERIFIED");
  if (x.target_slippage_steps < x.baseline.steps)
    return unavailable("CONSERVATIVE_MODEL_CANNOT_IMPROVE_NATIVE_FILL");
  const signedQuantity =
    (x.order.side === "Buy" ? 1 : -1) * x.trade.quantity_shares * x.reference.money_per_price_unit;
  const native = executionCost({
    quantity: signedQuantity,
    price: x.reference.price,
    commission_fraction: 0,
    slippage_steps: x.baseline.steps,
    tick_size: x.tick_size,
  });
  const tolerance = Math.max(1e-10, x.tick_size * 1e-7);
  if (Math.abs(native.fill_price - x.trade.price) > tolerance)
    return unavailable("ACTUAL_NATIVE_PRICE_DOES_NOT_MATCH_VERIFIED_BASELINE");
  const target = executionCost({
    quantity: signedQuantity,
    price: x.reference.price,
    commission_fraction: x.target_commission_fraction,
    slippage_steps: x.target_slippage_steps,
    tick_size: x.tick_size,
  });
  if (x.order.type === "Limit") {
    if (x.order.limit_price === null) return unavailable("LIMIT_PRICE_UNAVAILABLE");
    const violates = (p: number) =>
      x.order.side === "Buy" ? p > x.order.limit_price! + tolerance : p < x.order.limit_price! - tolerance;
    if (violates(x.trade.price)) return unavailable("NATIVE_LIMIT_FILL_VIOLATES_LIMIT_PRICE");
    if (violates(target.fill_price))
      return unavailable("STRESSED_LIMIT_FILL_UNSUPPORTED_WOULD_VIOLATE_LIMIT");
  }
  const slipDelta = signedQuantity * (target.fill_price - x.trade.price);
  const feeKnown = x.trade.native_fee !== null && x.trade.fee_provenance !== "UNVERIFIED";
  const feeDelta = feeKnown ? target.commission - x.trade.native_fee! : null;
  return {
    status: feeKnown ? ("COMPUTED" as const) : ("PRICE_ONLY" as const),
    model_version: EXECUTION_MODEL_VERSION,
    trade_id: x.trade.id,
    order_id: x.order.id,
    signal_id: x.signal.id,
    native_price: x.trade.price,
    adjusted_price: target.fill_price,
    reference_price: x.reference.price,
    baseline_slippage_steps: x.baseline.steps,
    target_slippage_steps: x.target_slippage_steps,
    native_slippage_cost: native.slippage,
    adjusted_slippage_cost: target.slippage,
    incremental_slippage_cost: slipDelta,
    native_commission: x.trade.native_fee,
    replacement_commission: target.commission,
    incremental_commission: feeDelta,
    net_pnl_adjustment: feeDelta === null ? null : -slipDelta - feeDelta,
    fee_provenance: x.trade.fee_provenance,
    basis: "FIXED_ACTUAL_FILL_SENSITIVITY_NOT_STRATEGY_RERUN" as const,
    reason: feeKnown ? null : "NATIVE_COMMISSION_UNVERIFIED_NET_DELTA_UNAVAILABLE",
  };
}

/** Atomic evidence applicability: partial coverage must never become a valid portfolio result. */
export function repriceExecutions(raw: readonly unknown[]) {
  const rows = raw.map(repriceExecution);
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.trade_id)) throw new Error("Duplicate native execution identity");
    seen.add(row.trade_id);
  }
  const complete = rows.length > 0 && rows.every((r) => r.status === "COMPUTED");
  return {
    model_version: EXECUTION_MODEL_VERSION,
    status: complete ? ("COMPUTED" as const) : ("NOT_APPLICABLE" as const),
    rows,
    count: rows.length,
    net_pnl_adjustment: complete ? rows.reduce((v, r) => v + r.net_pnl_adjustment!, 0) : null,
    incremental_slippage_cost: complete ? rows.reduce((v, r) => v + r.incremental_slippage_cost!, 0) : null,
    incremental_commission: complete ? rows.reduce((v, r) => v + r.incremental_commission!, 0) : null,
  };
}

/** An explicit uncalibrated liquidity-cost assumption when an adverse Limit price is impossible.
 * It never changes an actual fill to a price outside its limit or labels a modeled charge native.
 */
function conservativeRepriceExecution(raw: unknown) {
  const input = executionModelInput.parse(raw);
  const strict = repriceExecution(input);
  const tags = {
    model_version: CONSERVATIVE_FRICTION_VERSION,
    underlying_price_model_version: EXECUTION_MODEL_VERSION,
    calibrated: false as const,
    permits_accept: false as const,
  };
  if (strict.status === "COMPUTED")
    return {
      ...strict,
      ...tags,
      modelled_liquidity_friction: 0,
      liquidity_friction_steps: 0,
      cost_basis: "MODELED_ADVERSE_FILL_PRICE_SENSITIVITY" as const,
    };
  if (
    strict.status !== "NOT_APPLICABLE" ||
    strict.reason !== "STRESSED_LIMIT_FILL_UNSUPPORTED_WOULD_VIOLATE_LIMIT"
  )
    return {
      ...strict,
      ...tags,
      status: "NOT_APPLICABLE" as const,
      modelled_liquidity_friction: null,
      liquidity_friction_steps: null,
      cost_basis: "UNAVAILABLE" as const,
    };
  // This call checks native limit compliance, source hash, temporal links, reference,
  // actual baseline price and fees before any separately modeled cost is allowed.
  const baseline = repriceExecution({ ...input, target_slippage_steps: input.baseline.steps ?? 0 });
  if (baseline.status !== "COMPUTED")
    return {
      ...baseline,
      ...tags,
      status: "NOT_APPLICABLE" as const,
      modelled_liquidity_friction: null,
      liquidity_friction_steps: null,
      cost_basis: "UNAVAILABLE" as const,
    };
  const deltaSteps = input.target_slippage_steps - input.baseline.steps!;
  const signedQuantity =
    (input.order.side === "Buy" ? 1 : -1) *
    input.trade.quantity_shares *
    input.reference!.money_per_price_unit;
  const friction = executionCost({
    quantity: signedQuantity,
    price: input.trade.price,
    commission_fraction: 0,
    slippage_steps: deltaSteps,
    tick_size: input.tick_size,
  }).slippage;
  return {
    ...baseline,
    ...tags,
    target_slippage_steps: input.target_slippage_steps,
    adjusted_price: input.trade.price,
    incremental_slippage_cost: 0,
    adjusted_slippage_cost: baseline.native_slippage_cost,
    modelled_liquidity_friction: friction,
    liquidity_friction_steps: deltaSteps,
    net_pnl_adjustment: -friction - baseline.incremental_commission!,
    basis: "MODELLED_FIXED_FILL_LIQUIDITY_FRICTION_NOT_NATIVE_SLIPPAGE" as const,
    cost_basis: "MODELLED_FIXED_FILL_LIQUIDITY_FRICTION_NOT_NATIVE_SLIPPAGE" as const,
  };
}

/** Fixed actual-fill coverage is atomic. Charges are separate from fill prices and native fees. */
export function conservativeRepriceExecutions(raw: readonly unknown[]) {
  const rows = raw.map(conservativeRepriceExecution),
    seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.trade_id)) throw new Error("Duplicate native execution identity");
    seen.add(row.trade_id);
  }
  const complete = rows.length > 0 && rows.every((row) => row.status === "COMPUTED");
  return {
    model_version: CONSERVATIVE_FRICTION_VERSION,
    calibrated: false as const,
    permits_accept: false as const,
    status: complete ? ("COMPUTED" as const) : ("NOT_APPLICABLE" as const),
    rows,
    count: rows.length,
    net_pnl_adjustment: complete ? rows.reduce((sum, row) => sum + row.net_pnl_adjustment!, 0) : null,
    incremental_slippage_cost: complete
      ? rows.reduce((sum, row) => sum + row.incremental_slippage_cost!, 0)
      : null,
    incremental_commission: complete ? rows.reduce((sum, row) => sum + row.incremental_commission!, 0) : null,
    modelled_liquidity_friction: complete
      ? rows.reduce((sum, row) => sum + row.modelled_liquidity_friction!, 0)
      : null,
  };
}
