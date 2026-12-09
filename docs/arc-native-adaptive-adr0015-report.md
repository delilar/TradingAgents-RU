# ADR-0015 — native adaptive ARC technical checkpoint

Source baseline 1044c23; CI 170b35b differs only in reports. Branch codex/arc-native-2026-12-09. Frozen original requirements and immutable archive checkpoint.

## A — Owned historical runtime

[Owned runtime](arc-owned-osengine-adr0015.md), [measured native smoke](evidence/arc-owned-osengine-adr0015.json). A real explicitly approved idle tester launched within Windows Job Object, verified exact owned image and authenticated terminal identity, then independently confirmed zero owned processes/listeners. 25 focused tests verify process containment, hard resource limits, deadlines, ownership, foreign status rejection and cleanup. Host-side compiler and Node are outside that Job Object.

## B — Shared envelope

[Budget contract](arc-parent-budget-adr0015.md). Transactional group membership, idempotent child keys, pass/invocation/iteration/hypothesis and token/cost budgets, deadline and final pledge escrow. 73 focused tests, including grouped final authorization and transitive archive ancestry. Unknown work retains its reservation. Generic linked child depth is local; cross-child adaptive depth is enforced by the adaptive controller.

## C — LLM roles

[Structured roles](arc-structured-roles-adr0015.md). All five roles use strict structured controlled OpenAI Chat Completions receipts, frozen tariff, schema-bound request, request id and actual token settlement. Invalid interpretation separated from paid usage. No real provider or paid request; no model can authorize execution.

## D/F — Adaptive controller and user API

Existing generation-cycle, research memory, critic, optimizer, development validation and archive are reused. A frozen family/instrument universe is not an execution schedule; each successor is derived after an authoritative child job and validation archive reconciliation, with linked group budget and immutable evidence hash. Known insufficient evidence stops rather than inventing findings. The native adapter is an owned-session boundary with per-call same-session terminal proof, not a generic configured MCP server.

CLI JSON operations: native-adaptive-preview, native-adaptive-prepare (approved_hash), native-adaptive-start, native-adaptive-status, native-adaptive-pause, native-adaptive-resume, native-adaptive-cancel, native-adaptive-report; native-adaptive-recover is operator-only after dead-driver and resolved-child checks. Chat uses related tools on host-configured historical profile. A TEST_ONLY mock dispatcher is never accepted by the native command. Pause holds the live owned session at a boundary until resume, cancellation, or deadline; a process crash with a spent one-shot root cannot yet safely recreate the same pin paths. No automatic retry of unresolved native work.

Fixture: three measured steps, SMA/SBER scarcity → SMA/LKOH loss → PriceChannel/LKOH, 36 simulated passes and 15 invocations; owned generation workflows, parent budget, pause, resume, no standalone child dispatch, immutable prior evidence and no admission.

## E — Historical pilot

[Input evidence](evidence/arc-native-pilot-adr0015-inputs.json). Six exact native OsData Day datasets for SBER, GAZP and LKOH; each has 574 discovery and 103 development candles. Earlier archive exposure confirmed for both periods 2024-01-01–2025-12-30 and 2026-01-12–2026-04-30. This latter period is already exposed DEVELOPMENT, not a final sample. Data bytes/Settings, engine, families, strict 50-trade development gate and 36-pass/15-invocation cap frozen before launch. No live orders or paid provider. Actual runtime result and archive integrity recorded separately below.

## G — Independent residuals

MTF and Pair remain fail-closed. Existing corporate ledger retained; no new trusted signed multi-fill proof was available in this increment. EXEC-SBER-50S remains WAITING_FOR_DATA. PAPER-ENDURANCE-01 is not altered.

The baseline checkpoint has SHA256 b845ff908b7317b45fb1c695db2fe605f027b00502213390037e465a9bc9ac05, counts 140/140/947, integrity ok.

## Actual E pilot result — 2026-12-09

[Native archive and independent reconstruction](evidence/arc-native-pilot-adr0015-result.json). Campaign adaptive_091d9c35192a46d49538847614e36827; exact preview hash 091d9c35192a46d49538847614e368272e83b477c16b6b0d7fa63c9be0ca036d. Started 16:08:05.108 UTC, closed 16:12:53.699 UTC, 288.591 seconds. 20% machine CPU and 2 GiB native job commit, 25-minute hard deadline. All three child generation cycles completed and settled. The chosen family remained SMA because the measured scarcity rule transferred the same hypothesis to a new instrument; the second frozen family (PriceChannel) was not executed. No alteration of selection rules to force a second family.

