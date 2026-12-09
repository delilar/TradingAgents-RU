# ARC: execution costs, position sizing and equity — 2026-12-06

## Scope and preserved baseline

This checkpoint extends the existing ARC, historical tester, generation, equity and SQLite implementations. It creates no second campaign database, portfolio ledger or execution queue. The starting state was 405 passing tests, six manual skips and 83 archived experiments. The local checkpoint contains the tracked patch, untracked sources, original native export source and a consistent SQLite backup in `work/arc/checkpoint-cost-sizing`.

Original experiment rows, artifact bodies/hashes and dataset associations are compared against that backup. Historical results are not rewritten. Synthetic financial fixtures and native synthetic execution probes remain outside the market experiment archive.

## Implementation

1. **Execution costs.** A reflection harness calls the pinned native candle execution implementation without constructing a live trading engine. Fourteen deterministic cases cover Buy/Sell Market and Limit orders at zero, one and three steps and same-bar Market nonexecution. Market orders use the next candle open and ignore the configured simple-order slippage in this tested mode. Limit orders apply tick steps and can exceed the original limit. These findings apply to the pinned Candle/Intersection path, not every OsEngine execution mode.
2. **Conservative sensitivity.** `conservative-native-delta-v1` verifies actual signal/order/fill/candle links before applying incremental adverse price costs. `conservative-fixed-fill-friction-v1` preserves a capped fill price when a further adverse price would break a valid limit and charges a separate, uncalibrated liquidity-friction assumption. Replacement commissions replace the native fee; baseline costs are not charged twice. Native and modeled results stay separate. Repricing does not rerun signals, stop execution, sizing, queue priority or fill probability.
3. **Sizing.** The existing generation pipeline now supports the reviewed historical v3 sizing template: fixed shares, fixed notional, capital fraction, stop-distance risk, ATR risk and volatility normalization. It enforces cash, commission, native/exchange lot conversion, position/exposure caps and historical-volume participation. Bounded Limit entries replace the entry constant only in explicitly enabled generated templates. Legacy templates and identities remain supported. Audit records preserve the full sizing context and entry/exit references. Actual native submitted quantities and MyTrades are independently checked against the TypeScript calculator and prior-fill cash ledger. Proven cancelled zero-fill requests are counted separately and never become executions or profitable trades. Partial or unknown executions remain unavailable.
4. **Equity.** The existing marked ledger now exposes cash, holdings/basis, realized/unrealized PnL and fees. Tests cover scale-in/out, partial closes, open terminal positions, missing marks and future fills. Native order exports include cancelled requests and actual executed quantities. Terminal attribution reuses the same strict zero-execution proof as the execution normalizer. Explaining a noncausal native terminal price never changes primary equity or turns `native_reconciled` true.
5. **ARC.** `comparison-plan` preregisters an immutable pool, dataset/source/engine identities, all policy limits and native/repricing budgets before execution. `comparison-run` reuses the durable single-engine queue, reservation ledger, recovery and experiment archive. Generic commands cannot bypass its controller. Research Director receives these tools only when both are available. Fingerprints include execution version, slippage and sizing rules.

The native source patch only adds reporting fields. The separate native DLL is pinned to SHA256 `686ae932afbd9d0c79e1777074e240098a6fab9c0716adfde2ab3aba6731f602`; original running builds were not overwritten. The reviewed generated class is `TA_Gen_f9dc4d9ed2acdb51`, source SHA256 `93aaccd4cccb1095e036fd1202f65004a8d60da61265dcb08492873100704e0b`.

## Preregistered historical pilot

SBER/TQBR, 250 Day candles from 2023-01-09 to 2023-12-29, source MoexDataServer, candle SHA256 `56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc`. All six variants use identical SMA5/15 signal code, 100000 RUB initial capital, 0.05% commissions, native zero-step execution, exchange lot 10, max position 30000 RUB, aggregate exposure 50000 RUB and volume participation 0.001. The stress target is three ticks. Fixed-volume target is 100 shares; fixed-notional target is 10000 RUB; capital fraction is 10%; stop risk is 1% with a 5 RUB distance; ATR is 14 bars / 2 ATR / 1% risk; volatility target is 12% annualized with 20 bars, 252 periods/year and 20% capital fraction.

The first attempt failed before tester initialization because the isolated setup copied candles without public OsData `Settings.txt`. Its failed archive is preserved. Byte-pinned Off metadata was copied after an authenticated empty/idle check. A one-use recovery authorization recorded zero native passes and reused the outstanding pass reservation. The parent campaign's one-hour wallclock budget had expired during the usage interruption; it was left `BUDGET_EXHAUSTED`. A separately preregistered continuation covers only the other five never-executed variants. The first completed variant is reused in combined append-only analysis, not backtested again. There are six planned native passes and six deterministic repricings, yielding twelve analysis cells; the failed packaging attempt consumes zero native passes.

