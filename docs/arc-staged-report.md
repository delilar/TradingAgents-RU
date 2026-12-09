# ARC optimization and development validation — 2026-12-06

## Implemented

The campaign manager can now execute a preregistered staged workflow: optimization → deterministic candidate freeze → development validation with base, higher-commission and higher-slippage runs. It reuses the existing OsOptimizer, validation pipeline, tester and SQLite archive.

`arc-staged.ts` persists the complete blueprint, rule `LATEST_IN_SAMPLE_FIRST_ELIGIBLE_NATIVE_RANK`, stage dependencies, frozen parameters and full pass envelope before native dispatch. No LLM selects parameters after development results. No eligible training candidate ends with an independently archive-checked `INSUFFICIENT_DATA`; uncertainty retains reservations and requires reconciliation. Pauses and stage-boundary recovery do not rerun settled optimization.

`arc-staged-preflight.ts` verifies both datasets, source/engine hashes, exact partitions, two complete Walk-Forward iterations, native readiness and all costs. The three validation passes must fit the budget before optimization begins. Four native invocations are reserved separately from two compound queue jobs. A budget permitting only three native invocations is rejected before connecting to MCP.

CLI envelopes use `research command.json` with operations `staged-preflight`, `staged-plan`, `staged-run`. The input of staged preflight is `{campaign,workflow}`; plan/run use a campaign ID and workflow. Strict schemas are exported from `arc-staged.ts`. Corresponding chat tools and Research Director capabilities are registered. Generic `start`, `resume`, `plan` and hypothesis mutation cannot bypass staged dependencies; ordinary pause, cancellation and status retain their existing lifecycle rules. A campaign cannot simultaneously belong to the screening-loop and staged controllers.

## Bounded pilot 04

Campaign `arc_97ec8bdd01344a8589c64f9b1671b8c0` completed the entire chain on isolated historical instance16502. Calibration: SBER daily2023-01-09 through2023-12-29. Development:2024-01-09 through2024-05-31. Both periods were already observed and are not represented as a sealed final holdout.

Fixed grid: BreakPriceChannel upper period21 or22, lower period21. Two Walk-Forward iterations produce four phases and eight maximum native passes. Initial capital100,000 RUB, commission0.05%, slippage one step. Exploratory optimizer eligibility required one reported position; this is explicitly separate from the unchanged development admission criteria of **50 closed trades** and **20% maximum drawdown**. No ACCEPT criteria were relaxed.

The optimizer archived `opt_2eec42bce7fb411d8b876e395e4a090c` with all eight completed passes. The predeclared training-only rule selected21/21, which was stored before the development requests. Validation archive: `val_fe6063b936ca4f0b80bfe45f32f5893f`.

| Development scenario            | Native net PnL, RUB | Causal marked net PnL, RUB | Closed positions |
| ------------------------------- | ------------------: | -------------------------: | ---------------: |
| Base                            |            34.15059 |                   37.67059 |                0 |
| Commission doubled              |            34.01118 |                   37.53118 |                0 |
| Slippage increased by two steps |            34.15059 |                   37.67059 |                0 |

All three runs contain an open position. Marked and native terminal values remain distinct, with `native_reconciled=false`. Confirmed drawdown remains unavailable pending full calendar/corporate coverage. The base and higher-slippage actual execution fingerprints are identical. Therefore the higher-slippage scenario does **not** establish tested resilience to slippage. This diagnostic is retained as `STAGED_PILOT_EVIDENCE` in workflow report `workflow_517073bc3bdf4ebf8db2f4fc3d501245`.

Outcome: `COMPLETED / NO_ACCEPTED_CANDIDATES`. Validation verdict: `NEEDS_MORE_TESTING`. All11 pass reservations were charged exactly:8 optimization plus3 validation, four native invocations and two compound jobs, zero outstanding reservations. No independently validated candidate was produced.

## Verification

- Typecheck/build passed; final regression **405 passed, six skipped, zero failures**.
- Archive grew78→83: one optimizer, three tester runs, one validation result. It is not a count of independent statistical trials.
- All original78 experiment rows and artifact bodies match the checkpoint backup.
- Protocol, preflight hashes, frozen selection, results, execution fingerprints, backup and regression log are retained under `work/arc` and the existing SQLite archive.
- No real broker operations or changes to the original16500 instance were made.

Next: verify native slippage behavior against executed fills and integrate capital/risk/lot sizing. Calendar/corporate coverage, final statistical/holdout admission and portfolio integration remain separate acceptance work. Absence of ACCEPT does not block platform development.
