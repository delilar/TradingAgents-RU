// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { declarationSchema, declarationSignals } from "./declarative-strategy.js";
import { executionCost } from "./quant-foundation.js";

const instant = z.number().int().nonnegative().max(8640000000000000);
const money = z.number().finite().nonnegative();
const positive = z.number().finite().positive();
const ticker = z.string().regex(/^[A-Z][A-Z0-9]{0,15}$/);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/);
const bar = z.strictObject({
  startAt: instant,
  closedAt: instant,
  availableAt: instant,
  close: positive,
  high: positive.optional(),
  low: positive.optional(),
  volume: money.optional(),
});
const tab = z.strictObject({
  id: identifier,
  ticker,
  timeframe: z.enum(["Min30", "Hour1", "Day"]),
  role: z.enum(["EXECUTION", "SIGNAL"]),
  maxAgeMs: z
    .number()
    .int()
    .positive()
    .max(7 * 86400000),
  bars: z.array(bar).max(10000),
});
export const generationTopologyInput = z.strictObject({
  model_version: z.literal("generation-topology-v1"),
  topology: z.enum(["single_tab", "multi_tab", "multi_timeframe", "pairs"]),
  decisionAt: instant,
  tabs: z.array(tab).min(1).max(8),
  signalRule: z
    .discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("declarative_tabs"),
        combination: z.enum(["independent", "primary_and_filters"]),
        declarations: z
          .array(
            z.strictObject({
              tab: identifier,
              declaration: declarationSchema,
              fast: z.number().int().min(2).max(100),
              slow: z.number().int().min(3).max(200),
            }),
          )
          .min(1)
          .max(8),
      }),
      z.strictObject({
        kind: z.literal("pair_log_ratio_zscore"),
        left: identifier,
        right: identifier,
        lookback: z.number().int().min(3).max(200),
        entryZ: positive.max(10),
        exitZ: money.max(10),
      }),
    ])
    .optional(),
  portfolio: z.strictObject({
    cash: money,
    capital: positive,
    markMaxAgeMs: z
      .number()
      .int()
      .positive()
      .max(7 * 86400000),
    positions: z
      .array(
        z.strictObject({
          ticker,
          shares: z.number().int().positive(),
          mark: positive,
          markAt: instant,
          risk: money,
        }),
      )
      .max(100),
  }),
  limits: z.strictObject({ aggregate: money, perInstrument: money, portfolioRisk: money }),
  proposals: z
    .array(
      z.strictObject({
        tab: identifier,
        side: z.enum(["BUY", "SELL", "SHORT", "COVER"]),
        shares: z.number().int().positive(),
        lotSize: z.number().int().positive(),
        tickSize: positive,
        slippageSteps: z.number().int().min(0).max(1000),
        commissionFraction: z.number().min(0).max(1),
        stopPrice: positive.optional(),
      }),
    )
    .max(8),
});

/**
 * Pure research readiness check. Times and marked inventory are caller-supplied
 * observations. No actual exchange availability, pair atomicity, native support
 * or admission is inferred from those observations.
 */
