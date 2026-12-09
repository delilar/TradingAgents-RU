# Versioned execution-cost sensitivity

`execution-model.ts` reuses `quant-foundation.executionCost`. It preserves native executions and provides an explicitly separate fixed-fill sensitivity result. It does not rerun signals, stops, position sizing or liquidity. Consequently it cannot substitute for a strategy rerun where those paths depend on changed fills.

## Why native base and slip stress can match

The pinned OsEngine `TesterServer.CheckOrdersInCandleTest` Market branch waits for a later candle, then passes that candle's Open to `ExecuteOnBoardOrder` with slippage **0**. Configuring `SlippageToSimpleOrder` therefore does not change ordinary candle-mode Market fills. In contrast, the Limit branch passes configured simple slippage; `ExecuteOnBoardOrder` applies `Security.PriceStep * steps` adversely for Buy/Sell. Its final adjustment can exceed a limit price. Legacy `researchRobot` profiles fix ordinary order type to Market. The reviewed sized template v3 instead submits bounded Limit entries and audited Market exits in Tester only. Both routes still need actual order/fill evidence: native readback of a nonzero slippage setting alone does not demonstrate economic stress.

These are source and actual runtime findings, not deductions from identical aggregate PnL alone. Primary implementation locations in the pinned native source are `Market/Servers/Tester/TesterServer.cs` methods `CheckOrdersInCandleTest` and `ExecuteOnBoardOrder` (approximately lines1632вЂ“1870 and2774вЂ“2837). Tick/depth, stop/profit, partial-fill and FiftyFifty semantics are outside this model's verified scope.

## Native synthetic verification

`work/arc/cost-native-investigation/CostHarness.csproj` and `Program.cs` invoke the actual pinned DLL's private `CheckOrdersInCandleTest` using an uninitialized TesterServer and explicitly initialized in-memory securities, active orders and virtual portfolio. No server constructor, worker thread, UI, MCP connection, network or historical market data is used. It runs in a separate process and does not touch the live16502 instance or Experiment Database.

All14 TEST_ONLY synthetic cases passed:

- Market Buy/Sell at configured0/1/3 steps filled exactly at the synthetic next candle Open100.
- Market Buy/Sell on their creation candle remained unfilled.
- Limit Buy/Sell at configured0/1/3 steps filled at100 plus/minus0/.01/.03. Adverse nonzero fills violated a100 limit, confirming that final native slippage is not capped to the limit.

Raw expected/actual executions, order and trade references, timestamps and classifications are saved in `native-synthetic-results.json`. The DLL SHA256 is `4201ca7b6cfe21afc627b11562ca70c3997f32bca1b4ada381f0ec6a95f9bc6c`. Verification applies only to that pinned engine. Synthetic records are never market experiments.

The additive orders/signals export build `686ae932afbd9d0c79e1777074e240098a6fab9c0716adfde2ab3aba6731f602` was independently run through the same14 actual-method cases. All passed. Its source, build and result are preserved separately in `work/arc/cost-native-investigation/engine-686ae932`; the earlier proof was retained. Both exact hashes are explicitly allowlisted. Other builds must be verified before inclusion.

## Conservative adjustment contract

`repriceExecution` requires matched signal/order/MyTrade identifiers, timezone-bearing timestamps, shares verified from native lot metadata, actual matched native candle price/time, tick size, monetary conversion, native baseline proof and the verified DLL hash. Merely specifying desired slippage in a request does not establish a baseline.

For Market candle executions the verified native baseline is zero; for Limit the exact configured baseline must additionally match actual native price against the unslipped reference. A mismatched price, unknown reference, unknown fee, different engine or unsupported evidence is kept explicit. Signal must precede order and order must precede execution. Caller matching must derive those facts from archived observations and native order evidence; metadata must never be invented from the user request. Older exports lacking order timestamps/types cannot by themselves satisfy the matching contract.

The model reconstructs the native baseline price and checks it against the actual fill. Desired steps cannot improve on the baseline. Adverse price delta is then **target minus verified native baseline**, rather than a second full slippage charge. Both native and target price remain in the result. A native or stressed limit-price violation is unsupported; the model refuses it rather than inventing a fill or optimistically clipping the price.

