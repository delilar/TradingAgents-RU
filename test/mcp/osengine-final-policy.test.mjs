import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { assessFinalEvidence, finalCriteria } from "../../dist/integrations/osengine/final-policy.js";
import {
  cscvPbo,
  deflatedSharpe,
  probabilisticSharpe,
  probabilisticSharpeFromMoments,
} from "../../dist/integrations/osengine/statistical-validation.js";

const hash = "a".repeat(64);
const criteria = () => ({
  schema_version: 1,
  min_closed_trades: 50,
  max_drawdown_percent: 20,
  min_profit_factor: 1.2,
  min_annual_sharpe: 0.5,
  min_net_return: 0,
  min_excess_return: 0,
  min_psr: 0.95,
  min_dsr: 0.95,
  min_observations: 128,
  bootstrap: { expected_block_length: 4, replications: 100, seed: 123, min_mean_lower_bound: 0 },
  min_positive_wf_fraction: 0.6,
  min_parameter_positive_fraction: 0.6,
  require_pbo: false,
  max_pbo: 0.2,
  pbo_blocks: 4,
});
function fixture(returns = Array.from({ length: 256 }, (_, i) => 0.002 + (i % 2 ? -0.001 : 0.001))) {
  let equity = 1,
    peak = 1,
    dd = 0;
  for (const r of returns) {
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    dd = Math.max(dd, (peak - equity) / peak);
  }
  return {
    scope: "TEST_ONLY",
    returns,
    periods_per_year: 252,
    net_return: equity - 1,
    closed_net_pnl: Array.from({ length: 50 }, (_, i) => (i % 5 ? -1 : 10)),
    confirmed_drawdown_percent: dd * 100,
    native_reconciled: true,
    cash_identity_reconciled: true,
    calendar_verified: true,
    corporate_actions_verified: true,
    causal_execution_verified: true,
    psr_assumptions_verified: true,
    benchmark: {
      net_return: 0,
      matched_periods: true,
      includes_costs_and_cash: true,
      dividends_verified: true,
    },
    walk_forward_returns: [0.1, 0.2],
    parameter_neighbour_returns: [0.1, 0.2],
    stress: [
      { kind: "COMMISSION", provenance: "VERIFIED_NATIVE_RERUN", identity_verified: true, net_return: 0.01 },
      { kind: "SLIPPAGE", provenance: "VERIFIED_NATIVE_RERUN", identity_verified: true, net_return: 0.01 },
    ],
    provenance: {
      experiment_id: "TEST_ONLY",
      strategy_hash: hash,
      dataset_hash: hash,
      engine_hash: hash,
      protocol_hash: hash,
      candidate_set_hash: hash,
      holdout_reservation_id: "TEST_ONLY-reservation",
      holdout_evaluation_id: "TEST_ONLY-eval",
      registry_link_verified: true,
      cutoff_verified: true,
      sealed_holdout_verified: true,
    },
    trials: {
      provenance: "VERIFIED_GLOBAL_TRIAL_REGISTRY",
      registry_snapshot_hash: hash,
      scope_complete: true,
      confidence: "VERIFIED",
      method: "VALIDATED_INDEPENDENCE_DESIGN",
      independence_evidence_ref: "TEST_ONLY-known-simulation-design",
      effective_independent_trials: 1,
      sharpe_variance: 0,
      aligned_returns_matrix: null,
    },
  };
}
test("operative TEST_ONLY positive control passes every gate without production certificate", () => {
  const result = assessFinalEvidence(criteria(), fixture());
  assert.equal(result.status, "ACCEPT");
  assert.equal(result.certificate_eligible, false);
  assert.deepEqual(result.reasons, []);
});
test("unknown global multiplicity or fixed-fill stress cannot qualify", () => {
  const a = fixture();
  a.trials.confidence = "UNKNOWN";
  assert.equal(assessFinalEvidence(criteria(), a).status, "INSUFFICIENT_DATA");
  const b = fixture();
  b.stress[0].provenance = "FIXED_FILL_REPRICING";
  assert.equal(assessFinalEvidence(criteria(), b).status, "INSUFFICIENT_DATA");
});
test("policy distinguishes malformed, insufficient, incomplete and measured rejection", () => {
  assert.equal(
    assessFinalEvidence({ ...criteria(), unfrozen: true }, fixture()).status,
    "INVALID_EXPERIMENT",
  );
  const a = fixture();
  a.net_return += 0.1;
  assert.equal(assessFinalEvidence(criteria(), a).status, "INVALID_EXPERIMENT");
  const b = fixture();
  b.native_reconciled = false;
  assert.equal(assessFinalEvidence(criteria(), b).status, "NEEDS_MORE_TESTING");
  const c = fixture();
  c.closed_net_pnl = [];
  assert.equal(assessFinalEvidence(criteria(), c).status, "INSUFFICIENT_DATA");
  const d = fixture();
  d.parameter_neighbour_returns = [-0.1, -0.2];
  assert.equal(assessFinalEvidence(criteria(), d).status, "REJECT");
});
test("near-one effective trial approximation cannot produce negative hurdle admission", () => {
  const x = fixture();
  x.trials.effective_independent_trials = 1.1;
  x.trials.sharpe_variance = 0.1;
  assert.equal(assessFinalEvidence(criteria(), x).status, "INSUFFICIENT_DATA");
});
test("formula references Phi(1), PSR threshold equality and one-trial DSR identity", () => {
  assert.ok(Math.abs(probabilisticSharpeFromMoments(1, 0, 3, 0, 5).value - 0.8413447460685429) < 1e-6);
  assert.ok(Math.abs(probabilisticSharpeFromMoments(0.5, 0.5, 100, 0, 3).value - 0.5) < 1e-6);
  assert.equal(deflatedSharpe([-0.01, 0.01, 0.02], 0, 1).status, "COMPUTED");
});
test("deterministic no-edge calibration runs operative policy across independent reproducible seeds", (t) => {
  let accepted = 0;
  const trials = 100;
  for (let seed = 1; seed <= trials; seed++) {
    let state = seed;
    const random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state + 0.5) / 4294967296;
    };
    const returns = Array.from(
      { length: 256 },
      () => Math.sqrt(-2 * Math.log(random())) * Math.cos(2 * Math.PI * random()) * 0.005,
    );
    if (assessFinalEvidence(criteria(), fixture(returns)).status === "ACCEPT") accepted++;
  }
  t.diagnostic(
    `TEST_ONLY zero-edge simulations: ${accepted}/${trials} ACCEPT; frozen positive control must also pass`,
  );
  assert.ok(
    accepted <= 5,
    `False ACCEPT count ${accepted}/${trials} exceeds the preregistered TEST_ONLY calibration bound`,
  );
  assert.equal(assessFinalEvidence(criteria(), fixture()).status, "ACCEPT");
});

