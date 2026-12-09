using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using OsEngine.Entity;
using OsEngine.OsTrader.Panels;
using OsEngine.OsTrader.Panels.Attributes;
using OsEngine.OsTrader.Panels.Tab;

namespace OsEngine.Robots
{
    [Bot("TA_TestOnlyTwin")]
    public class TA_TestOnlyTwin : BotPanel
    {
        readonly BotTabSimple first;
        readonly BotTabSimple second;
        readonly StrategyParameterInt period;
        readonly bool historical;
        DateTime previous;
        public TA_TestOnlyTwin(string name, StartProgram mode) : base(name, mode)
        {
            historical = mode == StartProgram.IsTester || mode == StartProgram.IsOsOptimizer;
            TabCreate(BotTabType.Simple);
            TabCreate(BotTabType.Simple);
            first = TabsSimple[0];
            second = TabsSimple[1];
            period = CreateParameter("Lookback", 2, 2, 3, 1);
            first.CandleFinishedEvent += OnFinished;
            second.CandleFinishedEvent += OnFinished;
        }
        public override string GetNameStrategyType() { return "TA_TestOnlyTwin"; }
        public override void ShowIndividualSettingsDialog() {}
        void OnFinished(List<Candle> ignored)
        {
            if (!historical || first.Security == null || second.Security == null) return;
            if (first.Security.Name != "FIXA.txt" || (second.Security.Name != "FIXA.txt" && second.Security.Name != "FIXB.txt")) return;
            var a = first.CandlesFinishedOnly;
            var b = second.CandlesFinishedOnly;
            if (a == null || b == null || a.Count <= period.ValueInt || b.Count <= period.ValueInt) return;
            var ac = a[a.Count-1];
            var bc = b[b.Count-1];
            var clock = ac.TimeStart + first.TimeFrame;
            var other = bc.TimeStart + second.TimeFrame;
            if (clock <= previous || other > clock || clock - other >= second.TimeFrame) return;
            if (first.TimeFrame == second.TimeFrame && other != clock) return;
            if (first.Portfolio == null || second.Portfolio == null || first.Portfolio.Number != second.Portfolio.Number) return;
            previous = clock;
            bool enter = ac.Close > a[a.Count - 1 - period.ValueInt].Close && bc.Close > b[b.Count - 1 - period.ValueInt].Close;
            bool exit = ac.Close < a[a.Count - 1 - period.ValueInt].Close || bc.Close < b[b.Count - 1 - period.ValueInt].Close;
            bool same = first.Security.Name == second.Security.Name;
            if (exit) {
                foreach(var leg in new[]{first,second})
                    foreach(var p in leg.PositionsOpenAll)
                        if (p.State == PositionStateType.Open && p.OpenVolume > 0)
                            leg.CloseAtMarket(p,p.OpenVolume);
            }
            if (enter && first.PositionsOpenAll.Count == 0 && second.PositionsOpenAll.Count == 0 &&
                ac.Close + (same ? 0 : bc.Close) <= first.Portfolio.ValueCurrent * 0.05m)
            {
                first.BuyAtMarket(1m);
                if (!same) second.BuyAtMarket(1m);
            }
        }
    }
}
