// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  type ArcExecutionResult,
  type ArcExecutor,
  type ArcPlan,
  arcFingerprint,
  planCampaign,
} from "./arc-core.js";
import {
  CONSERVATIVE_FRICTION_VERSION,
  conservativeRepriceExecutions,
  executionModelInput,
  repriceExecutions,
} from "./execution-model.js";
import { nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";
import { calculatePositionSizing, positionSizingSchema } from "./position-sizing.js";
import { sizingPolicySchema } from "./sizing-template.js";

export const COST_SIZING_COMPARISON_VERSION = "arc-cost-sizing-comparison-v1";
const version = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const costSizingComparisonInput = z
  .strictObject({
    version: z.literal(COST_SIZING_COMPARISON_VERSION),
    strategy: z.string().min(1),
    strategyVersion: version,
    ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
    timeframe: z.enum(["Day", "Hour1", "Min30"]),
    from: z.iso.date(),
    to: z.iso.date(),
    datasetVersion: version,
    engineVersion: z.string().min(1),
    datasetPath: z.string().min(1),
    capital: z.number().finite().positive(),
    commissionPercent: z.number().finite().min(0).max(10),
    nativeSlippageSteps: z.literal(0),
    parameters: z.record(z.string(), z.unknown()),
    basePayload: z.record(z.string(), z.unknown()),
    sizing_limits: sizingPolicySchema.shape.limits,
    sizing: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
          version: z.literal("position-sizing-v1"),
          model: positionSizingSchema.shape.model,
        }),
      )
      .min(2)
      .max(6),
    costs: z.tuple([
      z.strictObject({
        id: z.literal("native"),
        version: z.literal("native-actual-fills-v1"),
        targetSteps: z.literal(0),
      }),
      z.strictObject({
        id: z.literal("conservative3"),
        version: z.literal(CONSERVATIVE_FRICTION_VERSION),
        targetSteps: z.literal(3),
      }),
    ]),
    reuse: z.enum([
      "N_PHYSICAL_RUNS_2N_FIXED_FILL_ANALYSIS_CELLS",
      "TWO_PHYSICAL_RUNS_FOUR_FIXED_FILL_ANALYSIS_CELLS",
    ]),
    classification: z.literal("DEVELOPMENT_RESEARCH_NOT_SEALED_HOLDOUT"),
  })
  .refine((x) => x.from < x.to, "Comparison dates must increase")
  .superRefine((x, ctx) => {
    if (new Set(x.sizing.map((s) => s.id)).size !== x.sizing.length)
      ctx.addIssue({ code: "custom", message: "Sizing variant IDs must be unique" });
    if (new Set(x.sizing.map((s) => arcFingerprint(s.model))).size !== x.sizing.length)
      ctx.addIssue({ code: "custom", message: "Sizing model policies must be unique" });
    if (x.reuse === "TWO_PHYSICAL_RUNS_FOUR_FIXED_FILL_ANALYSIS_CELLS" && x.sizing.length !== 2)
      ctx.addIssue({ code: "custom", message: "Legacy two-run reuse label requires exactly two variants" });
    if (
      x.sizing_limits.commission_fraction !== x.commissionPercent / 100 ||
      x.sizing_limits.slippage_steps !== x.nativeSlippageSteps
    )
      ctx.addIssue({ code: "custom", message: "Frozen sizing costs must match native execution costs" });
  });
export type CostSizingComparison = z.infer<typeof costSizingComparisonInput>;
export type ComparisonSizing = CostSizingComparison["sizing"][number];

