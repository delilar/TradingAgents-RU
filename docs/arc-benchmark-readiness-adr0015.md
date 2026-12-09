# ARC Benchmark — readiness protocol draft (ADR-0015)

This is a preregistration outline, not a change to ARC-1.0 or an executed benchmark. Freeze a reviewed version and budget before running any new native operations.

## Suites

1. Synthetic: seeded no-edge and known-edge returns, regime changes, missing bars, future data, invalid lot/cost evidence, simultaneous orders, unknown provider receipts, duplicate dispatch and crash/restart.
2. Native development: exact archived daily dataset and engine pins, supported single-tab strategies, predeclared instrument/model envelope, cost stress, portfolio ledger only for independently eligible evidence. Compare deterministic order and fill paths, selected parameters, realized and unrealized P&L, reconciled equity, fees, and actual solver/optimizer pass counts; not just final P&L.
3. Operational: native ownership and cleanup, CPU/memory limits versus measured usage, absolute deadline, shared reservation and independent-final escrow, pause/resume with no duplicate jobs, API cap and unknown receipts, archive immutability.
4. Interface: production CLI/chat preview/hash approval, start, status, pause/resume, cancel, evidence and reports. Non-supported native configuration must fail closed.

## Evidence rules

- Baseline ADR-0014: 752 tests, Windows local 746/6, hosted 744/8, Linux/macOS 732/20. Native ADR-0015 initial pilot: 36 passes/15 invocations, 18 archived runs, no admission.
- Use immutable experiment fingerprints and separate protocols for replay versus independent hypothesis trials. Track distinct effective trials; reproducibility re-runs are not independent research evidence.
- Record exact execution version, provider/pricing snapshot, runtime and dataset bytes, complete reports and failure/unknown state. Do not substitute synthetic observations for market data.
- Separate system functionality, research validity, financial profitability, and production admission. ACCEPT unchanged; no mandatory profitable strategy.
- No real orders or closed-Holdout development. Paid provider testing and a new native replay require explicit separate budget. Do not use reserved independent-final capacity for additional research.
- For statistics, use existing validated methods and report missing evidence explicitly; do not reduce min-trade or reconciliation thresholds.

## Current readiness gaps

New cross-run execution benchmark requires a fresh owned profile and separate authorization; prepared fixed-sequence native-replay-01 is not yet an executed repeat. Control alternative family under a new immutable protocol if the initial scarcity branch exhausts the frozen universe. Native crash after consumed profile still requires safe reprovision at pinned paths, and compiler resources remain outside the native Job Object. MTF/Pair, trusted eventful corporate production and FINAL-REAL/PA-REAL remain gated; Paper endurance remains independent.

Report technical status, experiment provenance, all negative results, resource use, and pending external prerequisites. Only after final cross-platform regression and explicit satisfaction of the original criteria can the platform be technically accepted.
