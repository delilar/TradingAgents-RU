// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { generatedProfile } from "./generated-profile.js";
import { generatedId } from "./generation.js";
import { nativeMoscowTimestamp } from "./native-equity.js";
import { researchAxes, researchPeriodsValid, researchStrategies } from "./research-strategies.js";

export const FAST_PERIOD = "fast EMA1 period";
export const SLOW_PERIOD = "slow EMA2 period";
export const MAX_PASSES = 120;

const range = (min: number, max: number) =>
  z
    .object({
      start: z.number().int().min(min).max(max),
      stop: z.number().int().min(min).max(max),
      step: z.number().int().positive().max(max),
    })
    .strict()
    .refine(
      ({ start, stop, step }) => start <= stop && (stop - start) % step === 0,
      "Use increasing bounds with an exact integer step",
    );

export const optimizerInput = z
  .strictObject({
    ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
    strategy: z.enum(researchStrategies).optional(),
    generated_id: generatedId.optional(),
    hypothesis: z.string().min(20).max(4000).optional(),
    // Absent means the original frozen native-filtered-v1 behavior.
    report_contract: z.literal("full-grid-local-filter-v2").optional(),
    from: z.iso.date(),
    to: z.iso.date(),
    fast: range(2, 100),
    slow: range(1, 200),
    capital: z.number().positive().max(1e9),
    commission_percent: z.number().min(0).max(10),
    slippage_steps: z.number().int().min(0).max(100),
    phases: z
      .strictObject({
        iterations: z.number().int().min(1).max(3).default(1),
        out_of_sample_percent: z.number().int().min(10).max(100).default(30),
        last_in_sample: z.boolean().default(false),
      })
      .prefault({}),
    filters: z
      .strictObject({
        min_trades: z.number().int().min(1).max(1000).default(1),
        min_profit_factor: z.number().min(0).max(100).optional(),
        max_drawdown_percent: z.number().min(0).max(100).optional(),
      })
      .prefault({}),
  })
  .refine((value) => value.from < value.to, "Use increasing dates")
  .refine(
    (value) =>
      researchPeriodsValid(
        value.strategy ?? "IntersectionOfTwoEma",
        value.fast.start,
        value.fast.stop,
        value.slow.start,
        value.slow.stop,
      ),
    "Robot grid outside research bounds; for EMA every fast period must be shorter than every slow period",
  );

export type OptimizationSpec = z.output<typeof optimizerInput>;
export const phaseSchema = z.object({
  type: z.enum(["InSample", "OutOfSample"]),
  time_start: z.string(),
  time_end: z.string(),
  days: z.number().int().positive(),
});
type Phase = z.infer<typeof phaseSchema>;

const upstreamReport = z.object({
  is_partial: z.literal(false),
  fazes_count: z.number().int(),
  reports_count: z.number().int(),
  fazes: z.array(
    phaseSchema.extend({
      reports: z.array(
        z.object({
          parameters: z.array(z.object({ name: z.string(), value: z.unknown().optional() })),
          positions_count: z.number().int().nonnegative(),
          total_profit: z.number(),
          total_profit_percent: z.number(),
          max_draw_down: z.number(),
          profit_factor: z.number(),
          sharp_ratio: z.number(),
        }),
      ),
    }),
  ),
});

export function optimizerGrid(spec: OptimizationSpec) {
  const axis = ({ start, stop, step }: OptimizationSpec["fast"]) =>
    Array.from({ length: (stop - start) / step + 1 }, (_, index) => start + index * step);
  const keys = new Set(axis(spec.fast).flatMap((fast) => axis(spec.slow).map((slow) => `${fast}/${slow}`)));
  const phases = spec.phases.iterations * 2 - Number(spec.phases.last_in_sample);
  const passes = keys.size * phases;
  if (keys.size < 2 || passes > MAX_PASSES)
    throw new Error(
      `Choose at least two EMA combinations and a grid of at most ${MAX_PASSES} total phase passes.`,
    );
  return { keys, phases, passes };
}

/** The v2 report contract requires each forward phase to occur strictly after
 * its own training phase. Different rolling pairs may intentionally overlap. */