/** Preregister N physical tasks and N deterministic repricings; never create a second queue/DB. */
export function buildCostSizingPlans(
  raw: unknown,
  hypothesisId: string,
  payloadForSizing: (sizing: ComparisonSizing) => Record<string, unknown>,
) {
  const pool = costSizingComparisonInput.parse(raw);
  const poolHash = arcFingerprint(pool);
  if ("position_sizing" in pool.basePayload)
    throw new Error("Base payload must be independent of varying position sizing");
  const expectedCommon = {
    ticker: pool.ticker,
    from: pool.from,
    to: pool.to,
    capital: pool.capital,
    commission_percent: pool.commissionPercent,
    slippage_steps: pool.nativeSlippageSteps,
    execution_model: { version: "osengine-candle-native-v1", order_type: "Limit", native_slippage_steps: 0 },
  };
  for (const [key, value] of Object.entries(expectedCommon))
    if (arcFingerprint(pool.basePayload[key]) !== arcFingerprint(value))
      throw new Error(`Common payload mismatch: ${key}`);
  let commonLimitsHash: string | null = null;
  const plans: ArcPlan[] = pool.sizing.map((sizing) => {
    const payload = payloadForSizing(sizing);
    const { position_sizing: varying, ...common } = payload;
    if (varying === undefined || arcFingerprint(common) !== arcFingerprint(pool.basePayload))
      throw new Error("Only position_sizing may vary between native comparison runs");
    const policy = sizingPolicySchema.parse(varying);
    if (arcFingerprint(policy.model) !== arcFingerprint(sizing.model))
      throw new Error("Payload sizing differs from preregistered variant");
    if (arcFingerprint(policy.limits) !== arcFingerprint(pool.sizing_limits))
      throw new Error("Payload risk limits differ from preregistered pool");
    const limitsHash = arcFingerprint(policy.limits);
    if (commonLimitsHash !== null && commonLimitsHash !== limitsHash)
      throw new Error("Risk limits must remain identical across sizing variants");
    commonLimitsHash = limitsHash;
    if (
      policy.limits.commission_fraction !== pool.commissionPercent / 100 ||
      policy.limits.slippage_steps !== pool.nativeSlippageSteps
    )
      throw new Error("Sizing cost assumptions differ from native comparison execution");
    return {
      hypothesisId,
      kind: "backtest",
      strategy: pool.strategy,
      strategyVersion: pool.strategyVersion,
      ticker: pool.ticker,
      timeframe: pool.timeframe,
      from: pool.from,
      to: pool.to,
      datasetVersion: pool.datasetVersion,
      engineVersion: pool.engineVersion,
      parameters: pool.parameters,
      commissionPercent: pool.commissionPercent,
      slippageSteps: pool.nativeSlippageSteps,
      estimatedPasses: 1,
      execution: {
        capital: pool.capital,
        source: "osdata",
        dataset_path: pool.datasetPath,
        long_only: true,
        comparison_id: poolHash,
        position_sizing: policy,
        execution_model: {
          version: "osengine-candle-native-v1",
          order_type: "Limit",
          native_slippage_steps: 0,
        },
        cost_sensitivity: {
          version: CONSERVATIVE_FRICTION_VERSION,
          fixed_fill_only: true,
          targets: pool.costs.map((cost) => ({
            id: cost.id,
            slippage_steps: cost.targetSteps,
            commission_fraction: pool.commissionPercent / 100,
          })),
        },
      },
      payload,
    };
  });
  const count = pool.sizing.length;
  return {
    pool,
    poolHash,
    plans,
    budget: {
      nativePasses: count,
      physicalExperimentRuns: count,
      deterministicRepricings: count,
      analysisCells: count * pool.costs.length,
      totalTasks: count * 2,
    },
    limitation:
      "Cost cells reuse each actual sizing run as fixed-fill sensitivity; stressed costs do not resimulate sizing or strategy decisions",
  };
}

export async function prepareCostSizingComparison(
  runs: string,
  campaignId: string,
  raw: unknown,
  hypothesisId: string,
  payloadForSizing: (sizing: ComparisonSizing) => Record<string, unknown>,
) {
  const comparison = buildCostSizingPlans(raw, hypothesisId, payloadForSizing);
  await planCampaign(runs, campaignId, comparison.plans);
  return comparison;
}

export interface CostSizingEvidence {
  report: unknown;
  /** Must be read from archived source/dataset/engine identities, never copied from the desired pool. */
  identity: {
    strategyVersion: string;
    datasetVersion: string;
    engineVersion: string;
    ticker: string;
    timeframe: string;
    from: string;
    to: string;
  };
  moexRubleSharesVerified: boolean;
  /** Each actually submitted Buy order needs its full causal sizing input and corresponding order_ref. */
  sizingDecisions: { order_ref: string; input: unknown }[];
  /** Actual matched native orders/candles/fee reconciliation, not inferred from desired slippage settings. */
  executionInputs: unknown[];
}
const rowsSchema = z.object({
  cash_flows: z.array(z.unknown()),
  execution_export: z.object({
    rows: z.array(
      z.object({
        execution_id: z.string(),
        order_ref: z.string(),
        side: z.enum(["Buy", "Sell"]),
        native_quantity: z.number().finite().positive(),
        lot_size: z.number().finite().positive(),
      }),
    ),
    orders: z
      .array(
        z.object({
          order_ref: z.string(),
          leg: z.enum(["open", "close"]),
          side: z.enum(["Buy", "Sell"]),
          requested_native_quantity: z.number().finite().nonnegative(),
          executed_native_quantity: z.number().finite().nonnegative(),
          lot_size: z.number().finite().positive(),
        }),
      )
      .optional(),
  }),
});

