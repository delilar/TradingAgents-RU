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

// Calls actual native tester matching and Position.CommissionTotal on synthetic candles.
// No constructor, worker, MCP, files from market data, broker or network.
static class MarketStressProbe
{
    private static void Set(TesterServer server, string name, object value) =>
        typeof(TesterServer).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(server, value);
    private static void Require(bool value, string reason) { if (!value) throw new Exception(reason); }
    private static TesterServer NewServer(int steps)
    {
        var server = (TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Set(server, "_securities", new List<Security> { new Security { Name="TEST_ONLY",PriceStep=.01m,PriceStepCost=.01m,Lot=10m,SecurityType=SecurityType.Stock } });
        Set(server, "_portfolios", new List<Portfolio> { new Portfolio { Number="TEST_ONLY",PositionOnBoard=new List<PositionOnBoard>() } });
        Set(server, "_orderExecutionType", OrderExecutionType.Intersection);
        Set(server, "_slippageToSimpleOrder",steps);
        return server;
    }
    private static (Order,MyTrade?) Match(TesterServer server, int number, Side side, decimal reference, bool sameBar=false, OrderPriceType kind=OrderPriceType.Market)
    {
        var t = new DateTime(2001,1,1).AddDays(number*2);
        var order = new Order { NumberUser=number,NumberMarket="TEST_ONLY_ORDER_"+number,SecurityNameCode="TEST_ONLY",PortfolioNumber="TEST_ONLY",ServerType=ServerType.Tester,Side=side,Price=reference,Volume=2m,TypeOrder=kind,TimeCreate=sameBar?t:t.AddDays(-1),TimeCallBack=t.AddDays(-1),State=OrderStateType.Active };
        Set(server,"OrdersActive",new List<Order>{order});
        var candle = new Candle { TimeStart=t,Open=reference,High=reference+1,Low=reference-1,Close=reference+.5m,Volume=1000 };
        int before=server.MyTrades?.Count??0;
        bool executed=(bool)typeof(TesterServer).GetMethod("CheckOrdersInCandleTest",BindingFlags.Instance|BindingFlags.NonPublic)!.Invoke(server,new object[]{order,candle})!;
        Require(executed==!sameBar,"Same bar must not execute Market");
        Require((server.MyTrades?.Count??0)==before+(executed?1:0),"Native fill count");
        return (order,executed?server.MyTrades![^1]:null);
    }
    private static object Run(int steps, Side side, bool enabled)
    {
        var server=NewServer(steps);
        var expectedModel=enabled?"ARC_CANDLE_MARKET_ADVERSE_TICKS_V1":"LEGACY_CANDLE_MARKET_NO_SLIPPAGE";
        Require(server.CandleMarketSlippageModel==expectedModel,"Process mode");
        var (open,openTrade)=Match(server,1,side,100m);
        var op=openTrade??throw new Exception("Missing native open fill");
        var closeSide=side==Side.Buy?Side.Sell:Side.Buy;
        var (close,closeTrade)=Match(server,2,closeSide,110m);
        var cl=closeTrade??throw new Exception("Missing native close fill");
        var expectedDelta=(enabled?steps:0)*.01m*(side==Side.Buy?1:-1);
        Require(op!.Price==100m+expectedDelta && cl!.Price==110m-expectedDelta,"Native adverse tick movement");
        Require(op.Volume==2m&&cl.Volume==2m&&op.Side==side&&cl.Side==closeSide,"Volume and directions unchanged");
        Require(op.Time==new DateTime(2001,1,3)&&cl.Time==new DateTime(2001,1,5),"Native times unchanged");
        var p=new Position { Number=1,Direction=side,PriceStep=.01m,PriceStepCost=.01m,Lots=10m,CommissionType=CommissionType.Percent,CommissionValue=.05m };
        p.AddNewOpenOrder(open);p.SetTrade(op);p.AddNewCloseOrder(close);p.SetTrade(cl);
        decimal commission=p.CommissionTotal();
        Require(commission==((100m+expectedDelta)+(110m-expectedDelta))*20m*.0005m,"Native cumulative position commission");
        Require(open.VolumeExecute==2m&&close.VolumeExecute==2m&&p.OpenVolume==0,"Linked native executed quantities/flat inventory");
        var (_,same)=Match(server,3,side,100m,true);Require(same==null,"No same-candle fill");
        return new {model=server.CandleMarketSlippageModel,steps,direction=side.ToString(),tick=.01m,lot_size=10,commission_type=p.CommissionType.ToString(),commission_percent=p.CommissionValue,position_commission=commission,open_price=op.Price,close_price=cl.Price,
            fills=new[]{op,cl}.Select(x=>new{ trade_id=x.NumberTrade,order_id=x.NumberOrderParent,side=x.Side.ToString(),symbol=x.SecurityNameCode,price=x.Price,time=x.Time.ToString("O"),native_quantity=x.Volume}), same_bar_filled=false};
    }
    [STAThread] static void Main(string[] args)
    {
        if(args.Length!=3)throw new Exception("Expected engine directory, output and enabled|legacy");
        string native=Path.GetFullPath(args[0]);
        AssemblyLoadContext.Default.Resolving+=(ctx,name)=>{var file=Path.Combine(native,name.Name+".dll");return File.Exists(file)?ctx.LoadFromAssemblyPath(file):null;};
        bool enabled=args[2]=="enabled";
        var rows=new List<object>();foreach(var direction in new[]{Side.Buy,Side.Sell})foreach(var steps in new[]{0,1,3})rows.Add(Run(steps,direction,enabled));
        var sha=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(typeof(TesterServer).Assembly.Location))).ToLowerInvariant();
        var report=new {classification="TEST_ONLY_SYNTHETIC",method="native TesterServer.CheckOrdersInCandleTest and Position.CommissionTotal",engine_sha256=sha,mode=args[2],cases=rows};
        File.WriteAllText(args[1],JsonSerializer.Serialize(report,new JsonSerializerOptions{WriteIndented=true}));
        Console.WriteLine("Native TEST_ONLY verification passed: "+rows.Count+" cases, SHA256 "+sha);
    }
}

