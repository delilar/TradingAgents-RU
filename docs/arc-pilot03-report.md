# ARC terminal reconciliation and pilot 03 — 2026-12-06

## Completed changes

- Added versioned terminal-price attribution, saved with new backtests as `terminal-reconciliation.json` and included in the existing SQLite artifact archive. Historical audits append a separately identified workflow report; original files and rows are not replaced.
- Confirmed the SBERP discrepancy using the real execution ledger, candle data and native pricing code. Rule `OSENGINE_TERMINAL_CLOSE_ATTRIBUTION_V1` explains -0.23 RUB with residual approximately -6.6e-12. The native snapshot used the terminal candle close before the conservative availability time. Status is `EXPLAINED_NONCAUSAL_TERMINAL_MARK`; primary metrics are unchanged and `native_reconciled` remains false. See [rule and source evidence](arc-terminal-reconciliation.md).
- Added read-only preflight for the complete reviewed pool: frozen policy/budget, candle/source/engine hashes, archive evidence, supported parameters, native tester readiness, unique TQBR mapping and required robots. Both `loop-plan` and `loop-run` apply this before dispatch. Readiness reports are stored in the existing workflow report table with input/report hashes.
- Added one-shot, explicitly registered retry authorization for an archived zero-pass pre-start technical failure. Authorization rechecks immutable failure/submitted artifact hashes and is consumed atomically when the new job is created. Unknown, partial, running and successful executions cannot use this path. Canonical identity remains linked to the original; deduplication is not bypassed by changed parameters or file paths.
- Corrected the native health check to use its read-only `ping` tool. OsEngine does not support the standard MCP RPC `ping` method. The initial preflight error occurred before campaign creation or pass reservation and its log is preserved.

## Preregistered historical pilot

Campaign: `arc_4c4f7e8f75a2419083d175b1817b992f`.

Protocol and the entire reviewed pool were saved before dispatch. Source: previously observed SBER daily OsData, 2023-01-09 to 2023-12-29. Capital:100,000 RUB; commission:0.05%; slippage:one native step. Fixed budget:two hypotheses, two experiments, two passes, one child level, 15 minutes, no LLM/API spending. Parameters came from archived scalar experiments and remained unchanged. The pilot checks infrastructure on development data; it does not create a fresh final holdout.

| Stage  | Native robot         | Fixed parameters | Net PnL, RUB | Closed positions | Independent/native reconciliation |
| ------ | -------------------- | ---------------- | -----------: | ---------------: | --------------------------------- |
| Parent | IntersectionOfTwoEma | 10 /30           |   -56.890605 |               76 | Matched                           |
| Child  | BreakPriceChannel    | 21 /21           |   +87.753695 |                2 | Matched                           |

Parent run: `ta_83bcdee68d0246e188e4900d756c876d`. Child run: `ta_31af7e65da8f41eea1667dbbf807ab13`.

The negative measured parent result triggered a reasoned family-switch hypothesis. The child retains the parent ID and transformation reason. Its positive two-position result is insufficient validation evidence and does not establish profitability. Both terminal comparisons return IDENTICAL; marked equity matches native net PnL. Calendar/corporate coverage and native risk/lot sizing remain provisional.

Campaign finished `COMPLETED / NO_ACCEPTED_CANDIDATES`, with exactly two actual passes, no outstanding reservations and `EXHAUSTED_REVIEWED_POOL`. It stopped at the preregistered pool boundary. The earlier missing-dictionary failure is preserved and explicitly linked through retry proof; it was not reclassified as a strategy failure.

## Verification

- Build and typecheck passed.
- Final regression: **390 passed, six skipped, zero failed**.
- SQLite archive grew from76 to78 experiments. All original76 experiment records and artifact bodies were compared with the pre-step backup and are unchanged.
- Protocols, preflight hashes, retry proof, result/summary, terminal attribution, backup and test log are retained under `work/arc`. Fresh engine readiness script: `work/arc/start-isolated-native.ps1`. Only isolated historical instance16502 was controlled; original16500 was untouched. No real broker operations were performed.

## Next acceptance work

Compose the automatic reviewed loop with optimization and development validation, including reservations and reconciliation of all internal passes. Next gates still include lot/risk sizing, complete calendar/corporate coverage and independent sealed-final/statistical admission. A diagnosed terminal-price mismatch is not an ACCEPT. Real ACCEPT portfolio testing remains deferred and does not block platform development.