This is development research on previously observed history, not a sealed final sample or evidence of a market edge. Risk-stop/ATR distances determine entry size and do not install protective stop orders. Native bar-start signal timestamps do not certify exchange calendar availability. Corporate adjustments/dividends and full historical calendar coverage remain unverified.

## Results

All six sizing variants completed one physical pass each; all twelve analysis cells are COMPUTED. Across them, 83 entry requests comprise 60 filled requests and 23 fully proven zero-fill cancellations. There are 114 MyTrades, 54 closed positions and six open terminal positions. Requested quantities recompute exactly under the declared sizing policy; actual filled quantities match submitted quantities for the filled requests. Cash/holdings accounting identities hold in all six variants.

| Sizing policy            | Filled shares per entry | Realized PnL RUB | Unrealized PnL RUB | Causal MtM net RUB | Additional modeled stress cost RUB |
| ------------------------ | ----------------------: | ---------------: | -----------------: | -----------------: | ---------------------------------: |
| Fixed 100 shares         |                     100 |          7389.02 |             568.00 |            7957.02 |                              56.99 |
| Fixed 10000 RUB          |                   30–60 |          3544.20 |             170.40 |            3714.60 |                              21.90 |
| 10% capital              |                   30–60 |          3625.44 |             170.40 |            3795.84 |                              23.10 |
| 1% risk / 5 RUB distance |                 100–180 |         11823.64 |             624.80 |           12448.44 |                              71.69 |
| ATR14 / 2 ATR / 1% risk  |                  70–150 |          8408.44 |             397.60 |            8806.04 |                              60.29 |
| 12% volatility target    |                   30–70 |          3867.12 |             170.40 |            4037.52 |                              27.90 |

These PnL numbers describe one development trajectory, not recommendations or independently validated strategy performance. The stress cost includes both legal adverse-price increments and separately reported capped-fill friction, with incremental replacement fees. For fixed100, the 56.9925 RUB adjustment comprises 39 RUB adverse price cost, 18 RUB modeled friction and -0.0075 RUB commission change. It is deducted once from causal MtM net; it is never silently inserted into native commissions.

All six native terminal net results differ from causal MtM because OsEngine uses the incomplete 2023-12-29 candle close (270.82 RUB) instead of the last causally completed 2023-12-28 close (271.74 RUB). The full residual is explained by open quantity times -0.92 RUB; for fixed100 it is -92 RUB. `native_reconciled=false` remains explicit in every case. Provisional marked drawdowns range from 1.002% to 3.068%; confirmed drawdown remains null pending calendar/corporate-action coverage. No ACCEPT was created.

The archive now contains 90 experiments: 57 completed and 13 failed backtests, eight completed and three failed optimizations, and nine validations. The seven appended records are six successful native tests and the preserved pre-start failure. All original 83 experiment rows, 460 artifact bodies/hashes and 70 dataset associations are unchanged.

Machine-readable evidence is in `work/arc/pilot-cost-sizing-combined-report.json`, also stored as append-only SQLite workflow `workflow_95e5dacf0def4535bba1c491513bde61`. It links parent `arc_1dc0318e9fd0429ba49b0e3e176b78e1` and completed continuation `arc_40f6563cf65046879f9d56571b01486a`, preserving the original failed/expired states. The parent’s old assessment is not rewritten; the combined report records the later cancelled-order and terminal-attribution evidence revision.

## Verification

Final build and typecheck passed. The complete regression with two concurrent test files passed **455 tests**, with **six manual skips** and zero failures (461 total). A default highly parallel run during native execution had two local HTTP/readiness failures; the final full run used bounded concurrency and passed without changing application behavior. Earlier restricted-network failures were environmental and their logs are retained. No test was removed or validation threshold weakened.

Native synthetic probes passed all fourteen cases on the new pinned DLL, independently of real market tests. The registered sizing C# compiled in the isolated .NET10 build. Archive preservation is verified by `work/arc/audit-cost-sizing-archive.mjs`; all checks passed. Research Director's built-in catalog was regenerated and verified. Real broker operations were not performed.

## Remaining original ARC requirements

- Certified trading calendar, corporate actions/dividends and complete instrument/volume-unit provenance; distinguish provisional daily drawdown from confirmed risk metrics.
- A separate independent-final execution/admission gate with sealed holdout authorization, exposure/trial accounting and false-ACCEPT calibration. January–April 2026 is already observed.
- Full request interpretation and memory-driven hypothesis generation with transactional LLM token/API accounting, plus in-flight CPU/RAM/deadline admission and cancellation.
- Broader safe synchronized multi-tab/MTF support; pair support only where the engine correctly supports it. Never execute arbitrary generated C#.
- Automatic dependency resolution for independently validated candidates and deferred PA-REAL-01 allocation/common-capital portfolio replay; no ACCEPT is fabricated to unblock development.
- Multi-day TEST_ONLY public-stream paper operation with interruption/restart evidence. Historical engine checks are not a substitute for that operational trial.

The next development step is the independent-final ARC gate and trial/exposure integration. The execution/sizing checkpoint can be technically accepted independently of strategy profitability; full ARC acceptance remains open.
