// SPDX-License-Identifier: Apache-2.0
import { declarationCSharp, declarationSignals, expandedModels } from "./declarative-strategy.js";
export type GenerationModel = "sma_cross" | "price_channel" | (typeof expandedModels)[number];

export function generatedRobotSource(name: string, model: GenerationModel) {
  if (!/^TA_Gen_[0-9a-f]{16}$/.test(name)) throw new Error("Invalid generated class name");
  if (model !== "sma_cross" && model !== "price_channel") return declarationCSharp(name, { signal: model });
  const signal =
    model === "sma_cross"
      ? `
            decimal first = Average(candles, _fast.ValueInt);
            decimal second = Average(candles, _slow.ValueInt);
            bool enter = first > second;
            bool leave = first < second;`
      : `
            decimal high = candles[candles.Count - 2].High;
            decimal low = candles[candles.Count - 2].Low;
            for (int i = candles.Count - 2; i >= candles.Count - 1 - _fast.ValueInt; i--)
                high = Math.Max(high, candles[i].High);
            for (int i = candles.Count - 2; i >= candles.Count - 1 - _slow.ValueInt; i--)
                low = Math.Min(low, candles[i].Low);
            bool enter = candles[candles.Count - 1].Close > high;
            bool leave = candles[candles.Count - 1].Close < low;`;
  return `// Generated deterministic historical research robot. No live mode supported.
using System;
using System.Collections.Generic;
using OsEngine.Entity;
using OsEngine.OsTrader.Panels;
using OsEngine.OsTrader.Panels.Attributes;
using OsEngine.OsTrader.Panels.Tab;

namespace OsEngine.Robots
{
    [Bot("${name}")]
    public class ${name} : BotPanel
    {
        private readonly BotTabSimple _tab;
        private readonly StrategyParameterString _regime;
        private readonly StrategyParameterInt _fast;
        private readonly StrategyParameterInt _slow;
        private readonly bool _historical;

        public ${name}(string name, StartProgram startProgram) : base(name, startProgram)
        {
            _historical = startProgram == StartProgram.IsTester || startProgram == StartProgram.IsOsOptimizer;
            TabCreate(BotTabType.Simple);
            _tab = TabsSimple[0];
            _regime = CreateParameter("Regime", "Off", new[] { "Off", "OnlyLong", "OnlyClosePosition" });
            _fast = CreateParameter("${model === "sma_cross" ? "fast SMA period" : "Up Line Length"}", 10, 2, 100, 1);
            _slow = CreateParameter("${model === "sma_cross" ? "slow SMA period" : "Down Line Length"}", 30, 3, 200, 1);
            CreateParameter("Volume type", "Contracts", new[] { "Contracts" });
            CreateParameter("Volume", 1m, 1m, 1m, 1m);
            CreateParameter("Order type", "Market", new[] { "Market" });
            CreateParameter("Slippage %", 0m, 0m, 0m, 1m);
            Description = "Generated ${model}, long-only, historical research, fixed one-share volume";
            _tab.CandleFinishedEvent += OnCandle;
        }

        public override string GetNameStrategyType() { return "${name}"; }
        public override void ShowIndividualSettingsDialog() { }

        private void OnCandle(List<Candle> candles)
        {
            if (!_historical || _regime.ValueString == "Off" || _fast.ValueInt >= _slow.ValueInt ||
                candles == null || candles.Count <= _slow.ValueInt) return;
${signal}
            List<Position> positions = _tab.PositionsOpenAll;
            if (positions != null && positions.Count > 0)
            {
                if (leave)
                    foreach (Position position in positions)
                        if (position.State == PositionStateType.Open && position.OpenVolume > 0)
                            _tab.CloseAtMarket(position, position.OpenVolume);
                return;
            }
            if (_regime.ValueString == "OnlyLong" && enter) _tab.BuyAtMarket(1m);
        }

        private static decimal Average(List<Candle> candles, int length)
        {
            decimal sum = 0;
            for (int i = candles.Count - length; i < candles.Count; i++) sum += candles[i].Close;
            return sum / length;
        }
    }
}
`;
}

/** Deterministic oracle for completed candles, with no decision based on a future bar. */
export function generatedSignals(
  model: GenerationModel,
  bars: readonly { close: number; high: number; low: number }[],
  fast: number,
  slow: number,
) {
  if (model !== "sma_cross" && model !== "price_channel")
    return declarationSignals({ signal: model }, bars, fast, slow);
  if (!Number.isInteger(fast) || fast < 2 || !Number.isInteger(slow) || slow <= fast)
    throw new Error("Invalid periods");
  return bars.map((bar, i) => {
    if (i < slow) return "warmup";
    if (model === "sma_cross") {
      const avg = (period: number) =>
        bars.slice(i - period + 1, i + 1).reduce((n, b) => n + b.close, 0) / period;
      return avg(fast) > avg(slow) ? "enter" : avg(fast) < avg(slow) ? "exit" : "hold";
    }
    const high = Math.max(...bars.slice(i - fast, i).map((b) => b.high));
    const low = Math.min(...bars.slice(i - slow, i).map((b) => b.low));
    return bar.close > high ? "enter" : bar.close < low ? "exit" : "hold";
  });
}
