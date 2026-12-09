import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { assessFinalEvidence } from "../../../dist/integrations/osengine/final-policy.js";
import {
  replaySyntheticStatisticalTrial,
  statisticalMoments,
  trialDependenceDiagnostic,
} from "../../../dist/integrations/osengine/final-statistical-evidence.js";
import { regimeAnalysis } from "../../../dist/integrations/osengine/statistical-validation.js";
import { criteria, fixture } from "./final-policy-fixture.mjs";

const periods = 256;
const campaigns = 200;
const moderate = 0.00065;
const strong = 0.0015;
const gridSize = 8;
const scenarios = [
  { name: "null-iid", family: "null1", truth: "NULL", drift: 0 },
  { name: "null-grid", family: "grid", truth: "NULL", drift: 0, width: gridSize },
  { name: "edge-moderate", family: "edge", truth: "EDGE", drift: moderate },
  { name: "edge-strong", family: "edge", truth: "EDGE", drift: strong },
  { name: "edge-grid", family: "grid", truth: "EDGE", drift: moderate, firstDrift: strong, width: gridSize },
  {
    name: "null-correlated-grid",
    family: "correlated",
    truth: "NULL",
    drift: 0,
    width: gridSize,
    correlated: true,
  },
  { name: "edge-ar", family: "ar", truth: "EDGE_UNSUPPORTED_IID", drift: strong, ar: true },
  { name: "regime-reversal", family: "regime", truth: "NONSTATIONARY", drift: 0, regime: true },
  { name: "edge-high-cost", family: "edge", truth: "COST_FRAGILE", drift: strong, commission: 0.002 },
  {
    name: "edge-fragile-neighbours",
    family: "edge",
    truth: "PARAMETER_FRAGILE",
    drift: strong,
    neighbourDrift: -strong,
  },
];
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const net = (xs, surcharge = 0) => xs.reduce((equity, r) => equity * (1 + (r - surcharge)), 1) - 1;
const rounded = (x) => Number(x.toFixed(8));
const blockLabels = Array.from({ length: periods }, (_, i) => (i < periods / 2 ? "early" : "late"));

// The date is a generator input only. No calendar or external dataset is consulted.
function sample(sc, campaign, role, index, drift, common = null) {
  const burn = sc.ar ? 128 : 0;
  const seed = createHash("sha256").update(`arc6-d1/${sc.family}/${campaign}/${role}`).digest("hex");
  const draws = replaySyntheticStatisticalTrial(
    {
      generator: "TEST_ONLY_SHA256_COUNTER_UNIFORM_V1",
      seed,
      observations_per_trial: periods + burn,
      first_period_end: "2000-01-01T00:00:00.000Z",
      trial_count: gridSize + 1,
    },
    index,
  );
  let noise = 0;
  return draws
    .map(({ return: shock }, i) => {
      if (sc.ar) noise = 0.65 * noise + Math.sqrt(1 - 0.65 ** 2) * shock;
      else if (common) noise = Math.sqrt(0.75) * common[i] + 0.5 * shock;
      else noise = shock;
      return (sc.regime ? (i < periods / 2 ? 0.002 : -0.002) : drift) + noise;
    })
    .slice(burn);
}

function evaluate(sc, campaign) {
  const width = sc.width ?? 1;
  const drifts = Array.from({ length: width }, (_, j) => (j === 0 ? (sc.firstDrift ?? sc.drift) : sc.drift));
  const common = sc.correlated ? sample(sc, campaign, "evaluation", gridSize, 0) : null;
  const panel = drifts.map((drift, j) => sample(sc, campaign, "evaluation", j, drift, common));
  const sharpes = panel.map((xs) => statisticalMoments(xs).per_observation_sharpe);
  const winner = sharpes.indexOf(Math.max(...sharpes));
  const xs = panel[winner];
  const drift = drifts[winner];
  const matrix = width > 1 ? xs.map((_, i) => panel.map((series) => series[i])) : null;
  const evidence = fixture(xs);
  evidence.statistical_evidence_version = 4;
  evidence.psr_assumptions_verified = !sc.ar && !sc.regime;
  let equity = 1;
  evidence.closed_net_pnl = xs.map((r) => {
    const pnl = equity * r;
    equity *= 1 + r;
    return pnl;
  });
  // For correlated scenarios the common shock is shared within each role's family.
  const confirmationCommon = (role) => (sc.correlated ? sample(sc, campaign, role, gridSize, 0) : null);
  const wf = sample(sc, campaign, "walk-forward", winner, drift, confirmationCommon("walk-forward"));
  evidence.walk_forward_returns = [0, 64, 128, 192].map((i) => net(wf.slice(i, i + 64)));
  const neighbourCommon = confirmationCommon("neighbours");
  evidence.parameter_neighbour_returns = [0, 1, 2].map((i) =>
    net(sample(sc, campaign, "neighbours", i, sc.neighbourDrift ?? drift, neighbourCommon)),
  );
  for (const stress of evidence.stress) {
    const surcharge = stress.kind === "COMMISSION" ? (sc.commission ?? 0.0001) : 0.0002;
    stress.net_return = net(xs, surcharge);
  }
  const trials = evidence.trials;
  trials.aligned_returns_matrix = matrix;
  if (sc.correlated) {
    Object.assign(trials, {
      confidence: "UNKNOWN",
      method: "UNKNOWN",
      independence_evidence_ref: null,
      effective_independent_trials: null,
      sharpe_variance: null,
    });
  } else {
    trials.effective_independent_trials = width;
    const average = mean(sharpes);
    trials.sharpe_variance =
      width === 1 ? 0 : sharpes.reduce((s, x) => s + (x - average) ** 2, 0) / (width - 1);
  }
  const decision = assessFinalEvidence({ ...criteria(), require_pbo: width > 1 }, evidence);
  assert.equal(decision.scope, "TEST_ONLY");
  assert.equal(decision.certificate_eligible, false);
  return {
    decision,
    winner,
    drift,
    correlation: matrix ? trialDependenceDiagnostic(matrix).average_correlation : null,
    halves: regimeAnalysis(xs, blockLabels).map((r) => r.mean),
  };
}

