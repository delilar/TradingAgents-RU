# Position Sizing Engine v1

`positionSizingSchema` is a strict, versioned configuration. `calculatePositionSizing` reuses the quantitative `positionSize` risk primitive and `executionCost` model. It calculates research order size only; it creates no second portfolio ledger, submits no orders and changes no broker state. Existing allocation replay and paper storage retain ownership of their cash, holdings and execution journals.

Six supported models target **total symbol holdings**, then subtract existing inventory to obtain an incremental long entry. They do not automatically sell an existing excess position:

| Mode                  | Target                                                                                                                      |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| fixed_volume          | Configured share count                                                                                                      |
| fixed_notional        | Configured notional divided by adverse estimated fill price                                                                 |
| capital_percent       | Marked equity times configured capital fraction, divided by adverse estimated fill price                                    |
| risk_stop             | Risk fraction of marked equity divided by stop loss including modeled round-trip commissions, slippage and fixed order fees |
| atr_risk              | The same risk budget, with stop distance equal to ATR times a configured multiple                                           |
| volatility_normalized | Equity capital fraction scaled down by target annual volatility / observed annual volatility, capped at one                 |

ATR v1 is the simple average of true ranges over the final `atr_period` completed bars, including the preceding close. It is explicitly not Wilder smoothing. Volatility uses sample standard deviation of simple close returns and the supplied periods-per-year. Neither zero volatility nor zero ATR implies infinite position capacity. Insufficient, overlapping, future or unclosed bars return UNAVAILABLE. Bar close timestamps must be verified by the caller independently of native bar-start labels.

All models are additionally limited by available cash after adverse-price commission and a fixed order fee, remaining symbol position value, remaining aggregate exposure and observed share volume times maximum participation. Null required account, cost, lot or liquidity values return UNAVAILABLE; actual observed zero cash or zero volume returns NO_ORDER. Account figures, quotes and observed volume must be contemporaneous with `decision_at`. The calculator does not infer a trading calendar or fabricate missing observations. Historical volume is a participation proxy, not a queue-depth execution guarantee. Stop distance limits modeled loss; a stop cannot guarantee that realized gap loss remains within budget.

The order quantum is LCM(native shares per contract, exchange lot shares). The rounded share quantity is thus exactly convertible into both integer native contracts and exchange lots. For a native tester lot of 1 and a MOEX exchange lot of 10, an allowed 20-share entry submits 20 native contracts and represents two exchange lots. Tester metadata must never overwrite actual exchange-lot provenance. Capital, cash, exposure and fees must use the same verified account currency. The current module covers long stock entries with no leverage and nonnegative existing share inventory.

The output records all limiting share budgets, cash debit, estimated fill price, commission, lot conversion, causal risk inputs and resulting target inventory. Risk-based sizing includes the whole remaining symbol position under the configured stop distance, and conservatively budgets round-trip modeled costs. It cannot retroactively repair risk already present in an existing position. The reviewed native exit closes actual `position.OpenVolume` rather than recomputing an entry size.

## Reviewed native integration

`generationInput.enable_position_sizing: true` selects the reviewed template version 3 for `sma_cross` or `price_channel`. It produces a new source identity; legacy fixed-volume templates and their archived identities remain intact. The sized template is implemented in `sizing-template.ts`, compiled through the existing isolated compiler, exact-source checked and registered through the existing generation registry.

The SMA instance `gen_f9dc4d9ed2acdb51` / `TA_Gen_f9dc4d9ed2acdb51` is compiled and registered, with `position_sizing_enabled: true`, `template_version: 3` and source SHA256 `93aaccd4cccb1095e036fd1202f65004a8d60da61265dcb08492873100704e0b`. These facts establish the available implementation, not successful execution of every sizing mode. Actual pilot outcomes are reported separately.

