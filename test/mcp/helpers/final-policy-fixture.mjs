const hash = "a".repeat(64);
export const criteria = () => ({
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
export function fixture(returns = Array.from({ length: 256 }, (_, i) => 0.002 + (i % 2 ? -0.001 : 0.001))) {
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
