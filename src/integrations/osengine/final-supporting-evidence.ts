// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { calculateNetBenchmark } from "./final-benchmark.js";
import type { FinalProtocol } from "./final-registry.js";
import { nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";
import { collectParameterEvidence } from "./parameter-evidence.js";

const object = z.record(z.string(), z.unknown());
const record = (x: unknown) => {
  const r = object.safeParse(x);
  return r.success ? r.data : {};
};
type Read = (run: string, name: string) => Promise<unknown | undefined>;
type Digest = (run: string, name: string) => string | null;
/** Optional supporting artifacts stay optional. Existing frozen cohorts keep the v1 evidence semantics. */
export async function loadSupportingFinalEvidence(input: {
  protocol: FinalProtocol;
  candidateId: string;
  base: string;
  spec: {
    ticker: string;
    from: string;
    to: string;
    capital: number;
    fast: number;
    slow: number;
    timeframe?: string | undefined;
    commission_percent: number;
    slippage_steps: number;
  };
  dataset: Record<string, unknown>;
  equity: Record<string, unknown>;
  report: unknown;
  development: Record<string, unknown>;
  provenance: { strategy_version: string; engine_version: string };
  minTrades: number;
  read: Read;
  digest: Digest;
}) {
  const { protocol, spec, dataset, equity } = input;
  if (!protocol.evidence_policy_version) return null;
  const declared = protocol.candidates.find((c) => c.id === input.candidateId);
  if (!declared || !protocol.benchmark_policy || !protocol.parameter_evidence_policy)
    throw Error("Frozen supporting-evidence policies are incomplete");
  const [marketRaw, calendarRaw, corporateRaw, plan, devProvenance] = await Promise.all([
    input.read(input.base, "market-observations.json"),
    input.read(input.base, "calendar.json"),
    input.read(input.base, "corporate-actions.json"),
    input.read(declared.development_run, "plan.json"),
    input.read(declared.development_run, "provenance.json"),
  ]);
  const rawMarket = z
    .object({
      ticker: z.string(),
      sha256: z.string(),
      time_zone: z.literal("Europe/Moscow"),
      timestamp_basis: z.literal("bar_start"),
      candles: z.array(
        z.object({
          date: z.iso.date(),
          time: z.string().regex(/^\d{6}$/),
          prices: z.tuple([z.number(), z.number(), z.number(), z.number(), z.number()]),
        }),
      ),
    })
    .safeParse(marketRaw);
  const points = z
    .array(z.object({ time: z.iso.datetime({ offset: true }), equity: z.number().nullable() }))
    .safeParse(equity.points);
  const duration = spec.timeframe === "Hour1" ? 3600000 : spec.timeframe === "Min30" ? 1800000 : 86400000;
  const cutoff = typeof equity.cutoff === "string" ? nativeMoscowTimestamp(equity.cutoff) : null;
  if (
    rawMarket.success &&
    (rawMarket.data.ticker !== spec.ticker || rawMarket.data.sha256 !== dataset.sha256)
  )
    throw Error("Benchmark market snapshot identity differs from archived dataset");
  const marks =
    rawMarket.success && cutoff
      ? rawMarket.data.candles
          .map((bar) => {
            const end =
              Date.parse(
                nativeMoscowTimestamp(
                  `${bar.date}T${bar.time.slice(0, 2)}:${bar.time.slice(2, 4)}:${bar.time.slice(4)}`,
                ),
              ) + duration;
            const time = new Date(end).toISOString();
            return { time, available_at: time, prices: { [spec.ticker]: bar.prices[3] } };
          })
          .filter((mark) => Date.parse(mark.time) <= Date.parse(cutoff))
      : [];
  const calendar = record(calendarRaw),
    corporate = record(corporateRaw);
  for (const proof of [calendar, corporate])
    if (
      Object.keys(proof).length &&
      (proof.symbol !== spec.ticker ||
        proof.from !== spec.from ||
        proof.to !== spec.to ||
        typeof proof.cutoff !== "string" ||
        nativeMoscowTimestamp(proof.cutoff) !== cutoff ||
        proof.timeframe !== (spec.timeframe ?? "Day"))
    )
      throw Error("Benchmark proof identity or cutoff mismatch");
  const calendarRef = input.digest(input.base, "calendar.json"),
    corporateRef = input.digest(input.base, "corporate-actions.json");
  const cal = calendarRef
    ? {
        from: calendar.from,
        to: calendar.to,
        cutoff: calendar.cutoff,
        status: calendar.status,
        source_ref: `sha256:${calendarRef}`,
        expected_times: calendar.expected_times,
      }
    : null;
  const corp = corporateRef
    ? {
        from: corporate.from,
        to: corporate.to,
        cutoff: corporate.cutoff,
        status: corporate.status,
        source_ref: `sha256:${corporateRef}`,
        symbol: corporate.symbol,
        non_dividend_actions: corporate.non_dividend_actions,
        dividends: corporate.dividends,
      }
    : null;
  const normal = normalizeNativeExecutions(
    input.report,
    spec.ticker,
    dataset.source === "MoexDataServer" && dataset.board === "TQBR",
  );
  const quality = record(dataset.quality),
    actions = record(quality.corporate_actions);
  const priceBasis =
    dataset.corporate_adjustments === "not_applied" || actions.prices_adjusted === false
      ? "RAW_UNADJUSTED"
      : actions.prices_adjusted === true
        ? "ADJUSTED"
        : "UNKNOWN";
  const benchmark =
    protocol.evidence_policy_version === "arc-final-evidence-v4"
      ? {
          status: "NOT_APPLICABLE" as const,
          benchmark: null,
          reason: "V4 reconstructs raw total return from authenticated corporate source",
          details: null,
        }
      : cutoff === null
        ? {
            status: "NOT_APPLICABLE" as const,
            benchmark: null,
            reason: "Causal benchmark cutoff is unavailable",
            details: null,
          }
        : calculateNetBenchmark(protocol.benchmark_policy, {
            symbol: spec.ticker,
            capital: spec.capital,
            from: spec.from,
            to: spec.to,
            cutoff,
            quantity_unit: normal.executions?.quantity_unit ?? null,
            price_currency: normal.executions?.commission_currency ?? null,
            price_basis: priceBasis,
            marks,
            strategy_points: points.success ? points.data : [],
            calendar: cal,
            corporate_actions: corp,
          });
  if (benchmark.status === "INVALID_EVIDENCE") throw Error(`Invalid benchmark evidence: ${benchmark.reason}`);
  const developmentPlan = record(plan),
    summary = input.development;
  const references = [developmentPlan.calibration_run, summary.calibration_run].filter(
    (v) => v !== undefined,
  );
  if (
    references.some((v) => typeof v !== "string" || !/^opt_[0-9a-f]{32}$/.test(v)) ||
    new Set(references).size > 1
  )
    throw Error("Ambiguous development optimizer archive reference");
  const optimizer: Record<string, unknown> = {};
  if (typeof references[0] === "string") {
    const names = {
      request: "request.json",
      config: "optimizer-config.json",
      report: "osoptimizer-report.json",
      summary: "summary.json",
      provenance: "provenance.json",
      dataset: "dataset.json",
    };
    await Promise.all(
      Object.entries(names).map(async ([key, name]) => {
        optimizer[key] = await input.read(references[0] as string, name);
      }),
    );
  }
  const parameters = collectParameterEvidence({
    selection: {
      development_run: declared.development_run,
      ticker: spec.ticker,
      timeframe: spec.timeframe ?? "Day",
      fast: spec.fast,
      slow: spec.slow,
      capital: spec.capital,
      commission_percent: spec.commission_percent,
      slippage_steps: spec.slippage_steps,
      strategy_version: input.provenance.strategy_version,
      engine_version: input.provenance.engine_version,
      holdout_from: protocol.holdout.from,
      source: String(dataset.source ?? ""),
      board: String(dataset.board ?? ""),
      min_trades: input.minTrades,
    },
    development: { summary, plan, provenance: devProvenance },
    optimizer,
  });
  if (parameters.status === "INVALID_EXPERIMENT")
    throw Error(`Invalid development parameter evidence: ${parameters.reasons.join("; ")}`);
  return {
    version: protocol.evidence_policy_version,
    benchmark_policy: protocol.benchmark_policy,
    parameter_policy: protocol.parameter_evidence_policy,
    benchmark,
    parameters,
  };
}
