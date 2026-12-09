// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { financialMetrics } from "./quant-foundation.js";
import {
  cscvPbo,
  deflatedSharpe,
  probabilisticSharpe,
  stationaryBootstrap,
} from "./statistical-validation.js";

// Primary formula sources: Bailey/Lopez de Prado (2012) sharpe-frontier.pdf,
// (2014) deflated-sharpe.pdf and Bailey et al. (2015) backtest-prob.pdf at davidhbailey.com/dhbpapers/.
// PSR uses per-observation Sharpe and non-excess kurtosis; DSR requires independent-trial evidence.
const num = z.number().finite(),
  prob = num.min(0).max(1),
  flag = z.boolean().nullable(),
  digest = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/);
export const finalCriteria = z.strictObject({
  schema_version: z.literal(1),
  min_closed_trades: z.number().int().positive(),
  max_drawdown_percent: num.positive().max(100),
  min_profit_factor: num.positive(),
  min_annual_sharpe: num,
  min_net_return: num,
  min_excess_return: num,
  min_psr: prob,
  min_dsr: prob,
  min_observations: z.number().int().min(3),
  bootstrap: z.strictObject({
    expected_block_length: num.min(1),
    replications: z.number().int().min(100).max(10000),
    seed: z.number().int().min(0).max(4294967295),
    min_mean_lower_bound: num,
  }),
  min_positive_wf_fraction: prob,
  min_parameter_positive_fraction: prob,
  require_pbo: z.boolean(),
  max_pbo: prob,
  pbo_blocks: z
    .number()
    .int()
    .min(4)
    .max(12)
    .refine((n) => n % 2 === 0),
});
export const finalTrialEvidence = z.strictObject({
  provenance: z.literal("VERIFIED_GLOBAL_TRIAL_REGISTRY"),
  registry_snapshot_hash: digest,
  scope_complete: z.boolean(),
  confidence: z.enum(["VERIFIED", "UNKNOWN"]),
  method: z.enum(["VALIDATED_INDEPENDENCE_DESIGN", "UNKNOWN"]),
  independence_evidence_ref: z.string().min(1).nullable(),
  effective_independent_trials: num.min(1).nullable(),
  sharpe_variance: num.nonnegative().nullable(),
  aligned_returns_matrix: z.array(z.array(num)).nullable(),
});
export const finalEvidence = z.strictObject({
  statistical_evidence_version: z.union([z.literal(3), z.literal(4)]).optional(),
  scope: z.enum(["RESEARCH", "TEST_ONLY"]),
  returns: z.array(num).nullable(),
  periods_per_year: num.positive().nullable(),
  net_return: num.nullable(),
  closed_net_pnl: z.array(num).nullable(),
  confirmed_drawdown_percent: num.nonnegative().max(100).nullable(),
  native_reconciled: flag,
  cash_identity_reconciled: flag,
  calendar_verified: flag,
  corporate_actions_verified: flag,
  causal_execution_verified: flag,
  psr_assumptions_verified: flag,
  benchmark: z
    .strictObject({
      net_return: num,
      matched_periods: z.boolean(),
      includes_costs_and_cash: z.boolean(),
      dividends_verified: z.boolean(),
    })
    .nullable(),
  walk_forward_returns: z.array(num.nullable()).nullable(),
  parameter_neighbour_returns: z.array(num.nullable()).nullable(),
  stress: z.array(
    z.strictObject({
      kind: z.enum(["COMMISSION", "SLIPPAGE"]),
      provenance: z.enum(["VERIFIED_NATIVE_RERUN", "FIXED_FILL_REPRICING"]),
      identity_verified: z.boolean(),
      net_return: num.nullable(),
    }),
  ),
  provenance: z.strictObject({
    experiment_id: z.string().min(1),
    strategy_hash: digest,
    dataset_hash: digest,
    engine_hash: digest,
    protocol_hash: digest,
    candidate_set_hash: digest,
    holdout_reservation_id: z.string().min(1).nullable(),
    holdout_evaluation_id: z.string().min(1).nullable(),
    registry_link_verified: flag,
    cutoff_verified: flag,
    sealed_holdout_verified: flag,
  }),
  trials: finalTrialEvidence.nullable(),
});
export type FinalCriteria = z.infer<typeof finalCriteria>;
export type FinalEvidence = z.infer<typeof finalEvidence>;
export type FinalStatus =
  | "ACCEPT"
  | "REJECT"
  | "NEEDS_MORE_TESTING"
  | "INSUFFICIENT_DATA"
  | "INVALID_EXPERIMENT";
