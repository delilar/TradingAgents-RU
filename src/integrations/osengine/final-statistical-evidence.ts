// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";

// Bailey & López de Prado (2012), §§2–3, and Lo (2002), §Non-IID Returns.
// ACF and sample moments are diagnostics, not evidence that a population is iid.
export const syntheticStatisticalDesign = z.strictObject({
  generator: z.literal("TEST_ONLY_SHA256_COUNTER_UNIFORM_V1"),
  seed: z.string().regex(/^[0-9a-f]{64}$/),
  first_period_end: z.iso.datetime({ offset: true }),
  observations_per_trial: z.number().int().min(64).max(4096),
  trial_count: z.number().int().min(2).max(100),
});
export type SyntheticStatisticalDesign = z.infer<typeof syntheticStatisticalDesign>;
export const syntheticPsrDesign = z.strictObject({
  design: syntheticStatisticalDesign,
  index: z.number().int().nonnegative(),
});
const observation = z.strictObject({
  time: z.iso.datetime({ offset: true }),
  return: z.number().finite().gt(-1),
});
export type StatisticalObservation = z.infer<typeof observation>;

/** A bounded, zero-expectation uniform simulation model; never a market data source.
 * Counter domain separation gives a reproducible pseudorandom stream per trial.
 * This demonstrates a declared independent-draw model, not independence of actual market trials.
 */
export function replaySyntheticStatisticalTrial(raw: unknown, index: number): StatisticalObservation[] {
  const design = syntheticStatisticalDesign.parse(raw);
  if (!Number.isInteger(index) || index < 0 || index >= design.trial_count)
    throw Error("Synthetic trial index outside declared design");
  return Array.from({ length: design.observations_per_trial }, (_, i) => {
    const digest = createHash("sha256").update(`${design.generator}:${design.seed}:${index}:${i}`).digest();
    const uniform = (digest.readUInt32BE(0) + 0.5) / 2 ** 32;
    return {
      time: new Date(Date.parse(design.first_period_end) + i * 86400000).toISOString(),
      return: (uniform - 0.5) * 0.02,
    };
  });
}

export function syntheticStatisticalTrialId(design: SyntheticStatisticalDesign, index: number) {
  return `trial_test_${arcFingerprint({ design, index })}`;
}

const finite = z.number().finite(),
  returnsSchema = z.array(finite.gt(-1)).min(3),
  pointsSchema = z
    .array(z.object({ time: z.iso.datetime({ offset: true }), equity: finite.positive() }))
    .min(3);
const timesSchema = z.array(z.iso.datetime({ offset: true })).min(3);
const mean = (xs: number[]) => xs.reduce((total, x) => total + x, 0) / xs.length;
export function statisticalMoments(xs: number[]) {
  if (xs.length < 3 || !xs.every(Number.isFinite) || xs.every((x) => x === xs[0])) return null;
  const average = mean(xs),
    centered = xs.map((x) => x - average),
    m2 = mean(centered.map((x) => x * x));
  if (!Number.isFinite(m2) || m2 <= 0) return null;
  const sd = Math.sqrt((m2 * xs.length) / (xs.length - 1)),
    sharpe = average / sd,
    skewness = mean(centered.map((x) => x ** 3)) / m2 ** 1.5,
    kurtosis = mean(centered.map((x) => x ** 4)) / m2 ** 2;
  const psr_variance_factor = 1 - skewness * sharpe + ((kurtosis - 1) * sharpe ** 2) / 4;
  if (
    ![average, sd, sharpe, skewness, kurtosis, psr_variance_factor].every(Number.isFinite) ||
    psr_variance_factor <= 0
  )
    return null;
  return {
    mean: average,
    sample_standard_deviation: sd,
    per_observation_sharpe: sharpe,
    skewness,
    kurtosis_non_excess: kurtosis,
    psr_variance_factor,
  };
}