export function verifyOptimizerPhaseSchedule(spec: OptimizationSpec, phases: Phase[]) {
  if (spec.report_contract !== "full-grid-local-filter-v2") return;
  if (phases.length !== optimizerGrid(spec).phases)
    throw Error("Optimizer v2 phase schedule length mismatch");
  let previousTrainingStart = -Infinity,
    previousTrainingEnd = -Infinity,
    previousForwardStart = -Infinity;
  const moscowDate = (time: number) => new Date(time + 3 * 3600000).toISOString().slice(0, 10);
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i]!;
    if (
      p.type !== (i % 2 === 0 ? "InSample" : "OutOfSample") ||
      !z.iso.date().safeParse(p.time_start.slice(0, 10)).success ||
      !z.iso.date().safeParse(p.time_end.slice(0, 10)).success
    )
      throw Error("Optimizer v2 invalid alternating phase schedule");
    const start = Date.parse(nativeMoscowTimestamp(p.time_start)),
      end = Date.parse(nativeMoscowTimestamp(p.time_end));
    if (start >= end || moscowDate(start) < spec.from || moscowDate(end) > spec.to)
      throw Error("Optimizer v2 phase outside ordered research bounds");
    if (p.type === "InSample") {
      if (start <= previousTrainingStart) throw Error("Optimizer v2 training starts are not progressive");
      previousTrainingStart = start;
      previousTrainingEnd = end;
    } else {
      if (start <= previousTrainingEnd || start <= previousForwardStart)
        throw Error("Optimizer v2 forward phase overlaps or precedes its training phase");
      previousForwardStart = start;
    }
  }
}

export function normalizeOptimizerReport(raw: unknown, spec: OptimizationSpec, phases: Phase[]) {
  verifyOptimizerPhaseSchedule(spec, phases);
  const report = upstreamReport.parse(raw);
  const { keys } = optimizerGrid(spec);
  const [fastName, slowName] = spec.generated_id
    ? generatedProfile(spec.generated_id).axes
    : researchAxes[spec.strategy ?? "IntersectionOfTwoEma"];
  if (
    report.fazes_count !== phases.length ||
    report.fazes.length !== phases.length ||
    report.reports_count !== report.fazes.reduce((n, phase) => n + phase.reports.length, 0)
  )
    throw new Error("OsOptimizer report has incomplete phase or report counts.");

  let previousTraining = new Set<string>();
  let previousEligible = new Set<string>();
  const retainFullGrid = spec.report_contract === "full-grid-local-filter-v2";
  return report.fazes.map(({ reports, ...phase }, index) => {
    const expected = phases[index];
    if (
      !expected ||
      phase.type !== expected.type ||
      phase.time_start !== expected.time_start ||
      phase.time_end !== expected.time_end
    )
      throw new Error("OsOptimizer report is for a different phase window.");
    const allowed = phase.type === "InSample" ? keys : previousTraining;
    const seen = new Set<string>();
    const candidates = reports.map((row) => {
      const parameters = new Map(row.parameters.map(({ name, value }) => [name, value]));
      const fast = parameters.get(fastName);
      const slow = parameters.get(slowName);
      const key = `${fast}/${slow}`;
      if (
        typeof fast !== "number" ||
        typeof slow !== "number" ||
        !allowed.has(key) ||
        seen.has(key) ||
        parameters.get("Regime") !== "OnlyLong" ||
        parameters.get("Volume") !== 1
      )
        throw new Error("OsOptimizer report contains unexpected or duplicate robot parameters.");
      seen.add(key);
      const { filters } = spec;
      const localEligible =
        row.positions_count >= filters.min_trades &&
        (filters.min_profit_factor === undefined || row.profit_factor >= filters.min_profit_factor) &&
        (filters.max_drawdown_percent === undefined || row.max_draw_down >= -filters.max_drawdown_percent);
      const eligible =
        localEligible && (!retainFullGrid || phase.type === "InSample" || previousEligible.has(key));
      return {
        fast,
        slow,
        eligible,
        trades: row.positions_count,
        net_profit: row.total_profit,
        net_profit_percent: row.total_profit_percent,
        max_drawdown_percent: Math.abs(row.max_draw_down),
        profit_factor: row.profit_factor,
        sharpe: row.sharp_ratio,
      };
    });
    if (phase.type === "InSample") {
      if (seen.size !== keys.size) throw new Error("OsOptimizer did not report the complete training grid.");
      previousEligible = new Set(
        candidates.filter(({ eligible }) => eligible).map(({ fast, slow }) => `${fast}/${slow}`),
      );
      previousTraining = retainFullGrid ? new Set(keys) : previousEligible;
    } else if (seen.size !== allowed.size) {
      throw new Error("OsOptimizer did not report every training candidate selected for the forward phase.");
    }
    if (phase.type === "InSample") {
      candidates.sort(
        (a, b) =>
          Number(b.eligible) - Number(a.eligible) ||
          b.profit_factor - a.profit_factor ||
          a.max_drawdown_percent - b.max_drawdown_percent ||
          b.trades - a.trades ||
          b.net_profit - a.net_profit ||
          a.fast - b.fast ||
          a.slow - b.slow,
      );
    }
    return { ...phase, eligible_count: candidates.filter(({ eligible }) => eligible).length, candidates };
  });
}
