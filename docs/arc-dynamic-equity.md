# Dynamic quantity and equity reconciliation

The independent ledger remains `markToMarket` in `quant-foundation.ts`. Native normalization in `native-equity.ts` supplies observed executions to that ledger; it does not create aggregate-position fills or a second equity engine.

## Units and inventory

In the pinned OsEngine source, `Position.MaxVolume` sums `OpenOrders.VolumeExecute`. Despite its name, this is cumulative executed opening volume, **not peak simultaneous inventory**. `Position.OpenVolume` subtracts executed closing orders from executed opening orders. A position that buys 4, sells 3, buys 2 and sells 1 has cumulative opening volume 6, peak inventory 4 and remaining inventory 2. Those values must not be interchanged.

`normalizeNativeExecutions` verifies complete position coverage, unique position identities, chronological nonnegative inventory, cumulative entries, remaining inventory, lot and monetary multipliers. It exports `position_inventories` with cumulative entries/exits and peak inventory. Filled volume comes from MyTrades. Desired order size is not evidence that an order filled. Empty unfilled positions do not count as closed trades.

## Money and accounting

Opening purchases add price-only weighted cost basis. Entry fees are immediately expensed in realized PnL. A partial exit realizes the difference between its execution price and the current weighted average basis, reduces the remaining basis proportionally, and expenses its own fee. Additional entries change the weighted basis of the remaining position.

For every complete marked observation:

```
equity = cash + sum(actual_remaining_quantity * available_mark)
equity - initial_capital = realized_pnl + unrealized_pnl
```

Holdings, cost basis, cash, market value and fees remain inspectable at every ledger point. Native reconciliation additionally requires agreement with native aggregate PnL and position/global commission observations. A matching final PnL alone cannot conceal a commission discrepancy.

The native percent-commission model is accepted only when executed-turnover commissions reconcile with every native position total. `MyTrade` does not provide an actual per-fill fee. In particular, native `CommissionTotal()` can apply cumulative opening volume to the average closing price after a partial close. If that native aggregate disagrees with observed executed turnover, normalization returns `NOT_APPLICABLE`; it does not redistribute the discrepancy over invented fills or silently change the ledger's fees.

## Causal marks and unsupported values

Marks use Moscow exchange time and become available at the end of the bar. There is no carry-forward substitution for a missing held-instrument mark. Missing marks make affected equity/unrealized values unavailable and prevent a confirmed drawdown. Fills after the last causal observation make terminal realized PnL, unrealized PnL, total fees and net PnL unavailable. Their closed-trade count and Profit Factor are excluded from the causal metric report.

Unnormalized dividends, deposits and other native cash movements return `NOT_APPLICABLE`. Metrics remain provisional while calendar and corporate-action coverage is unverified. `confirmed_drawdown` stays null; this audit cannot assign ACCEPT.

## Reuse and remaining integration

Paper trading retains its virtual cash/share execution journal. Allocation replay retains its common-capital portfolio simulation. They are separate consumers with their own execution assumptions; their results do not replace native MyTrade evidence. The current allocation replay can carry prior closes and reserve an aggregate per-share transaction cost upfront. Those conventions must be audited separately before comparing daily equity or claiming identical fee timing.

The additive native patch `native/osengine/patches/cost-sizing-orders.patch` now exports `positions[].signal_type_open` and `execution_export.orders[]`. Each order preserves `order_ref`, `position_ref`, opening signal/decision reference, open/close leg, requested and actually executed native quantity, order state, type, price, creation time and security/lot conversion metadata. Orders with zero MyTrades remain present, so rejected or cancelled native orders are distinguishable from absent evidence. Missing native creation time or unsupported share metadata stays null.

MyTrade rows alone cannot explain a request that never produced a fill. A sizing decision must link through `Position.SignalTypeOpen` to order references and then to execution IDs; desired quantity must never be treated as an execution. A request rejected before a native order exists still requires the separate sizing-decision journal. Existing execution rows and their IDs retain their previous semantics. The patch changes reporting only; it creates no orders and does not change native fills or commission calculation.

## Verification

`osengine-dynamic-equity.test.mjs` covers scale-in/out, actual partial fills, cumulative-versus-peak volume, weighted basis, multiasset cash/position identities, fee timing, interim daily drawdown, missing terminal marks, future fills and unknown cash movements. It uses clearly synthetic fixtures and does not create market experiments. The existing native-equity suite checks execution provenance, units, commission totals, zero-fill positions and closed-position PnL. Together these suites currently contain 19 passing tests.

The patched native engine builds into the separate `work/arc/cost-sizing-native-build/bin` output with 29 existing warnings and zero errors. The pre-patch source is preserved at `work/arc/checkpoint-cost-sizing/TesterApi.cs`; no original running engine binary was overwritten. Runtime exports were verified through six isolated historical SBER tests:114 MyTrades,60 filled entry requests and23 proven cancelled requests. Cash/position accounting identities hold. Native terminal prices use an incomplete candle and retain `native_reconciled=false`; append-only attribution explains the residual without changing the primary causal marks. See [the final checkpoint report](arc-cost-sizing-report.md).