function rate(count, n) {
  const p = count / n,
    z = 1.959963984540054;
  const denominator = 1 + z ** 2 / n;
  const center = (p + z ** 2 / (2 * n)) / denominator;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + z ** 2 / (4 * n ** 2))) / denominator;
  return {
    count,
    denominator: n,
    rate: rounded(p),
    wilson95: [rounded(Math.max(0, center - margin)), rounded(Math.min(1, center + margin))],
  };
}

export function runCalibration() {
  const rows = [];
  const baseAccepted = new Set();
  for (const sc of scenarios) {
    const status = {
      ACCEPT: 0,
      REJECT: 0,
      INSUFFICIENT_DATA: 0,
      NEEDS_MORE_TESTING: 0,
      INVALID_EXPERIMENT: 0,
    };
    const computed = { psr: 0, dsr: 0, pbo: 0, bootstrap: 0 };
    const reasons = {};
    const winners = Array(sc.width ?? 1).fill(0);
    const correlations = [],
      lowerBounds = [],
      early = [],
      late = [];
    let coverage = 0,
      eligible = 0,
      newPairedAccepts = 0;
    for (let seed = 0; seed < campaigns; seed++) {
      const { decision, winner, drift, correlation, halves } = evaluate(sc, seed);
      status[decision.status]++;
      eligible += Number(decision.certificate_eligible);
      winners[winner]++;
      for (const reason of decision.reasons) reasons[reason] = (reasons[reason] ?? 0) + 1;
      for (const key of Object.keys(computed)) {
        if (decision.metrics?.[key]?.status === "COMPUTED") computed[key]++;
      }
      const interval = decision.metrics.bootstrap.mean_interval_95;
      lowerBounds.push(interval[0]);
      if (interval[0] <= drift && drift <= interval[1]) coverage++;
      if (correlation !== null) correlations.push(correlation);
      early.push(halves[0]);
      late.push(halves[1]);
      if (decision.status === "ACCEPT") {
        if (sc.name === "edge-strong") baseAccepted.add(seed);
        if ((sc.commission || sc.neighbourDrift) && !baseAccepted.has(seed)) newPairedAccepts++;
      }
    }
    rows.push({
      scenario: sc.name,
      truth: sc.truth,
      status,
      acceptance: rate(status.ACCEPT, campaigns),
      false_accept: sc.truth === "NULL" ? rate(status.ACCEPT, campaigns) : null,
      false_reject: sc.truth === "EDGE" ? rate(status.REJECT, campaigns) : null,
      positive_edge_non_accept: sc.truth.startsWith("EDGE")
        ? rate(campaigns - status.ACCEPT, campaigns)
        : null,
      abstentions: status.INSUFFICIENT_DATA + status.NEEDS_MORE_TESTING,
      certificate_eligible: eligible,
      computed,
      winner_counts: winners,
      mean_trial_correlation: correlations.length ? rounded(mean(correlations)) : null,
      mean_bootstrap_lower_bound: rounded(mean(lowerBounds)),
      stationary_mean_in_interval: sc.regime ? null : rate(coverage, campaigns),
      mean_return_by_half: [rounded(mean(early)), rounded(mean(late))],
      new_accepts_vs_paired_base: sc.commission || sc.neighbourDrift ? newPairedAccepts : null,
      reasons,
    });
  }
  return { protocol: "ARC6-D1", scope: "TEST_ONLY", campaigns_per_row: campaigns, periods, rows };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(`${JSON.stringify(runCalibration(), null, 2)}\n`);
}