export function runGenerationTopologyCheck(raw: unknown) {
  const input = generationTopologyInput.parse(raw);
  const fingerprint = arcFingerprint(JSON.parse(JSON.stringify(input)));
  const selected: {
    tab: string;
    ticker: string;
    timeframe: string;
    closedAt: number;
    availableAt: number;
    close: number;
  }[] = [];
  const estimates: {
    tab: string;
    ticker: string;
    shares: number;
    estimatedPrice: number;
    fee: number;
    risk: number | null;
  }[] = [];
  let signalResult: unknown = null;
  const result = (
    status: "UNDETERMINED" | "UNSUPPORTED" | "SYNCHRONIZED_PLAN_ONLY",
    reason: string | null,
    totals: { cashDebit: number; aggregate: number; risk: number } | null = null,
  ) => ({
    model_version: input.model_version,
    fingerprint,
    topology: input.topology,
    status,
    reason,
    native_supported: input.topology === "single_tab" && status === "SYNCHRONIZED_PLAN_ONLY",
    permits_admission: false,
    permits_order_submission: false,
    selected,
    signal_result: signalResult,
    estimates,
    totals,
    native_support_scope: "TOPOLOGY_ONLY",
    basis: "SUPPLIED_OBSERVATIONS_NOT_SOURCE_CERTIFICATE",
  });
  const tabs = input.tabs;
  const exec = tabs.filter((t) => t.role === "EXECUTION");
  if (
    new Set(tabs.map((t) => t.id)).size !== tabs.length ||
    new Set(exec.map((t) => t.ticker)).size !== exec.length
  )
    return result("UNDETERMINED", "DUPLICATE_TAB_OR_EXECUTION_INSTRUMENT");
  const symbols = new Set(tabs.map((t) => t.ticker)),
    frames = new Set(tabs.map((t) => t.timeframe));
  const shapeValid =
    input.topology === "single_tab"
      ? tabs.length === 1 && exec.length === 1
      : input.topology === "pairs"
        ? tabs.length === 2 && symbols.size === 2 && frames.size === 1 && exec.length === 2
        : input.topology === "multi_timeframe"
          ? tabs.length >= 2 && symbols.size === 1 && frames.size === tabs.length && exec.length === 1
          : tabs.length >= 2 && exec.length >= 1;
  if (!shapeValid) return result("UNSUPPORTED", "TOPOLOGY_SHAPE_UNSUPPORTED");
  const history = new Map<string, z.output<typeof bar>[]>();
  for (const t of tabs) {
    // Preserve supplied event order; duplicates and overlaps are ambiguous.
    const observed = t.bars.filter((b) => b.availableAt <= input.decisionAt);
    const exactDuration = t.timeframe === "Hour1" ? 3600000 : t.timeframe === "Min30" ? 1800000 : null;
    if (
      observed.some(
        (b, i) =>
          b.startAt >= b.closedAt ||
          b.availableAt < b.closedAt ||
          (exactDuration !== null
            ? b.closedAt - b.startAt !== exactDuration
            : b.closedAt - b.startAt > 86400000) ||
          (i > 0 && b.startAt < observed[i - 1]!.closedAt),
      )
    )
      return result("UNDETERMINED", "INVALID_BAR_CLOCK_OR_OVERLAP");
    const ready = observed.at(-1);
    if (!ready || input.decisionAt - ready.closedAt > t.maxAgeMs)
      return result("UNDETERMINED", "MISSING_OR_STALE_COMPLETED_BAR");
    selected.push({
      tab: t.id,
      ticker: t.ticker,
      timeframe: t.timeframe,
      closedAt: ready.closedAt,
      availableAt: ready.availableAt,
      close: ready.close,
    });
    history.set(t.id, observed);
  }
  // Equal-frequency observations must correspond to the same exchange close.
  for (const frame of frames) {
    if (new Set(selected.filter((s) => s.timeframe === frame).map((s) => s.closedAt)).size > 1)
      return result("UNDETERMINED", "UNSYNCHRONIZED_EQUAL_FREQUENCY_CLOSES");
  }
  if (input.topology === "multi_timeframe") {
    const duration = { Min30: 1800000, Hour1: 3600000, Day: 86400000 };
    const primary = selected.find((s) => s.tab === exec[0]!.id)!;
    for (const signal of tabs.filter((t) => t.role === "SIGNAL")) {
      if (duration[signal.timeframe] <= duration[exec[0]!.timeframe])
        return result("UNSUPPORTED", "HIGHER_TIMEFRAME_FILTER_REQUIRED");
      const bar = history.get(signal.id)!.at(-1)!;
      if (bar.closedAt > primary.closedAt) return result("UNDETERMINED", "SIGNAL_CLOSE_AFTER_EXECUTION_BAR");
      // Intraday intervals have a fixed length. A complete additional interval
      // since the selected close means this filter missed a scheduled update.
      // Daily sessions need an exchange calendar and retain their explicit maxAge.
      if (signal.timeframe !== "Day" && primary.closedAt - bar.closedAt >= duration[signal.timeframe])
        return result("UNDETERMINED", "EXPECTED_HIGHER_TIMEFRAME_CLOSE_MISSING");
    }
  }
  const rule = input.signalRule;
  if (input.topology === "pairs" && rule?.kind !== "pair_log_ratio_zscore")
    return result("UNSUPPORTED", "PAIR_RULE_REQUIRED");
  if (rule?.kind === "pair_log_ratio_zscore") {
    if (
      input.topology !== "pairs" ||
      rule.left === rule.right ||
      !history.has(rule.left) ||
      !history.has(rule.right) ||
      rule.exitZ >= rule.entryZ
    )
      return result("UNSUPPORTED", "PAIR_RULE_SCOPE_UNSUPPORTED");
    const n = rule.lookback + 1,
      l = history.get(rule.left)!.slice(-n),
      r = history.get(rule.right)!.slice(-n);
    if (l.length !== n || r.length !== n || l.some((b, i) => b.closedAt !== r[i]!.closedAt))
      return result("UNDETERMINED", "PAIR_HISTORY_NOT_SYNCHRONIZED");
    const values = l.map((b, i) => Math.log(b.close) - Math.log(r[i]!.close));
    // Current spread is compared only against strictly preceding pairs.
    const reference = values.slice(0, -1),
      mean = reference.reduce((s, v) => s + v, 0) / reference.length;
    const sd = Math.sqrt(reference.reduce((s, v) => s + (v - mean) ** 2, 0) / (reference.length - 1));
    if (!Number.isFinite(sd) || sd <= 0) return result("UNDETERMINED", "PAIR_VARIANCE_UNAVAILABLE");
    const zscore = (values.at(-1)! - mean) / sd;
    const action =
      zscore >= rule.entryZ
        ? "SHORT_LEFT_LONG_RIGHT"
        : zscore <= -rule.entryZ
          ? "LONG_LEFT_SHORT_RIGHT"
          : Math.abs(zscore) <= rule.exitZ
            ? "EXIT_PAIR"
            : "HOLD";
    signalResult = {
      kind: rule.kind,
      left: rule.left,
      right: rule.right,
      reference_count: reference.length,
      current_closed_at: l.at(-1)!.closedAt,
      zscore,
      action,
    };
    if (action !== "HOLD" || input.proposals.length)
      return result("UNSUPPORTED", "ATOMIC_PAIR_AND_SHORT_EXECUTION_UNSUPPORTED");
  } else if (rule) {
    const declarations = rule.declarations;
    if (
      new Set(declarations.map((d) => d.tab)).size !== tabs.length ||
      declarations.length !== tabs.length ||
      declarations.some((d) => !history.has(d.tab)) ||
      (rule.combination === "primary_and_filters") !== (input.topology === "multi_timeframe")
    )
      return result("UNSUPPORTED", "DECLARATIVE_TOPOLOGY_RULE_SCOPE_UNSUPPORTED");
    const signals = new Map<string, string>();
    for (const spec of declarations) {
      if (spec.declaration.atr_stop)
        return result("UNSUPPORTED", "ATR_TOPOLOGY_REQUIRES_EXECUTED_ENTRY_BASIS");
      const bars = history.get(spec.tab)!;
      if (
        bars.length > 500 ||
        spec.fast >= spec.slow ||
        bars.some(
          (b) =>
            b.high === undefined ||
            b.low === undefined ||
            b.low > b.close ||
            b.high < b.close ||
            (spec.declaration.filters.includes("volume") && b.volume === undefined),
        )
      )
        return result("UNDETERMINED", "DECLARATIVE_OBSERVATIONS_UNAVAILABLE");
      const decision = declarationSignals(
        spec.declaration,
        bars.map((b) => ({
          close: b.close,
          high: b.high!,
          low: b.low!,
          ...(b.volume === undefined ? {} : { volume: b.volume }),
        })),
        spec.fast,
        spec.slow,
      ).at(-1);
      if (!decision || decision === "warmup") return result("UNDETERMINED", "DECLARATIVE_WARMUP_INCOMPLETE");
      signals.set(spec.tab, decision);
    }
    const combined = exec.map((t) => {
      const own = signals.get(t.id)!;
      return {
        tab: t.id,
        decision:
          rule.combination === "primary_and_filters" &&
          own === "enter" &&
          tabs.some((x) => x.role === "SIGNAL" && signals.get(x.id) !== "enter")
            ? "hold"
            : own,
      };
    });
    signalResult = {
      kind: rule.kind,
      combination: rule.combination,
      per_tab: Object.fromEntries(signals),
      execution_decisions: combined,
    };
    if (
      input.proposals.some((p) => {
        const d = combined.find((c) => c.tab === p.tab)?.decision;
        return p.side === "BUY" ? d !== "enter" : p.side === "SELL" ? d !== "exit" : true;
      })
    )
      return result("UNDETERMINED", "PROPOSAL_CONFLICTS_WITH_SYNCHRONIZED_SIGNAL");
  }
  if (input.proposals.some((p) => p.side === "SHORT" || p.side === "COVER"))
    return result("UNSUPPORTED", "SHORT_INVENTORY_AND_ATOMIC_PAIR_EXECUTION_UNSUPPORTED");
  const { portfolio, limits } = input;
  if (
    new Set(portfolio.positions.map((p) => p.ticker)).size !== portfolio.positions.length ||
    portfolio.positions.some(
      (p) => p.markAt > input.decisionAt || input.decisionAt - p.markAt > portfolio.markMaxAgeMs,
    )
  )
    return result("UNDETERMINED", "INVALID_OR_STALE_PORTFOLIO_MARK");
  const positions = new Map(portfolio.positions.map((p) => [p.ticker, p]));
  if (portfolio.positions.some((p) => p.shares * p.mark > limits.perInstrument + 1e-8))
    return result("UNDETERMINED", "PER_INSTRUMENT_LIMIT");
  let aggregate = portfolio.positions.reduce((sum, p) => sum + p.shares * p.mark, 0);
  let risk = portfolio.positions.reduce((sum, p) => sum + p.risk, 0);
  if (Math.abs(portfolio.cash + aggregate - portfolio.capital) > 1e-6)
    return result("UNDETERMINED", "PORTFOLIO_CAPITAL_RECONCILIATION_FAILED");
  let cashDebit = 0;
  if (new Set(input.proposals.map((p) => p.tab)).size !== input.proposals.length)
    return result("UNDETERMINED", "DUPLICATE_PROPOSAL_FOR_TAB");
  if (input.topology === "pairs" && input.proposals.length !== 0 && input.proposals.length !== 2)
    return result("UNDETERMINED", "INCOMPLETE_PAIR_PROPOSAL");
  for (const p of input.proposals) {
    const leg = exec.find((t) => t.id === p.tab);
    const current = selected.find((s) => s.tab === p.tab);
    if (!leg || !current || p.shares % p.lotSize !== 0)
      return result("UNDETERMINED", "INVALID_EXECUTION_TAB_OR_LOT");
    const held = positions.get(leg.ticker);
    if (p.side === "SELL" && p.shares > (held?.shares ?? 0))
      return result("UNSUPPORTED", "INSUFFICIENT_LONG_INVENTORY");
    const quantity = (p.side === "BUY" ? 1 : -1) * p.shares;
    if (quantity < 0 && current.close <= p.tickSize * p.slippageSteps)
      return result("UNDETERMINED", "INVALID_ADVERSE_EXECUTION_ESTIMATE");
    const estimate = executionCost({
      price: current.close,
      quantity,
      tick_size: p.tickSize,
      slippage_steps: p.slippageSteps,
      commission_fraction: p.commissionFraction,
    });
    const value = p.shares * estimate.fill_price;
    let orderRisk: number | null = null;
    if (p.side === "BUY") {
      if (p.stopPrice === undefined || p.stopPrice >= estimate.fill_price)
        return result("UNDETERMINED", "PROPOSED_RISK_BASIS_UNAVAILABLE");
      if (p.stopPrice <= p.tickSize * p.slippageSteps)
        return result("UNDETERMINED", "INVALID_ADVERSE_STOP_ESTIMATE");
      const stop = executionCost({
        price: p.stopPrice,
        quantity: -p.shares,
        tick_size: p.tickSize,
        slippage_steps: p.slippageSteps,
        commission_fraction: p.commissionFraction,
      });
      orderRisk = (estimate.fill_price - stop.fill_price) * p.shares + estimate.commission + stop.commission;
      risk += orderRisk;
      cashDebit += value + estimate.commission;
      aggregate += value;
      if (value + (held ? held.shares * held.mark : 0) > limits.perInstrument + 1e-8)
        return result("UNDETERMINED", "PER_INSTRUMENT_LIMIT");
    }
    // No assumed sell proceeds, collateral release or reduced exposure until
    // fills actually reconcile in an execution ledger.
    estimates.push({
      tab: leg.id,
      ticker: leg.ticker,
      shares: p.shares,
      estimatedPrice: estimate.fill_price,
      fee: estimate.commission,
      risk: orderRisk,
    });
  }
  if (
    cashDebit > portfolio.cash + 1e-8 ||
    aggregate > limits.aggregate + 1e-8 ||
    risk > limits.portfolioRisk + 1e-8
  )
    return result("UNDETERMINED", "SHARED_CAPITAL_OR_RISK_LIMIT");
  return result(
    "SYNCHRONIZED_PLAN_ONLY",
    input.topology === "single_tab" ? null : "NATIVE_TOPOLOGY_NOT_SUPPORTED",
    { cashDebit, aggregate, risk },
  );
}
