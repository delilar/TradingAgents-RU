# ARC equity and evolution checkpoint — 2026-12-05

## Implementation

Native `tester_get_report` now has an additive actual-MyTrades export. The reproducible patch is [arc-executions.patch](../native/osengine/patches/arc-executions.patch). It was compiled separately with the pinned .NET10 SDK: zero errors and 29 existing warnings. An isolated historical instance on localhost16502 was used; the original16500 instance was not modified.

New tester runs save exact-hash candle observations, dataset metadata and independent equity in the existing SQLite archive. Every native position must be covered by actual executions, quantities, inventory and verified commission calculations. Stock units may be inferred for a native `None` classification only from the explicitly verified MOEX share dataset, native lot agreement and unit price multiplier. A one-share tester order remains one share; it is not represented as a tradable ten-share MOEX lot.

Marked equity distinguishes realized PnL, unrealized PnL and fees. Entry fees are recognized when executed, including fees on positions still open. No synthetic executions are created from average entry/exit prices. Candle closes are used only at their conservative end times within the historical cutoff. Missing coverage is explicit, and native PnL reconciliation is separate from ledger completeness.

The validation gate checks marked drawdown and prevents incomplete reconciliation or calendar/corporate coverage from receiving ACCEPT. Both old and new native data remain archived. Append-only audit workflows can re-evaluate old runs without changing their artifact hashes.

The reviewed screening loop supports a preregistered immutable pool, archive evidence, request-based family ranking, measured failure analysis, a reasoned linked child from another family, durable cursor/pause recovery and budget stopping. Six recovery/behavior scenarios plus the dataset-pin loop scenario are covered. Optimization and final validation are not automatically composed into this loop yet. Separate frozen dataset pins now support distinct discovery/development data hashes in one campaign.

## Real historical checks

| Evidence                                                   | Observation                                                                                                                                                                                                                                                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Archived SBER pilot, `ta_dcef106b6e3f4f7a961baecbba732f07` | 76 closed positions; aggregate PnL and fees match. Exact MtM unavailable because the old export contains no MyTrades.                                                                                                                                                                                 |
| Archived SBERP, `ta_120a361c307f41a8b634af2fa3856627`      | Five closed positions and one open; aggregate totals match. Exact MtM remains unavailable.                                                                                                                                                                                                            |
| New SBER, `ta_dc1126ac77c04daa9968b8ee5feca461`            | 152 actual executions, 76 closed positions. Independent net PnL -56.890605 RUB matches native. Fees 18.340605 RUB. Daily marked Sharpe approximately -2.23859 versus native -215.0358.                                                                                                                |
| New SBER Profit Factor                                     | Net closed-execution PF 0.420237. Native 0.5728 matches the before-commission position PF 0.572806; those are different definitions.                                                                                                                                                                  |
| New SBERP, `ta_d2175c5d37564c36a8b5f5fbec0b55f0`           | 11 executions, five closed positions plus one open. Independent realized PnL -23.13936 RUB, unrealized +0.18 RUB, net -22.95936 RUB. Native net -23.18936 RUB does not reconcile. One terminal bar is excluded by the conservative availability cutoff. The mismatch is retained, not corrected away. |

The two new successful runs were separately preregistered one-pass engineering checks of export/reconciliation on previously observed history. They are not fresh independent strategy validation. Their marked metrics are provisional until full calendar/corporate-action evidence and native sizing constraints are integrated.

## Failed pilot and recovery

The bounded loop pilot `arc_116eed096ab34510b3b7700ecc8cb2dd` failed before tester configuration/start because the isolated build lacked the public MOEX wiki dictionary. Failed run `ta_eb456ea71272489b92feaea0c00dfc62` is preserved. The loop paused without retrying. After verifying the pre-start failure and absence of execution artifacts, external reconciliation charged zero backtest passes and retained INVALID_EXPERIMENT. The campaign then completed with VALIDATION_UNAVAILABLE and did not create a child from a technical failure. The dictionary was installed for the separate engineering checks. A live multi-strategy evolution pilot is still pending; fixture tests do not substitute for it.

## Verification and remaining work

- Typecheck/build passed. Final regression: **380 passed, six skipped, zero failed**.
- Archive increased from73 to76 experiments: two successful engineering runs and one preserved pre-start failure.
- All original73 experiment rows and artifact bodies were compared with the checkpoint backup and remain unchanged.
- Native source, original source snapshot, execution reports, protocols, audits, logs and reconciliation evidence are retained locally under `work/arc` and the existing archive. Credentials are excluded from reports.

Next: reconcile native terminal marks against causal marks with a versioned rule; integrate risk/lot sizing and full calendar/corporate coverage; run a new preregistered live screening evolution pilot after the packaging/preflight fix, then compose optimization and development validation with compound budgets. Closed-final admission and portfolio allocation remain separate pending acceptance work. No real broker operations were performed.
