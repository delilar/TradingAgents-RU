// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import type { FinalBenchmarkPolicy } from "./final-benchmark.js";
import { trustedFinalV4Receipt, v4MarketEvidence } from "./final-v4-trust.js";
import { nativeMoscowTimestamp } from "./native-equity.js";
import { corporateLedgerInput, evaluateCorporateTotalReturn } from "./osdata-corporate-ledger.js";
import { marketIdentity } from "./osdata-market-evidence.js";
import { executionCost, financialMetrics } from "./quant-foundation.js";

const marketSchema = z.object({
  ticker: z.string(),
  timeframe: z.string(),
  sha256: z.string(),
  time_zone: z.literal("Europe/Moscow"),
  timestamp_basis: z.literal("bar_start"),
  candles: z.array(
    z.object({
      date: z.iso.date(),
      time: z.string().regex(/^\d{6}$/),
      prices: z.tuple([z.number(), z.number(), z.number(), z.number().positive(), z.number()]),
    }),
  ),
});
type Fill = z.input<typeof corporateLedgerInput.shape.fills.element>;
type Spec = {
  ticker: string;
  from: string;
  to: string;
  timeframe?: string | undefined;
  capital: number;
  datasetHash: string;
  classification: "TEST_ONLY" | "RESEARCH";
  protocolHash: string;
  candidateId: string;
  cutoff: string;
  archivedIdentity?: unknown;
  evaluationRun?: string;
};

/** Authenticates the externally reviewed market source and reconstructs raw
 * total-return values from actual archived executions. No evidence booleans
 * or source hash provided on its own creates readiness/admission. */