/** Pure, repeatable archive analysis; recovery can call this without launching a native experiment again. */
export function evaluateCostSizingRun(raw: unknown, sizingId: string, evidence: CostSizingEvidence) {
  const pool = costSizingComparisonInput.parse(raw),
    sizing = pool.sizing.find((v) => v.id === sizingId);
  if (!sizing) throw new Error("Sizing variant is not preregistered");
  const unavailable = (reason: string) => ({
    status: "NOT_APPLICABLE" as const,
    model_version: COST_SIZING_COMPARISON_VERSION,
    pool_hash: arcFingerprint(pool),
    sizing_id: sizingId,
    reason,
    cells: [],
    actual_fills: null,
  });
  const expectedIdentity = {
    strategyVersion: pool.strategyVersion,
    datasetVersion: pool.datasetVersion,
    engineVersion: pool.engineVersion,
    ticker: pool.ticker,
    timeframe: pool.timeframe,
    from: pool.from,
    to: pool.to,
  };
  if (arcFingerprint(evidence.identity) !== arcFingerprint(expectedIdentity))
    return unavailable("ARCHIVED_COMPARISON_IDENTITY_MISMATCH");
  const normalized = normalizeNativeExecutions(
    evidence.report,
    pool.ticker,
    evidence.moexRubleSharesVerified,
  );
  if (!normalized.executions)
    return unavailable(`NATIVE_EXECUTION_EVIDENCE_UNAVAILABLE: ${normalized.reason}`);
  if (!normalized.executions.fills.length) return unavailable("NO_ACTUAL_NATIVE_EXECUTIONS");
  const parsedRows = rowsSchema.safeParse(evidence.report);
  if (!parsedRows.success) return unavailable("NATIVE_SUBMITTED_ORDER_SCHEMA_UNAVAILABLE");
  if (parsedRows.data.cash_flows.length)
    return unavailable("NATIVE_CASH_FLOWS_REQUIRE_SEPARATE_SIZING_CAPITAL_RECONCILIATION");
  const exportRows = parsedRows.data.execution_export;
  const rawRows = exportRows.rows;
  if (!exportRows.orders) return unavailable("NATIVE_SUBMITTED_ORDER_COVERAGE_UNAVAILABLE");
  if (new Set(exportRows.orders.map((order) => order.order_ref)).size !== exportRows.orders.length)
    return unavailable("DUPLICATE_NATIVE_ORDER_REFERENCE");
  if (
    rawRows.some(
      (row) =>
        row.side === "Buy" &&
        !exportRows.orders!.some(
          (order) => order.order_ref === row.order_ref && order.side === "Buy" && order.leg === "open",
        ),
    )
  )
    return unavailable("ACTUAL_BUY_FILL_HAS_NO_SUBMITTED_ORDER_EVIDENCE");
  let verifiedUnfilled = 0;
  const submittedBuys = exportRows.orders.filter((order) => order.leg === "open" && order.side === "Buy");
  for (const order of submittedBuys) {
    if (order.executed_native_quantity === 0) {
      // Only the native normalizer's fully proven zero-fill OpeningFail exclusion
      // permits a cancelled request. Never manufacture a zero-price execution.
      if (
        !normalized.ignored_unfilled.some((position) =>
          position.orders.some((o) => o.order_ref === order.order_ref),
        )
      )
        return unavailable("UNFILLED_NATIVE_BUY_ORDER_SIZING_UNAVAILABLE");
      verifiedUnfilled++;
    } else if (order.executed_native_quantity !== order.requested_native_quantity)
      return unavailable("PARTIALLY_FILLED_NATIVE_BUY_ORDER_SIZING_UNAVAILABLE");
    const executed = rawRows
      .filter((row) => row.order_ref === order.order_ref)
      .reduce((sum, row) => sum + row.native_quantity, 0);
    if (Math.abs(executed - order.executed_native_quantity) > 1e-8)
      return unavailable("SUBMITTED_ORDER_EXECUTION_VOLUME_MISMATCH");
  }
  const buyOrders = new Map<string, number>();
  for (const order of submittedBuys)
    buyOrders.set(order.order_ref, order.requested_native_quantity * order.lot_size);
  const seen = new Set<string>();
  for (const decision of evidence.sizingDecisions) {
    if (seen.has(decision.order_ref) || !buyOrders.has(decision.order_ref))
      return unavailable("DUPLICATE_OR_UNKNOWN_SIZING_DECISION_ORDER");
    seen.add(decision.order_ref);
    const parsedInput = positionSizingSchema.safeParse(decision.input);
    if (!parsedInput.success) return unavailable("SIZING_DECISION_INPUT_UNAVAILABLE");
    const input = parsedInput.data;
    if (
      arcFingerprint(input.model) !== arcFingerprint(sizing.model) ||
      input.context.slippage_steps !== pool.nativeSlippageSteps ||
      input.context.commission_fraction !== pool.commissionPercent / 100
    )
      return unavailable("ACTUAL_SIZING_POLICY_MISMATCH");
    for (const [key, value] of Object.entries(pool.sizing_limits)) {
      if (arcFingerprint(input.context[key as keyof typeof input.context]) !== arcFingerprint(value))
        return unavailable(`ACTUAL_SIZING_LIMIT_MISMATCH: ${key}`);
    }
    const nativeOrder = exportRows.orders.find((order) => order.order_ref === decision.order_ref)!;
    if (input.context.native_shares_per_contract !== nativeOrder.lot_size)
      return unavailable("ACTUAL_SIZING_NATIVE_LOT_MISMATCH");
    const at = Date.parse(input.context.decision_at);
    let ledgerCash = pool.capital,
      ledgerShares = 0;
    for (const fill of normalized.executions.fills) {
      if (Date.parse(nativeMoscowTimestamp(fill.time)) > at) continue;
      if (fill.commission === null)
        return unavailable("PRIOR_FILL_FEE_UNAVAILABLE_FOR_SIZING_CAPITAL_LEDGER");
      const signed = (fill.side === "Buy" ? 1 : -1) * fill.quantity;
      ledgerCash -= signed * fill.price + fill.commission;
      ledgerShares += signed;
    }
    // This generated strategy only submits entries while flat. Without an explicit
    // valuation ledger an in-position equity/aggregate input cannot be inferred.
    const tolerance = Math.max(1e-6, pool.capital * 1e-10);
    if (Math.abs(ledgerShares) > 1e-8)
      return unavailable("SIZING_DECISION_NOT_FLAT_IN_NATIVE_EXECUTION_LEDGER");
    if (
      input.context.cash === null ||
      input.context.equity === null ||
      Math.abs(input.context.cash - ledgerCash) > tolerance ||
      Math.abs(input.context.equity - ledgerCash) > tolerance ||
      input.context.existing_shares !== 0 ||
      input.context.current_aggregate_exposure !== 0
    )
      return unavailable("SIZING_CAPITAL_CONTEXT_DOES_NOT_MATCH_NATIVE_PRIOR_FILL_LEDGER");
    const expected = calculatePositionSizing(input);
    if (expected.status !== "SIZED" || Math.abs(expected.shares! - buyOrders.get(decision.order_ref)!) > 1e-8)
      return unavailable("NATIVE_ORDER_VOLUME_DIFFERS_FROM_SIZING_ENGINE");
  }
  if (seen.size !== buyOrders.size) return unavailable("ACTUAL_BUY_ORDERS_LACK_SIZING_EVIDENCE");
  const parsedInputs = z.array(executionModelInput).safeParse(evidence.executionInputs);
  if (!parsedInputs.success) return unavailable("MATCHED_EXECUTION_COST_INPUTS_UNAVAILABLE");
  const inputs = parsedInputs.data;
  const actual = new Map(normalized.executions.fills.map((fill) => [fill.id, fill]));
  const covered = new Set<string>();
  for (const input of inputs) {
    const fill = actual.get(input.trade.id),
      rawRow = rawRows.find((row) => row.execution_id === input.trade.id);
    if (
      covered.has(input.trade.id) ||
      !fill ||
      !rawRow ||
      input.order.id !== rawRow.order_ref ||
      input.trade.side !== fill.side ||
      Math.abs(input.trade.quantity_shares - fill.quantity) > 1e-8 ||
      Math.abs(input.trade.price - fill.price) > 1e-8 ||
      input.trade.native_fee === null ||
      fill.commission === null ||
      Math.abs(input.trade.native_fee - fill.commission) > 1e-8 ||
      Date.parse(input.trade.time) !== Date.parse(nativeMoscowTimestamp(fill.time))
    )
      return unavailable("COST_INPUT_DOES_NOT_MATCH_ACTUAL_NATIVE_EXECUTION");
    covered.add(input.trade.id);
  }
  if (covered.size !== actual.size) return unavailable("COST_INPUTS_DO_NOT_COVER_ALL_ACTUAL_FILLS");
  const cells = pool.costs.map((cost) => {
    const calculate = cost.id === "native" ? repriceExecutions : conservativeRepriceExecutions;
    const repriced = calculate(
      inputs.map((input) => ({
        ...input,
        target_slippage_steps: cost.targetSteps,
        target_commission_fraction: pool.commissionPercent / 100,
      })),
    );
    return {
      sizing_id: sizingId,
      sizing_version: sizing.version,
      cost_id: cost.id,
      cost_version: cost.version,
      native_fill_reuse: true,
      physical_run_required: cost.id === "native",
      repriced,
    };
  });
  return {
    status: cells.every((cell) => cell.repriced.status === "COMPUTED")
      ? ("COMPUTED" as const)
      : ("NOT_APPLICABLE" as const),
    model_version: COST_SIZING_COMPARISON_VERSION,
    pool_hash: arcFingerprint(pool),
    sizing_id: sizingId,
    actual_fills: actual.size,
    reason: cells.every((cell) => cell.repriced.status === "COMPUTED")
      ? null
      : "COST_MODEL_EVIDENCE_NOT_APPLICABLE",
    cells,
    sizing_orders_verified: seen.size,
    filled_sizing_orders_verified: seen.size - verifiedUnfilled,
    cancelled_zero_fill_orders_verified: verifiedUnfilled,
    classification: pool.classification,
  };
}