function acf(xs: number[]) {
  if (xs.every((x) => x === xs[0])) return null;
  const average = mean(xs),
    centered = xs.map((x) => x - average),
    denominator = centered.reduce((s, x) => s + x * x, 0);
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  const result = Array.from({ length: Math.min(10, Math.floor(xs.length / 4)) }, (_, i) => ({
    lag: i + 1,
    value: centered.slice(i + 1).reduce((s, x, j) => s + x * centered[j]!, 0) / denominator,
  }));
  return result.every((x) => Number.isFinite(x.value)) ? result : null;
}
function serialDiagnostics(xs: number[]) {
  const a = mean(xs),
    centeredSquared = xs.map((x) => (x - a) ** 2),
    half = Math.floor(xs.length / 2),
    first = statisticalMoments(xs.slice(0, half)),
    second = statisticalMoments(xs.slice(half));
  return {
    return_acf: acf(xs),
    squared_centered_return_acf: acf(centeredSquared),
    first_half: first,
    second_half: second,
    interpretation: "DESCRIPTIVE_ONLY_NOT_AN_IID_TEST_OR_PROOF" as const,
  };
}

/** Bailey & López de Prado (2014), Appendix A.3, equations 8–9.
 * A descriptive interpolation for the supplied panel, never the certified DSR trial count. */
export function trialDependenceDiagnostic(matrix: number[][] | null) {
  const method = "BAILEY_LDP_2014_APPENDIX_A3_LINEAR_INTERPOLATION";
  const unavailable = (reason: string) => ({
    method,
    average_correlation: null,
    implied_trials: null,
    reason,
  });
  const width = matrix?.[0]?.length ?? 0;
  if (!matrix || width < 2 || matrix.length <= width) return unavailable("INSUFFICIENT_ALIGNED_HISTORY");
  if (matrix.some((row) => row.length !== width || !row.every(Number.isFinite)))
    return unavailable("INVALID_TRIAL_PANEL");
  // Sum of off-diagonal correlations via the squared norm of the sum of
  // centered unit-length columns. This takes O(periods * trials) time.
  const rowSums = new Float64Array(matrix.length);
  for (let j = 0; j < width; j++) {
    const column = matrix.map((row) => row[j]!);
    const average = mean(column);
    const norm = Math.sqrt(column.reduce((sum, x) => sum + (x - average) ** 2, 0));
    if (!Number.isFinite(norm) || norm === 0) return unavailable("INVALID_TRIAL_VARIANCE");
    for (let i = 0; i < column.length; i++) rowSums[i] = rowSums[i]! + (column[i]! - average) / norm;
  }
  const raw = (rowSums.reduce((s, x) => s + x * x, 0) - width) / (width * (width - 1));
  if (!Number.isFinite(raw) || raw > 1 + 1e-12) return unavailable("INVALID_AVERAGE_CORRELATION");
  if (raw < -1e-12)
    return {
      method,
      average_correlation: raw,
      implied_trials: null,
      reason: "OUTSIDE_NONNEGATIVE_INTERPOLATION_DOMAIN",
    };
  const rho = Math.max(0, Math.min(1, raw));
  return { method, average_correlation: rho, implied_trials: rho + (1 - rho) * width, reason: null };
}
const strictIncreasing = (times: string[]) =>
  times.every((value, i) => i === 0 || Date.parse(value) > Date.parse(times[i - 1]!));
const sameTimes = (actual: string[], expected: string[]) =>
  actual.length === expected.length && actual.every((t, i) => Date.parse(t) === Date.parse(expected[i]!));
const sameReturns = (actual: number[], expected: number[]) =>
  actual.length === expected.length &&
  actual.every(
    (v, i) =>
      Math.abs(v - expected[i]!) <= 8 * Number.EPSILON * Math.max(1, Math.abs(v), Math.abs(expected[i]!)),
  );