test("unknown annualization frequency stays unavailable rather than assuming intraday periods", () => {
  const x = fixture();
  x.periods_per_year = null;
  const result = assessFinalEvidence(criteria(), x);
  assert.equal(result.status, "INSUFFICIENT_DATA");
  assert.ok(result.reasons.some((r) => r.includes("frequency")));
  assert.equal(result.metrics.financial, null);
});

test("v3 withholds PSR and DSR probabilities until sampling grounds and frozen observation minimum are met", () => {
  const x = { ...fixture(), statistical_evidence_version: 3 };
  for (const state of [false, null]) {
    const result = assessFinalEvidence(criteria(), { ...x, psr_assumptions_verified: state });
    assert.equal(result.status, "INSUFFICIENT_DATA");
    assert.equal(result.metrics.psr, null);
    assert.equal(result.metrics.dsr, null);
  }
  const short = assessFinalEvidence({ ...criteria(), min_observations: 257 }, x);
  assert.equal(short.metrics.psr, null);
  assert.equal(short.metrics.dsr, null);
  assert.equal(assessFinalEvidence(criteria(), x).metrics.psr.status, "COMPUTED");
  const legacy = assessFinalEvidence(criteria(), { ...fixture(), psr_assumptions_verified: null });
  assert.equal(legacy.metrics.psr.status, "COMPUTED");
  assert.equal(legacy.status, "INSUFFICIENT_DATA");
});

test("independent NormalDist and six explicit CSCV splits match PSR, DSR and PBO reference values", () => {
  const r = [-0.013, 0.009, -0.004, 0.018, 0.011, -0.001, 0.022, -0.008, 0.004, 0.017, 0.005, -0.003];
  assert.ok(Math.abs(probabilisticSharpe(r, 0.08).value - 0.875998071458312) < 1e-6);
  assert.ok(Math.abs(deflatedSharpe(r, 0.0125, 10).value - 0.7996135654494669) < 1e-6);
  const matrix = [
    [0.015, 0.001, 0.002],
    [0.023, 0.021, -0.019],
    [-0.021, -0.002, 0.019],
    [0.004, -0.002, -0.023],
    [0.013, 0.017, -0.015],
    [0.012, -0.003, -0.005],
    [-0.008, 0.02, -0.004],
    [0.014, 0.021, -0.006],
  ];
  assert.equal(cscvPbo(matrix, 4).value, 2 / 6); // OOS ranks 3, 2, 3, 3, 2, 3.
  assert.equal(probabilisticSharpeFromMoments(1e200, 0, 100, 0, 3).status, "NOT_APPLICABLE");
  assert.equal(deflatedSharpe(r, 0.02, 1.1).status, "NOT_APPLICABLE");
});