/** Existing ARC lifecycle/budget/queue/recovery stays authoritative; this wrapper only enriches findings. */
export function costSizingExecutor(
  raw: unknown,
  executeNative: ArcExecutor,
  loadEvidence: (experimentId: string) => Promise<CostSizingEvidence>,
): ArcExecutor {
  const pool = costSizingComparisonInput.parse(raw),
    poolHash = arcFingerprint(pool);
  return async (job) => {
    if (job.plan.execution.comparison_id !== poolHash)
      throw new Error("Comparison job is outside immutable preregistered pool");
    const policy = sizingPolicySchema.parse(job.plan.execution.position_sizing);
    if (arcFingerprint(policy.limits) !== arcFingerprint(pool.sizing_limits))
      throw new Error("Comparison job risk limits differ from frozen pool");
    const sizingId = pool.sizing.find(
      (sizing) => arcFingerprint(sizing.model) === arcFingerprint(policy.model),
    )?.id;
    if (!sizingId) throw new Error("Missing comparison sizing variant");
    const result = await executeNative(job);
    if (result.actualPasses !== 1)
      throw new Error("Comparison native accounting must prove exactly one actual pass");
    return attachCostSizingFindings(pool, sizingId, result, await loadEvidence(result.experimentId));
  };
}

/** Also usable by the existing recovery reconciler after a proven native completion. */
export function attachCostSizingFindings(
  raw: unknown,
  sizingId: string,
  result: ArcExecutionResult,
  evidence: CostSizingEvidence,
): ArcExecutionResult {
  const comparison = evaluateCostSizingRun(raw, sizingId, evidence);
  const priorComparison = z.object({
    type: z.literal("PREREGISTERED_COST_SIZING_COMPARISON"),
    comparison: z.object({ pool_hash: z.literal(comparison.pool_hash), sizing_id: z.literal(sizingId) }),
  });
  const previous = (result.findings ?? []).filter((finding) => !priorComparison.safeParse(finding).success);
  return {
    ...result,
    verdict:
      comparison.status === "COMPUTED"
        ? result.verdict === "REJECT"
          ? "REJECT"
          : "NEEDS_MORE_TESTING"
        : "INVALID_EXPERIMENT",
    findings: [
      ...previous,
      {
        type: "PREREGISTERED_COST_SIZING_COMPARISON",
        comparison,
        resource_usage: { native_passes: result.actualPasses, deterministic_repricings: 1, total_tasks: 2 },
      },
    ],
  };
}
