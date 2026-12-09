using System.IO;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Security.Cryptography;
using System.Text.Json;
using OsEngine.Entity;
using OsEngine.Market;
using OsEngine.Market.Servers;
using OsEngine.Market.Servers.Tester;

// TEST_ONLY: actual activated-condition matching, NOT the upstream stop/profit trigger.
static class StopProfitProbe
{
    static void Set(TesterServer server, string name, object value) =>
        typeof(TesterServer).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(server, value);
    static void Require(bool value, string reason) { if (!value) throw new Exception(reason); }
    static object Run(Side side, OrderPriceType type, int steps, string scenario)
    {
        var server = (TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Set(server, "_securities",new List<Security> { new Security { Name="TEST_ONLY",PriceStep=.01m,PriceStepCost=.01m,Lot=10m,SecurityType=SecurityType.Stock } });
        Set(server,"_portfolios",new List<Portfolio>{new Portfolio{Number="TEST_ONLY",PositionOnBoard=new List<PositionOnBoard>()}});
        Set(server,"_orderExecutionType",OrderExecutionType.Intersection);
        Set(server,"_slippageToStopOrder",steps); Set(server,"_slippageToSimpleOrder",9);
        var t=new DateTime(2001,1,1);
        const decimal submitted=100m;
        Candle? candle=scenario=="no_candle"?null:scenario switch {
            "adverse_gap" => side==Side.Buy?
                new Candle{TimeStart=t,Open=110m,High=112m,Low=109m,Close=111m}:
                new Candle{TimeStart=t,Open=90m,High=91m,Low=88m,Close=89m},
            "favorable_gap" => side==Side.Buy?
                new Candle{TimeStart=t,Open=90m,High=91m,Low=88m,Close=89m}:
                new Candle{TimeStart=t,Open=110m,High=112m,Low=109m,Close=111m},
            _ => new Candle{TimeStart=t,Open=101m,High=103m,Low=99m,Close=102m}
        };
        var order=new Order { NumberUser=1,NumberMarket="TEST_ONLY_ORDER",SecurityNameCode="TEST_ONLY",
            PortfolioNumber="TEST_ONLY", ServerType=ServerType.Tester,Side=side,Price=submitted,Volume=2m,
            TypeOrder=type,IsStopOrProfit=true,TimeCreate=t,TimeCallBack=t,State=OrderStateType.Active};
        Set(server,"OrdersActive",new List<Order>{order});
        bool executed=(bool)typeof(TesterServer).GetMethod("CheckOrdersInCandleTest",BindingFlags.Instance|BindingFlags.NonPublic)!
            .Invoke(server,new object?[]{order,candle})!;
        Require(executed==(candle!=null),"Preactivated conditions execute on same candle, but not without a candle");
        decimal? reference=scenario=="no_candle"?null:scenario=="adverse_gap"?candle!.Open:submitted;
        decimal? expected=reference+steps*.01m*(side==Side.Buy?1:-1);
        var trade=server.MyTrades?.SingleOrDefault();
        Require((trade!=null)==executed && trade?.Price==expected,"Native reference + stop ticks");
        Require(!executed || (trade!.Side==side && trade.Volume==2m && trade.Time==t &&
            trade.NumberOrderParent=="TEST_ONLY_ORDER" && order.Price==trade.Price && order.State==OrderStateType.Done),
            "Actual native parent link/fill and order.Price mutation");
        return new {side=side.ToString(),kind=type.ToString(),scenario,steps,submitted_reference=submitted,
            matching_reference=reference,price=trade?.Price,order_price_after=order.Price,same_bar=true,
            candle=candle==null?null:new{open=candle.Open,high=candle.High,low=candle.Low,close=candle.Close},executed,
            within_candle=trade==null?(bool?)null:trade.Price>=candle!.Low&&trade.Price<=candle.High};
    }
    [STAThread] static void Main(string[] args)
    {
        if(args.Length!=2)throw new Exception("Expected engine directory and output");
        string native=Path.GetFullPath(args[0]);
        AssemblyLoadContext.Default.Resolving+=(ctx,name)=>{var f=Path.Combine(native,name.Name+".dll");return File.Exists(f)?ctx.LoadFromAssemblyPath(f):null;};
        var sha=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(typeof(TesterServer).Assembly.Location))).ToLowerInvariant();
        Require(sha=="735e47772f4c5cdc3b3753064bd1c18a9c920161d297cc44c997069e0d332e96","Expected pinned DLL, never substitute");
        var rows=new List<object>();
        foreach(var side in new[]{Side.Buy,Side.Sell})
        foreach(var type in new[]{OrderPriceType.Market,OrderPriceType.Limit})
        foreach(var steps in new[]{0,3})
        foreach(var scenario in new[]{"intrabar","adverse_gap","favorable_gap","no_candle"}) rows.Add(Run(side,type,steps,scenario));
        File.WriteAllText(args[1],JsonSerializer.Serialize(new{classification="TEST_ONLY_SYNTHETIC",engine_sha256=sha,
            model="Activated conditional native matching; not trigger identity",cases=rows},new JsonSerializerOptions{WriteIndented=true}));
        Console.WriteLine("Verified "+rows.Count+" native conditional matching cases: "+sha);
    }
}