/** Trusted archive-derived inputs only. This function issues a decision, never a production certificate. */
export function assessFinalEvidence(rawCriteria: unknown, rawEvidence: unknown) {
  const c = finalCriteria.safeParse(rawCriteria),
    e = finalEvidence.safeParse(rawEvidence);
  if (!c.success || !e.success)
    return {
      status: "INVALID_EXPERIMENT" as FinalStatus,
      reasons: ["Malformed frozen criteria or evidence"],
      metrics: null,
      certificate_eligible: false,
      scope: e.success ? e.data.scope : null,
    };
  const criteria = c.data,
    x = e.data,
    invalid: string[] = [],
    missing: string[] = [],
    needs: string[] = [],
    rejected: string[] = [];
  const p = x.provenance;
  if (
    p.registry_link_verified !== true ||
    p.cutoff_verified !== true ||
    p.sealed_holdout_verified !== true ||
    p.holdout_reservation_id === null ||
    p.holdout_evaluation_id === null
  )
    missing.push("Verified one-use sealed holdout and immutable provenance linkage required");
  for (const key of ["native_reconciled", "cash_identity_reconciled", "causal_execution_verified"] as const)
    if (x[key] !== true) needs.push(`${key} is not verified`);
  for (const key of ["calendar_verified", "corporate_actions_verified", "psr_assumptions_verified"] as const)
    if (x[key] !== true) missing.push(`${key} is not verified`);
  let metrics: ReturnType<typeof financialMetrics> | null = null;
  let psr: ReturnType<typeof probabilisticSharpe> | null = null,
    dsr: ReturnType<typeof deflatedSharpe> | null = null,
    pbo: ReturnType<typeof cscvPbo> | null = null,
    bootstrap: ReturnType<typeof stationaryBootstrap> | null = null;
  if (x.periods_per_year === null) missing.push("Verified annual observation frequency unavailable");
  if (x.returns === null || x.returns.length < criteria.min_observations)
    missing.push("Insufficient actual marked-equity return observations");
  if (x.returns?.some((r) => r <= -1)) invalid.push("Invalid simple return at or below minus one");
  if (
    x.periods_per_year !== null &&
    x.returns !== null &&
    x.returns.length >= 3 &&
    !x.returns.some((r) => r <= -1)
  ) {
    const equity = [1];
    for (const r of x.returns) equity.push(equity.at(-1)! * (1 + r));
    metrics = financialMetrics(equity, x.periods_per_year, x.closed_net_pnl);
    if (metrics.status !== "COMPUTED") missing.push("Equity-derived financial metrics unavailable");
    else {
      if (x.net_return === null || !Number.isFinite(metrics.net_return))
        missing.push("Verified net return unavailable");
      else if (Math.abs(metrics.net_return - x.net_return) > 1e-8)
        invalid.push("Reported net return differs from actual marked return series");
      if (x.confirmed_drawdown_percent === null) missing.push("Confirmed marked drawdown unavailable");
      else if (Math.abs(metrics.max_drawdown * 100 - x.confirmed_drawdown_percent) > 1e-6)
        invalid.push("Confirmed drawdown differs from marked return series");
      if (x.closed_net_pnl === null || x.closed_net_pnl.length < criteria.min_closed_trades)
        missing.push("Insufficient independently closed trades");
      if (metrics.profit_factor === null)
        missing.push("Profit factor unavailable, including zero loss denominator");
      else if (metrics.profit_factor < criteria.min_profit_factor)
        rejected.push("Profit factor below frozen threshold");
      if (metrics.sharpe === null) missing.push("Annual Sharpe unavailable");
      else if (metrics.sharpe < criteria.min_annual_sharpe)
        rejected.push("Annual Sharpe below frozen threshold");
      if (x.net_return !== null && x.net_return < criteria.min_net_return)
        rejected.push("Net return below frozen threshold");
      if (
        x.confirmed_drawdown_percent !== null &&
        x.confirmed_drawdown_percent > criteria.max_drawdown_percent
      )
        rejected.push("Marked drawdown exceeds frozen maximum");
    }
    const canAssessSharpe =
      x.statistical_evidence_version === undefined ||
      (x.psr_assumptions_verified === true && x.returns.length >= criteria.min_observations);
    if (canAssessSharpe) {
      psr = probabilisticSharpe(x.returns, criteria.min_annual_sharpe / Math.sqrt(x.periods_per_year));
      if (psr.status !== "COMPUTED") missing.push(`PSR unavailable: ${psr.reason}`);
      else if (psr.value < criteria.min_psr) rejected.push("PSR below frozen probability threshold");
    }
    const t = x.trials;
    if (
      !t ||
      !t.scope_complete ||
      t.confidence !== "VERIFIED" ||
      t.method !== "VALIDATED_INDEPENDENCE_DESIGN" ||
      !t.independence_evidence_ref ||
      t.effective_independent_trials === null ||
      t.sharpe_variance === null
    )
      missing.push("Validated global multiplicity scope and independent-trial evidence unavailable");
    else if (t.effective_independent_trials > 1 && t.effective_independent_trials < 2)
      missing.push("DSR extreme-value approximation is unsupported near one effective trial");
    else if (canAssessSharpe) {
      dsr = deflatedSharpe(x.returns, t.sharpe_variance, t.effective_independent_trials);
      if (dsr.status !== "COMPUTED") missing.push(`DSR unavailable: ${dsr.reason}`);
      else if (dsr.value < criteria.min_dsr) rejected.push("DSR below frozen probability threshold");
    }
    if (criteria.require_pbo) {
      if (!t?.scope_complete || t.aligned_returns_matrix === null || t.aligned_returns_matrix === undefined)
        missing.push("Comparable global trial matrix unavailable for required PBO");
      else {
        pbo = cscvPbo(t.aligned_returns_matrix, criteria.pbo_blocks);
        if (pbo.status !== "COMPUTED") missing.push(`PBO unavailable: ${pbo.reason}`);
        else if (pbo.value > criteria.max_pbo) rejected.push("PBO exceeds frozen maximum");
      }
    }
    bootstrap = stationaryBootstrap(
      x.returns,
      criteria.bootstrap.expected_block_length,
      criteria.bootstrap.replications,
      criteria.bootstrap.seed,
    );
    if (bootstrap.status !== "COMPUTED") missing.push("Block bootstrap unavailable");
    else if (bootstrap.mean_interval_95![0]! < criteria.bootstrap.min_mean_lower_bound)
      rejected.push("Block-bootstrap mean lower bound below frozen threshold");
  }
  const benchmark = x.benchmark;
  if (
    !benchmark ||
    !benchmark.matched_periods ||
    !benchmark.includes_costs_and_cash ||
    !benchmark.dividends_verified
  )
    missing.push("Matched cost/cash/dividend-adjusted benchmark unavailable");
  else if (x.net_return !== null && x.net_return - benchmark.net_return < criteria.min_excess_return)
    rejected.push("After-cost benchmark excess return below frozen threshold");
  const fractions = { walk_forward: null as number | null, parameter_neighbours: null as number | null };
  for (const [name, values, threshold] of [
    ["walk_forward", x.walk_forward_returns, criteria.min_positive_wf_fraction],
    ["parameter_neighbours", x.parameter_neighbour_returns, criteria.min_parameter_positive_fraction],
  ] as const) {
    if (!values?.length || values.some((v) => v === null))
      missing.push(`Complete ${name} outcomes unavailable`);
    else {
      const fraction = values.filter((v) => v! > 0).length / values.length;
      fractions[name] = fraction;
      if (fraction < threshold) rejected.push(`${name} positive fraction below frozen threshold`);
    }
  }
  for (const kind of ["COMMISSION", "SLIPPAGE"] as const) {
    const stresses = x.stress.filter((s) => s.kind === kind);
    if (
      stresses.length !== 1 ||
      stresses[0]!.provenance !== "VERIFIED_NATIVE_RERUN" ||
      !stresses[0]!.identity_verified ||
      stresses[0]!.net_return === null
    )
      missing.push(`Verified native ${kind} stress unavailable; fixed-fill sensitivities do not qualify`);
    else if (stresses[0]!.net_return! < criteria.min_net_return)
      rejected.push(`Native ${kind} stress return below frozen threshold`);
  }
  const status: FinalStatus = invalid.length
    ? "INVALID_EXPERIMENT"
    : missing.length
      ? "INSUFFICIENT_DATA"
      : needs.length
        ? "NEEDS_MORE_TESTING"
        : rejected.length
          ? "REJECT"
          : "ACCEPT";
  return {
    status,
    reasons: [...invalid, ...missing, ...needs, ...rejected],
    metrics: { financial: metrics, psr, dsr, pbo, bootstrap, fractions },
    certificate_eligible: status === "ACCEPT" && x.scope === "RESEARCH",
    scope: x.scope,
  };
}
