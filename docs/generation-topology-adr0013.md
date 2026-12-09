# ADR-0013 direction B — native generation topology

## Decision recorded before implementation, 2026-12-09

OSENGINE-1.0 stage 10 requires a generated robot to complete verification in the local catalog. The current generated historical adapter binds one Simple tab. Prior observations and their archived native workflows are described in [topology v2](osengine-generation-topology-v2.md).

The local native MCP implementation enumerates named Simple, Screener, Index, Cluster, Pair, Polygon and News sources in Tester. Optimizer enumerates and configures Simple and Screener tabs only. Its list silently omits other kinds. Configuring two named connectors does not certify scheduling, synchronized signals, order reconciliation, common risk accounting or atomic pair execution. A returned setter result alone cannot establish which bindings survived the second write.

This increment will probe a fixed historical-only robot on two named Simple tabs against offline synthetic instruments, read every tab back after all writes, and store all attempts in a new isolated workspace. It will test multi-instrument and multi-timeframe binding separately. Any unsupported kinds, incomplete evidence or changed robot identity fail closed. Shared-capital execution and promotion remain gated on exact native evidence. No final holdout, primary archive or paper worker is involved.

## Native observations and supported scope

OsEngine MCP 2.0.2.0 ran from a newly created workspace clone, with its own Engine, Custom, Data, random API credential and loopback allowlist on port 16647. The probe selected only IsTester and IsOsOptimizer, with invented instruments FIXA/FIXB and January–February 2001 synthetic candles. The native DLL SHA-256 is `a40488f28e9fe5fa25323e962a23cd0ed69e7c23a49a487ef2cfde4bd96f0145`. No experiments or artifacts were inserted into SQLite. The dedicated process was stopped after verifying an empty bot list.

[The shared historical binder](../src/integrations/osengine/generation-native-tabs.ts) now verifies each single Simple tab used by the existing Tester and Optimizer after all setters have run. Its TEST_ONLY request binds the two named Simple tabs of [the fixed robot](../native/osengine/tests/TA_TestOnlyTwin.cs). It checks historical mode before each write, refuses ambiguous names and verifies securities, periods and Tester portfolio/settings by fresh reads. The [dedicated binding command](../scripts/probe-generation-native-tabs.mjs) additionally checks the fixture and native DLL digests, the dedicated process identity and the active synthetic dataset. For an already provisioned instance run `node scripts/probe-generation-native-tabs.mjs IsOsOptimizer multi_timeframe` or `node scripts/probe-generation-native-tabs.mjs IsTester multi_tab ta_testonly_tester` from the repository. The Tester form requires this named fixture to be the only robot. Other strategies continue to use the reviewed single-tab generation workflow.

| Synthetic case | Actual outcome |
| --- | --- |
| FIXA/FIXB, Min30, common GodMode portfolio, capital 10,000 | Each instrument had 15 completed positions and one still open. All 62 fills matched on the two runs by native time, side, instrument, price and quantity. |
| FIXA, Min30 execution plus Hour1 signal | 15 completed positions, one open, 31 fills on the execution tab only. Just 16 of 31 sorted fill rows matched on repeat. For example the first sell moved from 03:30 to 04:00 on January 2. Deterministic native higher-timeframe execution remains **unverified**. |
| Same primary bars and a declining secondary instrument, then declining secondary timeframe | Zero orders and zero fills for each. These intentionally counterfactual streams test the second signal's effect. |
| Same two-instrument candles with capital 4,000 | The fixture's 5% combined entry-notional cap blocked both buys. Zero orders/fills. This covers a pre-entry joint notional check, not a general shared risk ledger or a hard post-fill price cap. |
| Two sequential optimizer grids, two values each, synthetic 35-day data | Each topology returned both frozen parameter values in each of two non-overlapping phases, four rows per topology. The common adapter repeated both grids. Per-instrument optimizer fills were not exported. No selection/admission was performed. |
| Native EnginePair tab | Tester created and reread FIXA/FIXB with both trade regimes Off. Optimizer loaded EnginePair, returned zero configurable tabs, and refused its named Pair tab. Pair/short execution and optimization remain disabled. |

The first connection received HTTP 400 for the literal IPv4 hostname; the dedicated listener accepted localhost. The initial seven-day optimizer run returned no phases and explicitly refused startup. Its raw response was preserved. The retry used a separate 35-day synthetic dataset; the original inputs remain available. All fills are historical simulator output. Reconstructed cash after fees excludes the market value of terminal open positions. Equal portfolio names, native statistics and matching total counts do not establish portfolio equity, exchange-clock timing, full risk coverage or atomic execution.

The [machine-readable audit](evidence/generation-native-tabs-adr0013.json) includes the separate results and SHA-256 digests. Raw calls, reports, fixture generators, focused test output, refused attempts, completed states and the offline audit script remain in the isolated workspace `work/arc/arc-runtime-adr0013/topology`. The adapter build passed and all 24 focused tests passed with no skips. GENERATION-TOPOLOGY-01 remains **PARTIAL**.

## Independent review follow-up

Single-tab Tester and Optimizer now independently fetch the current robot class before binding and again before start. Tester also requires its exact robot ID, an exclusive robot list and exactly one source in the final report. The dedicated binding command verifies the bytes of all three candle files in the selected set against the audit manifest and rejects unrecognized files or links. Both isolated native fixture directories matched their recorded hashes after shutdown. A focused build and 26 regression tests passed with zero skips, including robot replacement, unloaded optimizer strategy, an extra reported source and altered/missing candles. These final readback guards were tested without restarting the native simulator. Test output: `work/arc/arc-runtime-adr0013/topology/focused-review-tests.txt`.

