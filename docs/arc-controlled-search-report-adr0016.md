# ARC benchmark E/F — controlled execution report (ADR-0016)

2026-12-09. [Frozen protocol](arc-controlled-search-preregistration-adr0016.md), preregistration commit `131be9c4bfa880bf4b9b3cafd365b8b200746811`. [Full JSON evidence](evidence/arc-controlled-search-ef-v1.json): 48 arm/task outcomes, all observed candidate returns, prior windows, selected development/stress and structured mock receipts. **TEST_ONLY**. No real LLM or native strategy performance was measured.

| Method             | Tasks | Discovery passes / 96 ceiling | All synthetic passes / 120 ceiling | Selected | Development eligible | Development & stress eligible | Wall elapsed per method |
| ------------------ | ----: | ----------------------------: | ---------------------------------: | -------: | -------------------: | ----------------------------: | ----------------------: |
| Grid               |    12 |                            96 |                                112 |        8 |                    3 |                             3 |                   17 ms |
| Random             |    12 |                            96 |                                112 |        8 |                    3 |                             3 |                   14 ms |
| Deterministic ARC  |    12 |                            24 |                                 36 |        6 |                    3 |                             0 |                 12.43 s |
| ARC+LLM_CONTROLLED |    12 |                            20 |                                 34 |        7 |                    3 |                             3 |                 14.63 s |

Total 236 discovery passes and 294 synthetic passes. Grid/random are intentionally exhaustive and have identical final winners; their anytime trajectories differ. ARC arms run the existing campaign, SQLite, review and measured-transformation logic, while baseline enumeration is in-memory. Lower consumed passes do not imply shorter wall time or higher research effectiveness. Elapsed is descriptive on this machine, not a native throughput comparison. No CPU or RSS limit certification follows.

**All arms:** zero native invocations, zero paid provider requests/tokens/USD or actual orders; no final reserve or production archive used. Fixture ARC ledger charges one executor invocation per positive synthetic discovery pass (24/20 calls), because its settlement contract disallows a positive pass with zero invocations. The runner reports ledger calls as separate fixture invocations, not actual native invocations.

The controlled LLM arm used 12 synthetic structured responses, 1,440 input + 960 visible-output + 240 reasoning tokens = 2,640 fixture tokens. Frozen mock tariff USD 1/2/3 per million gives 340 microdollars/response, 4,080 microdollars total (USD 0.00408 simulated). **Actual provider charge USD 0.** The mock ranker is a deterministic rule over the same prior-only evidence; its decisions are not evidence of LLM quality, financial benefit or the full autonomous-role breadth. It calls the existing structured review and budget ledger rather than bypassing them; the host maps one validated evidence ID to a member of the fixed pool before the discovery blueprint is frozen. The model-side report has neither execution nor admission permission. An unknown proposed ID or invalid role output fails closed. Existing model tests provide negative structured schema, duplicate and protected-evidence coverage.

## Outcomes and negatives

Each cell: search sequence / selected candidate / eligible at development / eligible under stress. Y/N = fixture criteria met/not met, dash = no selection/evaluation. Candidate 5 is the known injected edge. Candidate labels and complete metrics are in JSON.

