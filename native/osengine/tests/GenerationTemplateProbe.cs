// Deterministic contract probe for reviewed generated C# source.
// Minimal synthetic OsEngine stubs record callbacks; no market access or order transport.
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using OsEngine.Entity;
using OsEngine.OsTrader.Panels;
using OsEngine.OsTrader.Panels.Tab;

namespace OsEngine.Entity
{
    public sealed class Candle
    {
        public decimal Close { get; set; }
        public decimal High { get; set; }
        public decimal Low { get; set; }
        public decimal Volume { get; set; }
    }
    public enum PositionStateType { Open }
    public sealed class Position
    {
        public PositionStateType State { get; set; }
        public decimal OpenVolume { get; set; }
        public decimal EntryPrice { get; set; }
    }
    public enum StartProgram { IsTester, IsOsOptimizer, IsOsTrader }
    public sealed class StrategyParameterString(string value) { public string ValueString { get; set; } = value; }
    public sealed class StrategyParameterInt(int value) { public int ValueInt { get; set; } = value; }
}
namespace OsEngine.OsTrader.Panels.Attributes
{
    [AttributeUsage(AttributeTargets.Class)]
    public sealed class BotAttribute(string name) : Attribute { public string Name { get; } = name; }
}
namespace OsEngine.OsTrader.Panels.Tab
{
    public enum BotTabType { Simple }
    public record Decision(int Index, string Side, decimal Quantity);
    public sealed class BotTabSimple
    {
        private readonly List<Position> positions = [];
        private List<Candle> history = [];
        public List<Position> PositionsOpenAll => [.. positions];
        public event Action<List<Candle>>? CandleFinishedEvent;
        public List<Decision> Decisions { get; } = [];
        public void Feed(List<Candle> prefix)
        {
            history = prefix;
            CandleFinishedEvent?.Invoke(history);
        }
        public void BuyAtMarket(decimal quantity)
        {
            if (positions.Count != 0 || quantity != 1m) throw new Exception("Unexpected synthetic position size");
            Decisions.Add(new Decision(history.Count - 1, "BUY", quantity));
            positions.Add(new Position
            {
                State = PositionStateType.Open, OpenVolume = quantity, EntryPrice = history[^1].Close
            });
        }
        public void CloseAtMarket(Position position, decimal quantity)
        {
            if (!positions.Remove(position) || quantity != position.OpenVolume)
                throw new Exception("Unexpected synthetic position close");
            Decisions.Add(new Decision(history.Count - 1, "SELL", quantity));
        }
    }
}
namespace OsEngine.OsTrader.Panels
{
    public abstract class BotPanel(string name, StartProgram mode)
    {
        public string ProbeName { get; } = name;
        public StartProgram ProbeMode { get; } = mode;
        public List<BotTabSimple> TabsSimple { get; } = [];
        public Dictionary<string, StrategyParameterString> Strings { get; } = [];
        public Dictionary<string, StrategyParameterInt> Integers { get; } = [];
        public string Description { get; set; } = "";
        protected void TabCreate(BotTabType type)
        {
            if (type != BotTabType.Simple) throw new Exception("Unsupported synthetic tab");
            TabsSimple.Add(new BotTabSimple());
        }
        protected StrategyParameterString CreateParameter(string name, string value, string[] _) =>
            Strings[name] = new StrategyParameterString(value);
        protected StrategyParameterInt CreateParameter(string name, int value, int _, int __, int ___) =>
            Integers[name] = new StrategyParameterInt(value);
        protected decimal CreateParameter(string _, decimal value, decimal __, decimal ___, decimal ____) => value;
        public abstract string GetNameStrategyType();
        public abstract void ShowIndividualSettingsDialog();
    }
}

public static class GenerationTemplateProbe
{
    public static void Main(string[] args)
    {
        if (args.Length != 1) throw new Exception("Expected fixed probe fixture");
        using var input = JsonDocument.Parse(System.IO.File.ReadAllText(args[0]));
        var bars = input.RootElement.GetProperty("bars").Deserialize<List<Candle>>(
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        var answers = new List<object>();
        foreach (var model in input.RootElement.GetProperty("models").EnumerateArray())
        {
            string name = model.GetProperty("class_name").GetString()!;
            if (!Regex.IsMatch(name, "^TA_Gen_[0-9a-f]{16}$"))
                throw new Exception("Unreviewed generated class identifier");
            var type = typeof(GenerationTemplateProbe).Assembly.GetType("OsEngine.Robots." + name, true)!;
            if (!typeof(BotPanel).IsAssignableFrom(type)) throw new Exception("Unexpected generated class");
            foreach (var (mode, regime) in new[]
            {
                (StartProgram.IsTester, "OnlyLong"),
                (StartProgram.IsOsOptimizer, "OnlyLong"),
                (StartProgram.IsOsTrader, "OnlyLong"),
                (StartProgram.IsTester, "Off"),
                (StartProgram.IsTester, "OnlyClosePosition"),
            })
            {
                var robot = (BotPanel)Activator.CreateInstance(type, "probe", mode)!;
                robot.Strings["Regime"].ValueString = regime;
                robot.Integers["fast period"].ValueInt = 10;
                robot.Integers["slow period"].ValueInt = 30;
                var prefix = new List<Candle>();
                foreach (var bar in bars)
                {
                    prefix.Add(bar);
                    robot.TabsSimple.Single().Feed(prefix);
                }
                answers.Add(new { class_name = name, mode = mode.ToString(), regime,
                    decisions = robot.TabsSimple.Single().Decisions });
            }
        }
        Console.WriteLine(JsonSerializer.Serialize(answers));
    }
}