| Iteration | Family / ticker | Closed trades | Net profit (native units) |  Drawdown % | Evidence and successor                     |
| --------- | --------------- | ------------: | ------------------------: | ----------: | ------------------------------------------ |
| 1         | SMA / SBER      |             4 |                  0.419645 |    0.002815 | reconciled; LOW_TRADE_COUNT → GAZP         |
| 2         | SMA / GAZP      |             3 |                   0.31336 |    0.003147 | reconciled; LOW_TRADE_COUNT → LKOH         |
| 3         | SMA / LKOH      |             2 |                 256.03275 | unavailable | unreconciled; INSUFFICIENT_EVIDENCE → stop |

All three validation verdicts NEEDS_MORE_TESTING. P&L values are reported native diagnostics, not investment recommendations; LKOH equity is not reconciled. Strict 50-deal requirement unchanged; no ACCEPT. The investigation did 3 screening, 24 optimizer grid and 9 development stress passes, total 36 of 36, 15 of 15 allowed native invocations. Reserved independent 4 passes, one invocation, one iteration and one hypothesis remain untouched. No pending/uncertain reservations, LLM calls/tokens/USD zero.

Independent readback reconstructed all three choices from prior settled validation, verified all archive report identities and 18 new trial hashes / 159 artifact SHA256. This is offline identical-sequence reconstruction, not a second actual native run. An actual repeat would need a separately approved budget.

Windows Job Object reported empty; independent host query found zero remaining exact-image processes and zero listeners on 16854. [Append-only import](evidence/arc-native-pilot-adr0015-import.json) rehearsed against a copy, then added 18 experiment rows, 18 trial records, 159 artifacts and linked campaign/decision ledgers to primary SQLite. [Baseline preservation evidence](evidence/arc-native-pilot-adr0015-archive-integrity.json) proves all old rows unchanged. New totals 158/158/1106, SQLite integrity ok. No synthetic runs imported. No protected Holdout, no real orders.

## ARC Benchmark / technical acceptance readiness

See [benchmark readiness protocol](arc-benchmark-readiness-adr0015.md). Next benchmark protocol should freeze no-edge/known-edge/regime-shift/data-gap/lookahead-leak fixtures, native development data identity, models and engine hashes, pass/run/LLM budgets, benchmark return/risk definitions, and comparison baselines before allocation. Benchmark reports should separate software completion and deterministic/admission quality from strategy profitability, and retain all negatives. Reproducibility must compare identical order/fill sequence, selected parameters, exact data hashes, costs and reconciled equity, not only aggregate TE or P&L. A separate actual native replay of the recorded SMA chain needs another approved envelope; it is not consumed from the independent final reserve. A separate future PriceChannel iteration (second family) requires a new preregistered adaptive protocol rather than changing the existing scarcity policy retroactively. Native MTF/Pair remains a separate diagnostic, not a dependency of basic research. Production final/PA remain closed until independent trusted data and ACCEPT requirements; paper acceptance after required observed duration.

## Regression checkpoint

Initial local whole-suite: 782 tests, 776 pass/6 skip/0 fail. Initial hosted Windows detected a cold-start preflight failure in PowerShell under CI parallel load; 5 owned-service tests failed before operation (run 48345428110). Commit 4aae945 replaces that bounded process/port inspection with trusted Python Win32 Toolhelp and exclusive IPv4/IPv6 binds; no reduction in ownership, pin, quota or deadline requirements. Added an incumbent same-image/free-port rejection fixture. Focused final Windows run: 26/26. Final cross-platform CI is recorded separately. Final local run after the fix: 783 total, 777 pass/6 skip/0 fail; build, typecheck, compile and smoke successful. Native pilot itself ran the earlier successfully verified runtime (dist JS digest 7557c0ae26a34591c0cf51a5b8267f3ee3e00fa3dd0ee2906c1dfd421563f7b4); the host preflight portability fix happened only after its completion.

Prepared replay profile native-replay-01: 77 source files, 6 dataset pins, identical original checkpoint, fixed SMA sequence SBER/GAZP/LKOH. Separate private pre-dispatch sequence guard tested for wrong ticker/model, extra ordinal and missing identity. No new deadline, native run, or charge before explicit authorization.

## Latest cross-platform regression snapshot

[CI 48347527451](https://github.com/delilar/TradingAgents-RU/actions/runs/48347527451), source 978887e. Windows local 777 pass/6 skip/0 fail; Windows hosted 775/8/0 and Linux hosted 756/27/0, both full build/typecheck/lint/compile/smoke success. macOS runner remains queued, so current macOS result is not yet attested. [Machine-readable checkpoint](evidence/arc-native-adaptive-adr0015-regression.json). No platform acceptance is claimed for a pending job. Native fixed-sequence replay profile and proof gate prepared but no second dispatch authorized at this snapshot.