Target commission replaces native commission. Net-PnL adjustment subtracts only incremental slippage cost plus incremental commission. A native fee may be an actual per-fill observation or an explicitly derived engine-model allocation whose total has already reconciled to native aggregate fees. Unknown fees produce PRICE_ONLY with net adjustment null. An already-adjusted record is rejected, duplicate trade IDs throw, and aggregate results remain unavailable if any fill is incomplete.

Model version is `conservative-native-delta-v1`. Downstream reports should preserve the native result beside this modeled sensitivity and carry its fixed-fill limitation. Paper's bps-price simulation and allocation's already-slipped fill replay remain separate: do not apply full new costs to them without verified baseline evidence. No shared implementation or acceptance threshold is changed by this module.

## ARC comparison composition

`arc-cost-sizing.ts` builds a preregistered pool of N distinct sizing policies, where N is 2–6, crossed with two cost cells: native0 and conservative3steps. All source, dataset, period, parameters, capital, commission and common `sizing_limits` are frozen in the pool identity. Only the runtime sizing model changes between physical runs; the reviewed template v3 signal source remains identical. This creates N existing ARC backtest jobs plus N declared deterministic repricings: 2N tasks and 2N analysis cells, with N native passes. It neither creates a second queue/DB nor labels repricing as another native backtest.

The immutable pool hash, versioned sizing policy, versioned execution model and cost targets enter each existing plan's execution identity. `costSizingExecutor` wraps an injected existing ARC executor; `attachCostSizingFindings` supports deterministic recovery from an already archived completed run without executing native code again. Reattaching the same comparison is idempotent. Runtime budgets, pause and recovery remain the existing Campaign Manager's responsibility. The workflow report must retain the declared N-analysis-task budget and actual usage in addition to native pass accounting. The current six-mode pilot is preregistered for six physical runs, six deterministic repricings and 12 cells/tasks. These counts describe the frozen workload; successful execution and evidence reconciliation of all six modes must be established by the separate pilot report.

Analysis requires native inventory/commission normalization, archived common identities, submitted-order coverage including zero-fill orders, all actual Buy orders matched to full causal `calculatePositionSizing` inputs, and exact matching of every actual fill to cost inputs. Frozen runtime limits and pre-decision cash/equity must reconcile against the actual prior-fill ledger; signal, order and trade references must agree with the saved native entry/exit audits. Quantity mismatch or missing sizing inputs produces NOT_APPLICABLE rather than a volume claim. Both synthetic tests and this comparison are infrastructure/development checks. No comparison result is promoted to ACCEPT. The conservative cell preserves the native physical trajectory and cannot establish how3steps would have changed strategy decisions or order sizes.

## Explicit fixed-fill liquidity friction

The strict price model `conservative-native-delta-v1` remains unchanged and continues refusing stressed Limit prices outside their caps. The separate `conservative-fixed-fill-friction-v1` wrapper permits an explicitly modeled cost sensitivity when a legitimate native fill is already at its limit. It first verifies the actual native baseline using the strict model. If an adverse price would violate a valid limit, it preserves the actual native fill price and replaces commission at that same actual notional, then charges a separate modeled liquidity friction of `(target steps - verified native steps) * tick * verified monetary quantity`. It never describes that charge as native slippage or an actual historic fee.

For example,10shares bought at their100 limit, zero verified native slippage and a3step target with a.01 tick retain price100 and their actual-notional commission. The separate charge is.30. A baseline already containing2steps and a5step target also adds only3steps of friction. Where a legal adverse price exists, the wrapper uses the strict price sensitivity and adds zero extra friction. Unknown baseline, unknown fees, an impossible native fill, duplicate executions or already-adjusted input still block the analysis.

Every wrapper result is marked `calibrated:false`, `permits_accept:false`; friction rows carry `MODELLED_FIXED_FILL_LIQUIDITY_FRICTION_NOT_NATIVE_SLIPPAGE`. This is a declared research assumption about fixed observed fills, not calibrated liquidity estimation or proof of historical executability. Corrected reporting must show native commissions, replacement modeled commissions, adverse price costs and liquidity-friction charges separately, with only their increments affecting net PnL. It cannot grant ACCEPT. ARC's conservative3 cell pins this distinct version in its pool hash; its native0 cell retains strict baseline analysis.