The same reviewed signal source exposes all six sizing modes through bounded runtime parameters. `sizingPolicySchema` holds `schema_version: 1`, the chosen model and common limits; `sizingNativeParameters` translates it to native parameter names. Source and signal logic remain identical while the policy varies. The retained legacy `Volume` parameter is not authoritative for this template: submitted quantity comes from the sizing decision and actual executions must be checked against it.

The native template:

- Runs only when `StartProgram.IsTester`; live and optimizer modes cannot submit entries through this template.
- Requires `OnlyLong`, a valid native portfolio/security, positive verified cash and compatible tick/lot metadata. It submits entries only while flat.
- Uses closed risk bars whose explicit ends do not exceed the decision timestamp. ATR and volatility formulas follow the versioned calculator above.
- Calculates the six-mode target with decimal cap/rounding, fee affordability, position/exposure limits, observed-volume participation and the common native/exchange lot multiple. Native fixed order fees are currently restricted to zero.
- Submits the calculated quantity through `BuyAtLimit(shares / nativeLot, capPrice, signal)`, where the cap derives from the verified reference close plus declared sizing-price steps. The ARC comparison pins native execution slippage to zero and applies its separate conservative cost model after execution.
- Saves `Sizing audit JSON` containing the full calculator input, risk-bar observations, reference/cap price, shares, native contracts, position number and a `sizing:N` decision reference. A calculated zero-size decision is not reported as an executed order.
- Records exits using `CloseSizedPosition`: the decision has an `exit:...` reference and timestamp, then `CloseAtMarket` closes the actual open native volume. Exit orders/fills remain separate from entry sizing.

Risk-stop and ATR-risk modes use an assumed stop distance to determine size. They do not add protective stop orders to the underlying SMA/channel signal strategy. Actual exits remain the strategy's signal exits, so a quantity based on an assumed stop does not prove that the realized risk budget was respected.

## ARC evidence and acceptance

`cost-sizing-evidence.ts` loads immutable request, provenance, native report and market-observation artifacts. Entry decisions are linked through position number and the native signal reference; exit audits provide the corresponding exit signal. The additive native report preserves submitted orders separately from actual MyTrades, including orders with no executions. Requested size must never stand in for executed volume.

`arc-cost-sizing.ts` accepts 2–6 unique preregistered sizing policies. Common `sizing_limits` are part of the pool hash and must exactly match runtime policy limits and audited calculator inputs. Source, dataset, period, parameters, capital and native costs stay fixed. Each policy requires one physical historical run; its native and conservative cost cells share those observed fills only under the explicit fixed-fill sensitivity rule.

Before reporting sizing verification, the analyzer checks actual native/exchange conversion, all submitted Buy orders and their filled quantities against `calculatePositionSizing`. It also reconstructs pre-decision cash from the initial capital and prior actual fills with commissions. For this flat-entry template, audited cash must equal equity and existing inventory/aggregate exposure must be zero. Missing inputs, unexplained cash movements, unfilled or partial Buy orders, or inconsistent volume return an explicit unavailable result. Such evidence gaps do not become zero costs or successful sizing claims.

The current pilot is preregistered for six physical runs and six additional deterministic repricings: 12 analysis cells/tasks with a six-native-pass budget. This is the declared workload, not a claim that all six policies have already executed or passed their evidence checks. Compilation, registration, calculator tests, actual native execution and quantitative strategy validation are separate milestones. No sizing comparison grants ACCEPT or live-trading access.

## Verification

Deterministic synthetic tests cover six-mode calculations, ATR/volatility, native/exchange conversion, cash and fee affordability, exposure limits, existing inventory, stop-cost assumptions, causal bars and invalid/missing inputs. Comparison tests cover six-policy budgeting, duplicate policies, frozen limits, actual quantity matching, cash-ledger mismatches and recovery without repeated execution. Native execution-method synthetic tests are documented in `arc-execution-cost.md`; they verify execution pricing semantics rather than completion of the six-mode market pilot.

The reviewed source is compiled and registered as described above. Final native market-run counts, reconciliation outcomes and pilot limitations belong to the separate run report; this document does not assert a successful six-mode execution result.
