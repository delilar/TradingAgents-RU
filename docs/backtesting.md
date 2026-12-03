# Reproducible SMA backtesting

`backtest_strategy` is a deterministic compute tool over a **whole recorded daily `price_history` result**. It reads no network, uses no LLM to calculate trades, and places no orders. It supports one share, ETF/fund, or a hypothetical index price series. Bonds, futures, FX, leverage and shorts are excluded.

Example arguments (replace `e7` with an actual history result):

```json
{
  "series": { "ref": "e7" },
  "instrument_type": "share",
  "strategy": { "fast": 20, "slow": 50 },
  "initial_cash": 100000,
  "lot_size": 10,
  "commission_bps": 5,
  "slippage_bps": 10,
  "split_date": "2025-01-09",
  "liquidate_final": false
}
```

The first out-of-sample date must be exactly present in the source history. Supply at least `slow + 2` sessions before it and at least two sessions on/after it. Opens and closes must be complete, strictly positive and finite, with sorted, unique ISO session dates. Missing observations are rejected, never silently removed. Supply the real lot size and costs; one basis point is 0.01%. Compatible price bases are `as traded`, `adjusted`, `split_adjusted` and `split_dividend_adjusted`. Equity unit and currency consistency must be established by the data provider before this single-series computation.

The strategy holds affordable whole lots when the fast SMA exceeds the slow SMA; otherwise it holds cash. A signal at completed close t acts at the **next observed session's open**, never at close t. A session gap is not a claim that an order could have filled during the gap. Commission is charged on the slipped trade notional; slippage moves buys higher and sells lower. Both are charged on each executed side. The simulator does not fill extra partial lots with residual cash while already invested.

Training and out-of-sample segments start independently with the specified capital and no position. OOS indicators use prior history solely for warmup; OOS prices never fit or choose parameters. Training starts after `slow` observations of warmup. The fixed parameters are supplied once: there is no optimizer, parameter search, walk-forward refitting or guarantee that the user did not previously select them using future data.

Each segment includes a buy-and-hold benchmark entering at its first evaluated open, under identical costs, capital, lot size and terminal policy. Without terminal liquidation, open positions are marked at the final close and retain exposure; no fictitious exit fee is deducted. With `liquidate_final: true`, a predeclared market-on-close exit is assumed, with adverse slippage and commission. This is an explicit modeling assumption, not a market fill guarantee.

Full results retain execution dates and signal dates, quantities and prices, commissions, slippage, dated cash/equity/holdings, realized and unrealized P&L, closed-trade counts, total return and peak-to-trough drawdown. No annualized return, Sharpe or confidence interval is fabricated from a short sample. Index simulation is mathematical, since an index itself is not directly tradable.

This initial model excludes volume-dependent liquidity, taxes, financing, deposit interest and separate dividend cashflows. Adjusted prices can imply synthetic reinvestment; as-traded price returns omit distributions. Historical revisions and adjustment timestamps are not independently validated as point-in-time data. Comparing raw futures points or bond percentage prices to equity returns is refused. A profitable historical result is not evidence of future profitability.
