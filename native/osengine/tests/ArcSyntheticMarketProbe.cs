using OsEngine.Entity;
using OsEngine.OsTrader.Panels;
using OsEngine.OsTrader.Panels.Attributes;
using OsEngine.OsTrader.Panels.Tab;
using System;
using System.Collections.Generic;
namespace OsEngine.Robots
{
    // TEST_ONLY fixture. Explicitly refuses every non-tester process.
    [Bot("ArcSyntheticMarketProbe")]
    public class ArcSyntheticMarketProbe : BotPanel
    {
        private readonly BotTabSimple _tab;
        public ArcSyntheticMarketProbe(string name, StartProgram startProgram) : base(name, startProgram)
        {
            if(startProgram != StartProgram.IsTester) throw new InvalidOperationException("TEST_ONLY fixture");
            TabCreate(BotTabType.Simple);
            _tab = TabsSimple[0];
            _tab.CandleFinishedEvent += OnCandle;
        }
        public override string GetNameStrategyType() => "ArcSyntheticMarketProbe";
        private void OnCandle(List<Candle> candles)
        {
            if(StartProgram != StartProgram.IsTester || candles.Count == 0) return;
            int n = candles.Count;
            var open = _tab.PositionsOpenAll;
            if(n == 5 || n == 19) _tab.BuyAtMarket(2m);
            else if(n == 12 || n == 26) _tab.SellAtMarket(2m);
            else if(n == 9 || n == 16 || n == 23 || n == 30)
            {
                if(open == null || open.Count != 1) throw new InvalidOperationException("Expected exactly one test position");
                _tab.CloseAtMarket(open[0], open[0].OpenVolume);
            }
        }
    }
}
