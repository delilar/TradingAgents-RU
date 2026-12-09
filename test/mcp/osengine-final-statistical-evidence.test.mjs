import assert from "node:assert/strict";
import test from "node:test";
import { arcFingerprint } from "../../dist/integrations/osengine/arc-core.js";
import {
  collectPsrEvidence,
  replaySyntheticStatisticalTrial,
  statisticalMoments,
  trialDependenceDiagnostic,
} from "../../dist/integrations/osengine/final-statistical-evidence.js";

const design = {
  generator: "TEST_ONLY_SHA256_COUNTER_UNIFORM_V1",
  seed: "18".repeat(32),
  first_period_end: "2024-01-01T00:00:00Z",
  observations_per_trial: 128,
  trial_count: 3,
};
test("Appendix A.3 return-panel diagnostic distinguishes duplicate, orthogonal and anticorrelated streams", () => {
  const a = [1, 1, -1, -1],
    b = [1, -1, 1, -1],
    panel = (f) => a.map((x, i) => [x, f(x, i)]);
  assert.equal(trialDependenceDiagnostic(panel((x) => x)).implied_trials, 1);
  assert.equal(trialDependenceDiagnostic(panel((_, i) => b[i])).implied_trials, 2);
  const mixed = trialDependenceDiagnostic(panel((x, i) => x + b[i]));
  assert.ok(Math.abs(mixed.implied_trials - (2 - 1 / Math.sqrt(2))) < 1e-12);
  assert.equal(trialDependenceDiagnostic(panel((x) => -x)).implied_trials, null);
  for (const insufficient of [
    null,
    [
      [1, 2],
      [2, 1],
    ],
    panel(() => 0),
  ])
    assert.equal(trialDependenceDiagnostic(insufficient).implied_trials, null);
});
function input() {
  const replay = replaySyntheticStatisticalTrial(design, 0),
    capital = 1000;
  let equity = capital;
  const points = replay.map(({ time, return: r }) => {
    equity *= 1 + r;
    return { time, equity };
  });
  return {
    classification: "TEST_ONLY",
    returns: replay.map((r) => r.return),
    points,
    capital,
    periodsPerYear: 365,
    calendarVerified: true,
    expectedPeriodEnds: replay.map((r) => r.time),
    reconciliationVerified: true,
    syntheticDesign: { design, index: 0 },
  };
}

test("exact simulated PSR design is reproducible and isolated from production", () => {
  const x = input(),
    result = collectPsrEvidence(x);
  assert.equal(result.assumptions_verified, true);
  assert.deepEqual(result.reason_codes, []);
  assert.equal(result.excess_return_basis, "TEST_ONLY_ZERO_RISK_FREE_BY_DESIGN");
  assert.equal(result.grid_matches, true);
  assert.equal(result.reconstruction_matches, true);
  assert.equal(result.returns_hash, arcFingerprint(x.returns));
  assert.equal(result.serial_diagnostics.interpretation, "DESCRIPTIVE_ONLY_NOT_AN_IID_TEST_OR_PROOF");
  assert.deepEqual(result, collectPsrEvidence(x));
  const real = collectPsrEvidence({
    ...x,
    classification: "RESEARCH",
    excessReturnConvention: "ZERO_REFERENCE_DECLARED",
  });
  assert.equal(real.assumptions_verified, null);
  assert.equal(real.synthetic_replay_hash, null);
  assert.ok(real.reason_codes.includes("MARKET_SAMPLING_ASSUMPTIONS_UNVERIFIED"));
});

test("PSR collector distinguishes missing evidence from contradicted series or synthetic replay", () => {
  const x = input();
  const missing = collectPsrEvidence({ ...x, expectedPeriodEnds: undefined, syntheticDesign: undefined });
  assert.equal(missing.assumptions_verified, null);
  assert.ok(missing.reason_codes.includes("EXACT_VERIFIED_NONOVERLAPPING_PERIOD_GRID_UNAVAILABLE"));
  const out = collectPsrEvidence({ ...x, returns: x.returns.map((r, i) => (i === 2 ? r + 0.01 : r)) });
  assert.equal(out.assumptions_verified, false);
  assert.equal(out.reconstruction_matches, false);
  assert.ok(out.reason_codes.includes("SYNTHETIC_REPLAY_MISMATCH"));
  const grid = collectPsrEvidence({
    ...x,
    expectedPeriodEnds: [
      ...x.expectedPeriodEnds.slice(0, -2),
      x.expectedPeriodEnds.at(-1),
      x.expectedPeriodEnds.at(-1),
    ],
  });
  assert.equal(grid.assumptions_verified, false);
  assert.equal(grid.grid_matches, false);
  const wrongFrequency = collectPsrEvidence({ ...x, periodsPerYear: 252 });
  assert.equal(wrongFrequency.assumptions_verified, false);
});

test("finite moments and return/squared-return ACF stay descriptive, including serial dependence", () => {
  const n = 100,
    returns = Array.from({ length: n }, (_, i) => (i < 50 ? 0.125 : -0.125)),
    times = Array.from({ length: n }, (_, i) => new Date(Date.UTC(2024, 0, i + 1)).toISOString());
  let e = 100;
  const points = times.map((time, i) => {
    e *= 1 + returns[i];
    return { time, equity: e };
  });
  const result = collectPsrEvidence({
    classification: "RESEARCH",
    returns,
    points,
    capital: 100,
    periodsPerYear: 365,
    calendarVerified: true,
    expectedPeriodEnds: times,
    reconciliationVerified: true,
    excessReturnConvention: "ZERO_REFERENCE_DECLARED",
  });
  assert.equal(result.assumptions_verified, null);
  assert.ok(result.serial_diagnostics.return_acf[0].value > 0.9);
  assert.equal(result.serial_diagnostics.squared_centered_return_acf, null);
  assert.equal(statisticalMoments([0.1, 0.1, 0.1]), null);
  assert.equal(statisticalMoments([-1, 0, 1]).kurtosis_non_excess, 1.5);
  assert.equal(statisticalMoments([-1, 0, 1]).sample_standard_deviation, 1);
});