export function reconstructV4Corporate(
  raw: unknown,
  market: unknown,
  scope: Spec,
  fills: Fill[],
  benchmarkPolicy: FinalBenchmarkPolicy,
) {
  const fail = (reason: string) => ({
    status: "INSUFFICIENT_DATA" as const,
    reason,
    strategy: null,
    benchmark: null,
    metrics: null,
    marks: null,
    receipt_hash: null,
    periods_per_year: null,
  });
  const receipt = v4MarketEvidence.safeParse(raw),
    bars = marketSchema.safeParse(market);
  if (!receipt.success || !bars.success || !trustedFinalV4Receipt(receipt.data, scope.classification))
    return fail("V4_INDEPENDENT_MARKET_AUTHORITY_UNVERIFIED");
  const p = receipt.data.body,
    b = bars.data;
  if (
    p.identity.ticker !== scope.ticker ||
    b.ticker !== scope.ticker ||
    b.timeframe !== (scope.timeframe ?? "Day") ||
    p.protocol_hash !== scope.protocolHash ||
    p.candidate_id !== scope.candidateId ||
    p.dataset_hash !== scope.datasetHash ||
    p.evaluation_run !== scope.evaluationRun ||
    b.sha256 !== scope.datasetHash ||
    p.market_snapshot_hash !== arcFingerprint(market) ||
    Date.parse(p.cutoff) !== Date.parse(scope.cutoff) ||
    Date.parse(p.period_from) !== Date.parse(scope.from + "T00:00:00+03:00") ||
    Date.parse(p.cutoff) > Date.parse(scope.to + "T23:59:59.999+03:00")
  )
    return fail("V4_MARKET_SCOPE_OR_SNAPSHOT_MISMATCH");
  const archivedIdentity = marketIdentity.safeParse(scope.archivedIdentity);
  if (
    (scope.classification === "RESEARCH" && !archivedIdentity.success) ||
    (scope.archivedIdentity !== undefined &&
      (!archivedIdentity.success || arcFingerprint(archivedIdentity.data) !== arcFingerprint(p.identity)))
  )
    return fail("V4_EXACT_ARCHIVED_INSTRUMENT_IDENTITY_REQUIRED");
  const candles = new Map<string, number>();
  for (const c of b.candles) {
    const start = nativeMoscowTimestamp(
      `${c.date}T${c.time.slice(0, 2)}:${c.time.slice(2, 4)}:${c.time.slice(4)}`,
    );
    if (c.date < scope.from || c.date > scope.to || candles.has(start))
      return fail("V4_DUPLICATE_OR_OUT_OF_SCOPE_CANDLE");
    candles.set(start, c.prices[3]);
  }
  const starts = [...candles.keys()].filter((t) => Date.parse(t) < Date.parse(p.cutoff));
  // A signed independent mark grid must enumerate every included bar in order.
  // Where a feed carries an unfinished tail, it cannot be certified by this version.
  const duration = b.timeframe === "Hour1" ? 3600000 : b.timeframe === "Min30" ? 1800000 : 86400000;
  if (
    starts.some((t, i) => i > 0 && Date.parse(t) <= Date.parse(starts[i - 1]!)) ||
    starts.length !== p.marks.length ||
    p.marks.some((m, i) => {
      const start = Date.parse(m.bar_start),
        close = Date.parse(m.bar_close),
        available = Date.parse(m.available_at);
      return (
        start !== Date.parse(starts[i]!) ||
        m.price !== candles.get(starts[i]!) ||
        close <= start ||
        close > start + duration ||
        (b.timeframe !== "Day" && close !== start + duration) ||
        (i + 1 < starts.length && close > Date.parse(starts[i + 1]!)) ||
        available < close ||
        available > Date.parse(m.time)
      );
    })
  )
    return fail("V4_EXACT_CAUSAL_RAW_MARK_MAPPING_UNVERIFIED");
  const dividends = p.events.filter((e) => e.kind === "DIVIDEND");
  const taxes = new Map(p.taxes.map((t) => [t.event_id, t]));
  if (
    taxes.size !== p.taxes.length ||
    taxes.size !== dividends.length ||
    dividends.some((e) => {
      const t = taxes.get(e.id);
      return (
        !t ||
        e.net_per_share === null ||
        Math.abs(e.net_per_share - t.gross_per_share * (1 - t.tax_fraction)) > 1e-8
      );
    })
  )
    return fail("V4_DIVIDEND_TAX_OR_ENTITLEMENT_UNVERIFIED");
  const marks = p.marks.map(({ bar_start: _, bar_close: _close, ...mark }) => mark),
    source_ref = arcFingerprint(receipt.data);
  const common = {
    identity: p.identity,
    from: p.period_from,
    to: p.cutoff,
    capital: scope.capital,
    price_basis: p.price_basis,
    coverage: {
      identity: p.identity,
      from: p.period_from,
      to: p.cutoff,
      status: "COMPLETE" as const,
      source_ref,
    },
    events: p.events,
    marks,
  };
  const strategy = evaluateCorporateTotalReturn({ ...common, fills });
  if (strategy.status !== "COMPUTED" || !strategy.points)
    return fail(strategy.reason ?? "V4_STRATEGY_RECONSTRUCTION_UNAVAILABLE");
  const benchmarkFills: Fill[] = [];
  if (benchmarkPolicy.kind === "BUY_AND_HOLD") {
    const first = marks[0]!;
    const cost = executionCost({
      quantity: 1,
      price: first.price,
      commission_fraction: benchmarkPolicy.commission_fraction,
      slippage_steps: benchmarkPolicy.slippage_steps,
      tick_size: benchmarkPolicy.tick_size,
    });
    const lots = Math.floor(
      (scope.capital * benchmarkPolicy.capital_fraction) /
        ((cost.fill_price + cost.commission) * benchmarkPolicy.lot_size),
    );
    const qty = lots * benchmarkPolicy.lot_size;
    if (!Number.isSafeInteger(qty) || qty <= 0) return fail("V4_BENCHMARK_LOT_UNFUNDED");
    benchmarkFills.push({
      id: "benchmark-entry",
      time: first.time,
      quantity: qty,
      price: cost.fill_price,
      fee: qty * cost.commission,
    });
  }
  const bench = evaluateCorporateTotalReturn({ ...common, fills: benchmarkFills });
  if (bench.status !== "COMPUTED" || !bench.points || bench.net_return === null)
    return fail(bench.reason ?? "V4_BENCHMARK_RECONSTRUCTION_UNAVAILABLE");
  const metrics = financialMetrics(
    [scope.capital, ...strategy.points.map((x) => x.equity)],
    p.periods_per_year,
  );
  if (metrics.status !== "COMPUTED") return fail("V4_MARKED_METRICS_UNAVAILABLE");
  return {
    status: "COMPUTED" as const,
    reason: null,
    strategy,
    benchmark: {
      net_return: bench.net_return,
      matched_periods: true,
      includes_costs_and_cash: true,
      dividends_verified: true,
    },
    metrics,
    marks,
    receipt_hash: source_ref,
    periods_per_year: p.periods_per_year,
  };
}