| Seed | Regime          | Grid                  | Random                | ARC                   | ARC+LLM_CONTROLLED |
| ---: | --------------- | --------------------- | --------------------- | --------------------- | ------------------ |
|   11 | NO_EDGE         | 0,1,2,3,4,5,6,7/4/N/N | 1,2,3,6,7,0,4,5/4/N/N | 0/0/Y/N               | 6/6/N/N            |
|   11 | PERSISTENT_EDGE | 0,1,2,3,4,5,6,7/5/Y/Y | 1,2,3,6,7,0,4,5/5/Y/Y | 0/0/Y/N               | 5/5/Y/Y            |
|   11 | REVERSAL        | 0,1,2,3,4,5,6,7/5/N/N | 1,2,3,6,7,0,4,5/5/N/N | 0/0/Y/N               | 5/5/N/N            |
|   11 | TRADE_SCARCITY  | 0,1,2,3,4,5,6,7/-/-/- | 1,2,3,6,7,0,4,5/-/-/- | 0,1,3,2,4,5,7,6/-/-/- | 6,7,1,0/-/-/-      |
|   29 | NO_EDGE         | 0,1,2,3,4,5,6,7/-/-/- | 4,7,6,0,3,2,1,5/-/-/- | 0,2/-/-/-             | 7,1,3,5/-/-/-      |
|   29 | PERSISTENT_EDGE | 0,1,2,3,4,5,6,7/5/Y/Y | 4,7,6,0,3,2,1,5/5/Y/Y | 0,2/-/-/-             | 5/5/Y/Y            |
|   29 | REVERSAL        | 0,1,2,3,4,5,6,7/5/N/N | 4,7,6,0,3,2,1,5/5/N/N | 0,2/-/-/-             | 5/5/N/N            |
|   29 | TRADE_SCARCITY  | 0,1,2,3,4,5,6,7/-/-/- | 4,7,6,0,3,2,1,5/-/-/- | 0,1/-/-/-             | 7,6/-/-/-          |
|   47 | NO_EDGE         | 0,1,2,3,4,5,6,7/1/N/N | 6,1,3,0,2,4,7,5/1/N/N | 0/0/N/N               | 4/-/-/-            |
|   47 | PERSISTENT_EDGE | 0,1,2,3,4,5,6,7/5/Y/Y | 6,1,3,0,2,4,7,5/5/Y/Y | 0/0/N/N               | 5/5/Y/Y            |
|   47 | REVERSAL        | 0,1,2,3,4,5,6,7/5/N/N | 6,1,3,0,2,4,7,5/5/N/N | 0/0/N/N               | 5/5/N/N            |
|   47 | TRADE_SCARCITY  | 0,1,2,3,4,5,6,7/-/-/- | 6,1,3,0,2,4,7,5/-/-/- | 0,1/-/-/-             | 4,5/-/-/-          |

The injected persistent edge is selected 3/3 by Grid, Random and controlled anchor, but 0/3 by deterministic ARC: conservative measured transforms stop or follow another branch, not a complete search. All three reversal selections of candidate 5 fail development. Zero selections across all 12 arm/task scarcity combinations (32 trades < 50). No-edge tasks can accidentally produce eligible discovery (and one base development pass); none pass stress. These are **mechanism checks**, not comparative financial or statistical superiority. The fixture never emits ACCEPT. PSR is reported descriptively per synthetic trace; DSR is NOT_APPLICABLE for every trace because effective independent multiplicity is unverified. Correlation and paired scenario construction preclude treating 48 outcomes as independent trials. No production benchmark, live pricing/cost or deployment claim.

## Verification and reproducibility

- Windows x64, Node v22.22.0, separate build directory; actual code uses [controlled runner](../src/integrations/osengine/arc-controlled-search-benchmark.ts), production research loop, structured roles and budget ledger.
- Initial integration smoke attempts exposed invalid fixture-only archive metric types and the production positive-pass settlement invariant; those fixture adapters were corrected without changing selection criteria or data design.
- [Regression](../test/mcp/osengine-arc-controlled-search-benchmark.test.mjs) matched deterministic evidence across two independent executions (1 passed, 0 failed, 62.196 s); the captured third run supplies the frozen reference replay hash. Final archived-reference regression passed again (1 passed, 0 failed, 29.374 s) and checks the recorded reference, bounded universe/pass budget, common discovery returns, no stage leak, fixture ledger, simulated cost and actual USD zero.
- After the ordinary project build, `node scripts/run-arc-controlled-benchmark.mjs` emits complete JSON, `node --test test/mcp/osengine-arc-controlled-search-benchmark.test.mjs` verifies reproducibility. No args, production provider or filesystem inputs accepted.
- Report elapsed 27.139 s; deterministic evidence SHA-256 (excluding timings and nondeterministic SQLite identities) `ad9182c4b80e8223f455b02325d8be1c9deccf427ee5df16c0eeed00018c096f`. Exact captured JSON file SHA-256 `2222fa7a8270a8f678a3308672e86b1344887bc70d687e7360c98af3030b7305`.
- Real native/paid model comparator remains **PARTIAL / not executed**. Its separate budget proposal and approval prerequisites are in the preregistration, including a provisional 480 pass maximum and USD 2 hard aggregate cap conditional on exact frozen tariff and preflight. No claim that these are authorized amounts or current provider prices.

Traceability: ARC-1.0 §§5,8,12,13,15 -> existing bounded research loop and role/usage ledger plus controlled four-arm runner -> one regression and archived report. Technical comparison scaffold DONE within E/F TEST_ONLY; native/actual LLM research performance, costs and generalization PARTIAL/DEFERRED. Baseline thresholds and specifications are unchanged.