type PsrInput = {
  classification: "RESEARCH" | "TEST_ONLY";
  returns: unknown;
  points: unknown;
  capital: unknown;
  periodsPerYear: unknown;
  calendarVerified: boolean;
  expectedPeriodEnds?: unknown;
  reconciliationVerified: boolean;
  syntheticDesign?: unknown;
  excessReturnConvention?: "ZERO_REFERENCE_DECLARED";
};
/** The v3 collector never promotes market sample diagnostics to proof of model assumptions. */
export function collectPsrEvidence(input: PsrInput) {
  const reason_codes: string[] = [];
  const parsedReturns = returnsSchema.safeParse(input.returns),
    parsedPoints = pointsSchema.safeParse(input.points),
    parsedCapital = finite.positive().safeParse(input.capital),
    frequency = finite.positive().safeParse(input.periodsPerYear),
    expected = timesSchema.safeParse(input.expectedPeriodEnds);
  const xs = parsedReturns.success ? parsedReturns.data : null,
    points = parsedPoints.success ? parsedPoints.data : null,
    capital = parsedCapital.success ? parsedCapital.data : null,
    times = points?.map((p) => p.time) ?? null;
  const timestamps_ordered = times === null ? null : strictIncreasing(times);
  let reconstruction_matches: boolean | null = null;
  if (xs !== null && points !== null && capital !== null) {
    let previous = capital;
    reconstruction_matches = sameReturns(
      xs,
      points.map((p) => {
        const r = p.equity / previous - 1;
        previous = p.equity;
        return r;
      }),
    );
  }
  const moments = xs === null ? null : statisticalMoments(xs);
  let grid_matches: boolean | null = null;
  if (input.calendarVerified && expected.success && times !== null)
    grid_matches =
      strictIncreasing(expected.data) && timestamps_ordered === true && sameTimes(times, expected.data);
  if (xs === null) reason_codes.push("RETURN_OBSERVATIONS_MISSING_OR_INVALID");
  if (!input.reconciliationVerified) reason_codes.push("MARKED_EQUITY_RECONCILIATION_UNVERIFIED");
  if (timestamps_ordered !== true) reason_codes.push("OBSERVATION_TIMESTAMPS_MISSING_OR_NONINCREASING");
  if (reconstruction_matches !== true) reason_codes.push("MARKED_RETURN_RECONSTRUCTION_NOT_MATCHED");
  if (grid_matches !== true) reason_codes.push("EXACT_VERIFIED_NONOVERLAPPING_PERIOD_GRID_UNAVAILABLE");
  if (!frequency.success) reason_codes.push("PERIODS_PER_YEAR_UNVERIFIED");
  if (moments === null) reason_codes.push("NONDEGENERATE_FINITE_SAMPLE_MOMENTS_UNAVAILABLE");
  let synthetic_replay_hash: string | null = null;
  const descriptor = syntheticPsrDesign.safeParse(input.syntheticDesign);
  // A finite simulated sample cannot establish an assumption for a real market series.
  if (input.classification === "RESEARCH") {
    if (input.excessReturnConvention !== "ZERO_REFERENCE_DECLARED")
      reason_codes.push("EXCESS_RETURN_BASIS_UNVERIFIED");
    reason_codes.push("MARKET_SAMPLING_ASSUMPTIONS_UNVERIFIED");
  } else if (
    descriptor.success &&
    descriptor.data.index < descriptor.data.design.trial_count &&
    xs !== null &&
    times !== null
  ) {
    const replay = replaySyntheticStatisticalTrial(descriptor.data.design, descriptor.data.index);
    if (
      sameTimes(
        times,
        replay.map((p) => p.time),
      ) &&
      sameReturns(
        xs,
        replay.map((p) => p.return),
      ) &&
      frequency.success &&
      frequency.data === 365
    )
      synthetic_replay_hash = arcFingerprint({ descriptor: descriptor.data, replay });
    else reason_codes.push("SYNTHETIC_REPLAY_MISMATCH");
  } else reason_codes.push("SYNTHETIC_REPLAY_UNAVAILABLE");
  const assumptions_verified =
    reason_codes.length === 0 && synthetic_replay_hash !== null
      ? true
      : timestamps_ordered === false ||
          reconstruction_matches === false ||
          grid_matches === false ||
          reason_codes.includes("SYNTHETIC_REPLAY_MISMATCH")
        ? false
        : null;
  return {
    version: 3 as const,
    classification: input.classification,
    assumptions_verified,
    reason_codes,
    observation_count: xs?.length ?? null,
    returns_hash: xs === null ? null : arcFingerprint(xs),
    marked_points_hash: points === null ? null : arcFingerprint(points),
    expected_period_ends_hash: expected.success ? arcFingerprint(expected.data) : null,
    periods_per_year: frequency.success ? frequency.data : null,
    timestamps_ordered,
    reconstruction_matches,
    grid_matches,
    moments,
    serial_diagnostics: xs === null ? null : serialDiagnostics(xs),
    excess_return_basis:
      synthetic_replay_hash !== null
        ? "TEST_ONLY_ZERO_RISK_FREE_BY_DESIGN"
        : input.excessReturnConvention === "ZERO_REFERENCE_DECLARED"
          ? "ZERO_REFERENCE_DECLARED"
          : "UNVERIFIED",
    synthetic_replay_hash,
  };
}
