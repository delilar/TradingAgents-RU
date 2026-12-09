# ARC Strategy Generation Expansion

The reviewed generator supports the existing immutable `sma_cross` and `price_channel` templates, and adds `ema_cross`, `rsi_mean_reversion`, `bollinger_bands`, `macd_momentum` and `donchian_breakout`. The existing two template bytes and identities remain unchanged.

A generation request may include a strict `declaration` whose signal matches `model`. Optional `filters` are `adx_trend` and `volume`; `atr_stop` adds an ATR exit. Numeric thresholds are bounded, filters cannot repeat, and the only permitted topology is `single_tab`. Unrecognized keys, C# text, and unsupported topology are rejected. Declaration identity includes the canonical parsed configuration and template version 2; hypothesis prose never becomes executable source. Both compilation and exact-source review are required before registration.

Example request:

```json
{
  "hypothesis": "Test whether completed-bar EMA trend signals improve after excluding low-volume sideways periods",
  "model": "ema_cross",
  "declaration": { "signal": "ema_cross", "filters": ["adx_trend", "volume"], "atr_stop": true },
  "compile": true,
  "register": false
}
```

All entries are long-only and historical-only. Orders are submitted after a completed candle. EMA uses first-close seeding; RSI, ATR and ADX use Wilder smoothing; MACD signal length is 9; Bollinger uses population deviation and 2 standard deviations; RSI entry/exit levels are 30/50. Donchian excludes the current candle from channel boundaries. ATR exit uses the current completed ATR and actual position entry price. The TypeScript signal oracle uses signal-close reference price rather than execution price and is a causality/unit oracle, not an execution simulator. Native tester results remain authoritative for fills. Volume filter requires volume. Parameters exposed to the existing two-axis optimizer are `fast period` and `slow period`. Constants and filter combinations create separate immutable robot identities, rather than hidden optimizer dimensions. Position sizing remains fixed one contract here and must be controlled/replayed by the quantitative sizing layer.

## Engine capabilities

The pinned OsEngine source has multi-tab robots, for example `Robots/MarketMaker/PairTraderSimple.cs` using `TabsSimple[1]`. `Robots/Engines/EnginePair.cs` creates `BotTabType.Pair`. However `Robots/BotFactory.cs:718` explicitly excludes robots with `TabsPair.Count > 0` from optimizer eligibility. The existing TradingAgents tester adapter configures one instrument and timeframe. Therefore multi-tab, multi-timeframe and pair generation are capability-gated as unsupported in this adapter. Supporting them requires separate synchronized datasets, deterministic cross-tab event ordering, per-leg costs, portfolio margin and a compatible optimization path. Their mere presence in native OsEngine is insufficient for claiming end-to-end support.

## Verification

The expansion tests check signal-prefix invariance with ADX, volume and ATR, all five model input routes and exact-source checks, rejection of arbitrary code/topology/duplicate filters, absent volume, and expected signals on a reproducible oscillating/spike fixture. Existing generation tests preserve legacy behavior. All five combined-filter/ATR C# classes were compiled together against the actual pinned OsEngine DLL with .NET SDK 10.0.404, zero warnings and errors; no robots were registered and no terminal state was changed.
