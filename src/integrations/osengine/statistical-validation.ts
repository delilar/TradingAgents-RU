// SPDX-License-Identifier: Apache-2.0
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
const valid = (x: number[]) => x.length >= 3 && x.every(Number.isFinite);
export type StatisticalResult =
  | { status: "COMPUTED"; value: number }
  | { status: "NOT_APPLICABLE"; reason: string };
const na = (reason: string): StatisticalResult => ({ status: "NOT_APPLICABLE", reason });
export function normalCdf(z: number) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const p =
    0.3989422804014327 *
    Math.exp((-z * z) / 2) *
    t *
    (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
function inverseNormal(p: number) {
  let lo = -10,
    hi = 10;
  for (let i = 0; i < 90; i++) {
    const m = (lo + hi) / 2;
    if (normalCdf(m) < p) lo = m;
    else hi = m;
  }
  return (lo + hi) / 2;
}
export function probabilisticSharpeFromMoments(
  sharpe: number,
  benchmark: number,
  n: number,
  skewness: number,
  kurtosis: number,
): StatisticalResult {
  if (
    ![sharpe, benchmark, n, skewness, kurtosis].every(Number.isFinite) ||
    !Number.isInteger(n) ||
    n < 3 ||
    kurtosis < 1
  )
    return na("Invalid moments or insufficient observations");
  const denominator = 1 - skewness * sharpe + ((kurtosis - 1) * sharpe ** 2) / 4;
  const score = (sharpe - benchmark) * Math.sqrt((n - 1) / denominator);
  return Number.isFinite(denominator) && denominator > 0 && Number.isFinite(score)
    ? { status: "COMPUTED", value: normalCdf(score) }
    : na("Invalid or nonpositive Sharpe sampling variance");
}
export function probabilisticSharpe(returns: number[], benchmark = 0): StatisticalResult {
  if (!valid(returns)) return na("At least three finite per-period excess returns required");
  const m = mean(returns),
    m2 = mean(returns.map((r) => (r - m) ** 2));
  if (m2 <= 0) return na("Zero variance");
  const sd = Math.sqrt((m2 * returns.length) / (returns.length - 1));
  return probabilisticSharpeFromMoments(
    m / sd,
    benchmark,
    returns.length,
    mean(returns.map((r) => (r - m) ** 3)) / m2 ** 1.5,
    mean(returns.map((r) => (r - m) ** 4)) / m2 ** 2,
  );
}
export function deflatedSharpe(
  returns: number[],
  trialSharpeVariance: number,
  effectiveIndependentTrials: number | null,
): StatisticalResult {
  if (effectiveIndependentTrials === null)
    return na("Effective independent trial count unknown; archive rows are not independent trials");
  if (
    !Number.isFinite(effectiveIndependentTrials) ||
    effectiveIndependentTrials < 1 ||
    !Number.isFinite(trialSharpeVariance) ||
    trialSharpeVariance < 0
  )
    return na("Invalid multiplicity inputs");
  if (effectiveIndependentTrials > 1 && effectiveIndependentTrials < 2)
    return na("DSR extreme-value approximation unsupported near one effective trial");
  const n = effectiveIndependentTrials,
    gamma = 0.5772156649015329;
  const benchmark =
    n === 1
      ? 0
      : Math.sqrt(trialSharpeVariance) *
        ((1 - gamma) * inverseNormal(1 - 1 / n) + gamma * inverseNormal(1 - 1 / (n * Math.E)));
  return probabilisticSharpe(returns, benchmark);
}
function sharpe(x: number[]) {
  const m = mean(x),
    v = x.reduce((s, r) => s + (r - m) ** 2, 0) / (x.length - 1);
  return v > 0 ? m / Math.sqrt(v) : null;
}
export function cscvPbo(matrix: number[][], blocks = 8): StatisticalResult {
  if (
    !Number.isInteger(blocks) ||
    blocks < 4 ||
    blocks > 12 ||
    blocks % 2 ||
    matrix.length < blocks * 2 ||
    matrix.length % blocks ||
    matrix[0]!.length < 2 ||
    matrix.some((r) => r.length !== matrix[0]!.length || !r.every(Number.isFinite))
  )
    return na("Need aligned finite matrix, even 4..12 blocks, at least two rows per block and two variants");
  const logits: number[] = [],
    width = matrix[0]!.length,
    blockSize = matrix.length / blocks;
  for (let mask = 0; mask < 2 ** blocks; mask++) {
    if (mask.toString(2).replaceAll("0", "").length !== blocks / 2) continue;
    const train = Array.from({ length: width }, () => [] as number[]),
      test = Array.from({ length: width }, () => [] as number[]);
    matrix.forEach((r, i) => {
      r.forEach((v, j) => {
        (mask & (1 << Math.floor(i / blockSize)) ? train : test)[j]!.push(v);
      });
    });
    const ins = train.map(sharpe),
      outs = test.map(sharpe);
    if ([...ins, ...outs].some((v) => v === null || !Number.isFinite(v)))
      return na("Degenerate Sharpe in a CSCV split");
    const best = Math.max(...(ins as number[])),
      ties = ins.filter((v) => v === best).length;
    if (ties > 1) return na("Tied in-sample winner; deterministic arbitrary tie selection prohibited");
    const selected = ins.indexOf(best),
      score = outs[selected]!,
      less = outs.filter((v) => v! < score).length,
      equal = outs.filter((v) => v === score).length;
    const rank = less + (equal + 1) / 2,
      omega = rank / (width + 1);
    logits.push(Math.log(omega / (1 - omega)));
  }
  return { status: "COMPUTED", value: logits.filter((l) => l <= 0).length / logits.length };
}
export function stationaryBootstrap(
  returns: number[],
  expectedBlockLength: number,
  replications = 1000,
  seed = 1,
) {
  if (
    !valid(returns) ||
    expectedBlockLength < 1 ||
    expectedBlockLength > returns.length ||
    !Number.isInteger(replications) ||
    replications < 100 ||
    replications > 10000 ||
    !Number.isFinite(expectedBlockLength)
  )
    return { status: "NOT_APPLICABLE", reason: "Invalid block length, data or replication count" };
  let state = seed >>> 0;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const estimates: number[] = [];
  for (let k = 0; k < replications; k++) {
    let index = Math.floor(random() * returns.length),
      total = 0;
    for (let j = 0; j < returns.length; j++) {
      if (j > 0)
        index =
          random() < 1 / expectedBlockLength
            ? Math.floor(random() * returns.length)
            : (index + 1) % returns.length;
      total += returns[index]!;
    }
    estimates.push(total / returns.length);
  }
  estimates.sort((a, b) => a - b);
  return {
    status: "COMPUTED",
    mean_interval_95: [
      estimates[Math.floor(0.025 * replications)]!,
      estimates[Math.min(replications - 1, Math.floor(0.975 * replications))]!,
    ],
    seed,
    replications,
    expected_block_length: expectedBlockLength,
  };
}
export function parameterSensitivity(neighbourScores: (number | null)[]) {
  const xs = neighbourScores.filter((x): x is number => x !== null && Number.isFinite(x));
  return {
    available: xs.length,
    total: neighbourScores.length,
    positive_fraction: xs.length ? xs.filter((x) => x > 0).length / xs.length : null,
    minimum: xs.length ? Math.min(...xs) : null,
  };
}
export function costStress(base: number | null, stressed: number | null, executionChanged: boolean) {
  return {
    base,
    stressed,
    delta: base === null || stressed === null ? null : stressed - base,
    verified: executionChanged && base !== null && stressed !== null,
    warning:
      base !== null && base === stressed ? "IDENTICAL_OUTCOME_REQUIRES_EXECUTION_RECONCILIATION" : null,
  };
}
export function regimeAnalysis(returns: number[], labels: string[]) {
  if (returns.length !== labels.length || !returns.every(Number.isFinite))
    throw Error("Aligned finite regime data required");
  return [...new Set(labels)].map((label) => {
    const xs = returns.filter((_, i) => labels[i] === label);
    return { label, observations: xs.length, mean: mean(xs), psr: probabilisticSharpe(xs) };
  });
}