// TEST_ONLY calibration preregistration: 300 campaigns in each independent-null sampling
// model, 256 observations/trial, widths 1 and 8. Conditional on non-statistical gates
// passing, assess the winner using the unchanged policy and cross-trial Sharpe variance.
// Wilson 95% two-sided upper bound <= .10 is a calibration smoke criterion, not an ACCEPT threshold.
test("bounded no-edge family calibration and regime/data/leakage challenge scenarios", (t) => {
  const campaigns = 300,
    observations = 256,
    criteriaFrozen = criteria();
  const sample = (campaign, trial) =>
    Array.from({ length: observations }, (_, i) => {
      const bytes = createHash("sha256").update(`stage7-calibration-v1/${campaign}/${trial}/${i}`).digest();
      return ((bytes.readUInt32BE(0) + 0.5) / 2 ** 32 - 0.5) * 0.02;
    });
  const sharpe = (xs) => {
    const average = xs.reduce((a, b) => a + b, 0) / xs.length;
    return average / Math.sqrt(xs.reduce((s, x) => s + (x - average) ** 2, 0) / (xs.length - 1));
  };
  for (const width of [1, 8]) {
    let accepted = 0,
      uncorrected = 0;
    for (let i = 0; i < campaigns; i++) {
      const panel = Array.from({ length: width }, (_, j) => sample(`w${width}-${i}`, j));
      const sharpes = panel.map(sharpe);
      const winner = panel[sharpes.indexOf(Math.max(...sharpes))];
      const mean = sharpes.reduce((a, b) => a + b, 0) / width;
      const variance = width === 1 ? 0 : sharpes.reduce((s, x) => s + (x - mean) ** 2, 0) / (width - 1);
      const evidence = { ...fixture(winner), statistical_evidence_version: 3 };
      evidence.trials.effective_independent_trials = width;
      evidence.trials.sharpe_variance = variance;
      if (assessFinalEvidence(criteriaFrozen, evidence).status === "ACCEPT") accepted++;
      const single = {
        ...evidence,
        trials: { ...evidence.trials, effective_independent_trials: 1, sharpe_variance: 0 },
      };
      if (assessFinalEvidence(criteriaFrozen, single).status === "ACCEPT") uncorrected++;
    }
    const p = accepted / campaigns,
      z = 1.959963984540054,
      n = campaigns;
    const upper =
      (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
    t.diagnostic(
      `TEST_ONLY width=${width}: corrected=${accepted}/${campaigns}, single-trial comparator=${uncorrected}/${campaigns}, Wilson95 upper=${upper.toFixed(6)}`,
    );
    assert.ok(upper <= 0.1, "Conditional null calibration exceeds the fixed smoke bound");
    assert.ok(accepted <= uncorrected, "Multiplicity correction cannot increase acceptance here");
  }
  const positive = { ...fixture(), statistical_evidence_version: 3 };
  assert.equal(assessFinalEvidence(criteriaFrozen, positive).status, "ACCEPT");
  const regime = fixture(sample("regime", 0).map((v, i) => v + (i < 128 ? 0.004 : -0.004)));
  assert.equal(
    assessFinalEvidence(criteriaFrozen, {
      ...regime,
      statistical_evidence_version: 3,
      psr_assumptions_verified: null,
    }).status,
    "INSUFFICIENT_DATA",
  );
  const gap = { ...positive, calendar_verified: false };
  assert.equal(assessFinalEvidence(criteriaFrozen, gap).status, "INSUFFICIENT_DATA");
  const leaked = {
    ...positive,
    provenance: { ...positive.provenance, sealed_holdout_verified: false, cutoff_verified: false },
  };
  assert.equal(assessFinalEvidence(criteriaFrozen, leaked).status, "INSUFFICIENT_DATA");
  const unknown = {
    ...positive,
    trials: {
      ...positive.trials,
      scope_complete: false,
      confidence: "UNKNOWN",
      method: "UNKNOWN",
      effective_independent_trials: null,
      independence_evidence_ref: null,
    },
  };
  assert.equal(assessFinalEvidence(criteriaFrozen, unknown).status, "INSUFFICIENT_DATA");
});
