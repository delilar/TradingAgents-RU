// SPDX-License-Identifier: Apache-2.0
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Threading;
using OsEngine.Entity;
using OsEngine.OsTrader.Panels;
using OsEngine.OsTrader.Panels.Attributes;
using OsEngine.OsTrader.Panels.Tab;

namespace OsEngine.Robots
{
    [Bot("TA_TestOnlyMtfTrace")]
    public class TA_TestOnlyMtfTrace : BotPanel
    {
        readonly object gate = new object();
        readonly BotTabSimple primary;
        readonly BotTabSimple signal;
        readonly string output;
        int sequence;
        int active;

        public TA_TestOnlyMtfTrace(string name, StartProgram mode) : base(name, mode)
        {
            if (mode != StartProgram.IsTester || (name != "ta_testonly_tracea" && name != "ta_testonly_traceb"))
                return;
            output = Path.Combine("Engine", name + ".csv");
            using (var file = new StreamWriter(new FileStream(output, FileMode.CreateNew, FileAccess.Write)))
                file.WriteLine("seq,source,thread,inflight,eventStart,serverPrimary,serverSignal,pCount,pStart,pClose,pLookback,hCount,hStart,hClose,hLookback");
            TabCreate(BotTabType.Simple);
            TabCreate(BotTabType.Simple);
            primary = TabsSimple[0];
            signal = TabsSimple[1];
            primary.CandleFinishedEvent += bars => Record("Min30", bars);
            signal.CandleFinishedEvent += bars => Record("Hour1", bars);
        }

        public override string GetNameStrategyType() { return "TA_TestOnlyMtfTrace"; }
        public override void ShowIndividualSettingsDialog() {}

        static string Clock(DateTime value) { return value.ToString("yyyy-MM-ddTHH:mm:ss.fffffff", CultureInfo.InvariantCulture); }

        static string Snapshot(List<Candle> bars)
        {
            int n = bars == null ? 0 : bars.Count;
            if (n == 0) return "0,,,";
            var last = bars[n - 1];
            return n + "," + Clock(last.TimeStart) + "," + last.Close.ToString(CultureInfo.InvariantCulture) + "," +
                (n > 2 ? bars[n - 3].Close.ToString(CultureInfo.InvariantCulture) : "");
        }

        void Record(string source, List<Candle> bars)
        {
            int inFlight = Interlocked.Increment(ref active);
            try
            {
                lock (gate)
                {
                    if (primary.Security == null || signal.Security == null ||
                        primary.Security.Name != "FIXA.txt" || signal.Security.Name != "FIXA.txt" ||
                        primary.TimeFrame != TimeSpan.FromMinutes(30) || signal.TimeFrame != TimeSpan.FromHours(1))
                        return;
                    string eventStart = bars == null || bars.Count == 0 ? "" : Clock(bars[bars.Count - 1].TimeStart);
                    File.AppendAllText(output, string.Join(",", ++sequence, source, Thread.CurrentThread.ManagedThreadId, inFlight,
                        eventStart, Clock(primary.TimeServerCurrent), Clock(signal.TimeServerCurrent),
                        Snapshot(primary.CandlesFinishedOnly), Snapshot(signal.CandlesFinishedOnly)) + Environment.NewLine);
                }
            }
            finally { Interlocked.Decrement(ref active); }
        }
    }
}
