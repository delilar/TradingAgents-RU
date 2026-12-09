# Native candle execution for ARC development experiments

| Process selection                                       | Reported conditional model         | Frozen DLL SHA-256                                                 |
| ------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------ |
| Both flags absent or zero                               | null                               | Legacy execution is retained on both releases                      |
| `OSENGINE_ARC_CONDITIONAL_V2=1`                         | `osengine-causal-conditional-v2`   | `ca7f9c9b3feeac39fcbb2c814094b36e785739561f609932c0694bfe7d90fe96` |
| `OSENGINE_ARC_CONDITIONAL_V21=1` on the amended release | `osengine-causal-conditional-v2.1` | `a40488f28e9fe5fa25323e962a23cd0ed69e7c23a49a487ef2cfde4bd96f0145` |

Selection is immutable for the process lifetime. V2.1 takes precedence if both flags are set. The new model identity is returned by the native MCP tester configuration and in tester report settings for candle data. Standalone tick/depth modes report null. Both candle modes are isolated research simulations. Plain market-order adverse ticks require the independent `OSENGINE_ARC_CANDLE_MARKET_SLIPPAGE_V1=1` flag.

## Position exit rules

- Arming or changing one leg timestamps the active stop or profit on that position. The first eligible observation has a strictly later candle timestamp. A different leg retains its own eligibility. When a candle closes above a threshold at arming, the next candle still needs an eligible price. A reversal back inside both thresholds produces no trigger unless the next range reaches one.
- Each position observes the new open first. If neither leg activates, the completed range can establish an intrabar crossing. If both thresholds are reached with unknown sequence, the stop wins for that position. The original close path clears both active flags. An actual gap uses the new open. An intrabar crossing uses the first possible price on the tick grid in the direction of the crossing. All intrabar trade timestamps identify the simulated bar. No exact intrabar second is inferred.
- Market exits apply adverse stop ticks after choosing that reference. Resting limits round a requested buy ceiling down or a sell floor up to a valid tick. A fill can improve on the cap at the open. An unmarketable activated limit waits for another candle, even if its activation bar's range straddles the limit. A later open or limit touch can fill it, subject to ordinary native cancellation or specified expiry.
- The tester supplies full native order/trade linkage and position bookkeeping. OHLC does not disclose depth, queue rank, or partial liquidity. Fills use the full active quantity as an assumption. Every successful match trace reports this assumption. An adverse stressed price outside OHLC is retained and flagged as unconfirmed by that candle. Cancellation removes a resting order. Already partially executed active state remains untouched and its remaining size is available for cancellation. Simulation of a new partial fill or a later allocation of its residual is unsupported.
- Full local stop/profit position closes are covered. An unmarked conditional order submitted to the opted-in candle tester is explicitly rejected with `CONDITIONAL_UNSUPPORTED_V2`. Stop entries, conditional adds, iceberg/depth queue execution, persisted arms lacking provenance, real-money trading and native tick/depth validation are outside this implementation. The controlled historical experiment uses one instrument and one timeframe.

## Amendment for ordinary entries and exits

The frozen v2 simulation retained the original ordinary limit matcher. On a cap of 100 with three adverse one-cent ticks, its linked buy traded at 100.03 and its sell at 99.97. Both records are in [the diagnostic](tests/ordinary-limit-v2-diagnostic.json).

V2.1 retains the conditional selection and price functions. The amendment selects an ordinary candle only when it is current in the tester and strictly later than both the creation and callback times. A plain market uses the open. A plain limit first tests whether the open satisfies the selected native Touch, Intersection or alternating rule. If it does not, the completed range may establish a touch or crossing. The fill including ordinary adverse ticks respects the requested cap on the instrument tick grid. A specified lifetime that has elapsed at the next observable candle cancels the order before matching. On daily data, a short lifetime may therefore produce zero fills. GTC and Day retain their native cancellation lifecycle.

## Verification

The [frozen v2 probe](tests/causal-v2-enabled.json) records 54 labelled native cases. The [disabled-mode check](tests/causal-v2-legacy.json) reproduces the old below-range price. The [v2.1 probe](tests/causal-v21-ordinary-and-conditional.json) records 54 ordinary and 54 conditional cases across both sides. It calls the actual native selection and board-matching functions and checks MyTrade price, quantity, timestamp and parent order ID. Additional runs of the amended DLL with the v2 and legacy selections passed the original 54 and one cases respectively. The probes run in-process on synthetic data and do not connect to a broker.

Use PowerShell with the pinned local v1 diagnostic source, .NET 10 SDK, and existing offline NuGet packages. Each output path must be new. The workspace's bundle paths used for these runs follow.

```powershell
$work = (Resolve-Path ../../work).Path
$sdk = Join-Path $work 'osengine-tls-local/dotnet-sdk/dotnet.exe'
$packages = Join-Path $work 'osengine-tls-local/sdk-home/.nuget/packages'
$resources = Join-Path $work 'arc/sber-lot-conditional-v1-followup/bin'
$legacy = Join-Path $work 'arc/sber-lot-conditional-v1/src'
$fresh = Join-Path $work 'arc/reproduce-causal-candle'
./native/osengine/build-causal-conditional-v2.ps1 -LegacySourceRoot $legacy -ResourceSourceBin $resources -DotnetExe $sdk -LocalNugetPackages $packages -OutputRoot "$fresh/v2"
./native/osengine/build-causal-conditional-v21.ps1 -V2SourceRoot "$fresh/v2/src" -ResourceSourceBin $resources -DotnetExe $sdk -LocalNugetPackages $packages -OutputRoot "$fresh/v21"
foreach ($release in 'v2','v21') {
    $bin = "$fresh/$release/bin"
    $sha = (Get-FileHash "$bin/OsEngine.dll").Hash
    ./native/osengine/tests/test-causal-native.ps1 -EngineBin $bin -ExpectedSha256 $sha -Release $release -DotnetExe $sdk -LocalNugetPackages $packages -OutputRoot "$fresh/probe-$release"
}
```

A rebuild has its own DLL identity. Archive that SHA-256 together with the patched source and test results. Use the original pinned DLL when reproducing the exact experimental binary. Setting `OSENGINE_ARC_STOP_PROFIT_TRACE_V1` to an isolated JSONL path captures arms, trigger choices, submissions, matches, waits and venue cancellations. V2.1 additionally reports ordinary fills with creation time, phase, cap, tick size and steps.

The [single-board batch test](tests/causal-v21-batch.json) passes five orders through the native worker. Its two checks of the same candle emitted three fills in total, including an ordinary market, ordinary limit and conditional close. The cancelled order produced zero fills. An order with two units previously executed retained its three-unit remainder.
