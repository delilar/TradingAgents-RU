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

static class OrdinaryCandleProbe
{
    static readonly DateTime T=new(2001,2,2);
    static readonly List<object> Rows=new();
    const BindingFlags Members=BindingFlags.Instance|BindingFlags.NonPublic|BindingFlags.Public;
    static void Set(object obj,string key,object value) => obj.GetType().GetField(key,Members)!.SetValue(obj,value);
    static void Require(bool ok,string name) {if(!ok) throw new Exception(name);}
    static Candle Bar(decimal open,decimal low=95,decimal high=105) =>
        new(){Open=open,Low=low,High=high,Close=open,TimeStart=T};
    static bool revised;

    static void Case(string name,Side side,OrderPriceType type,Candle c,decimal limit,int steps,decimal? price,
        OrderExecutionType crossing=OrderExecutionType.Touch,int created=-1,int callback=-1,int delivered=0,
        decimal executed=0,bool cancel=false,bool expired=false)
    {
        var server=(TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Set(server,"_securities",new List<Security>{new Security{Name="TEST_ONLY",Lot=10,PriceStep=.01m,PriceStepCost=.01m,SecurityType=SecurityType.Stock}});
        Set(server,"_portfolios",new List<Portfolio>{new Portfolio{Number="TEST_ONLY",PositionOnBoard=new List<PositionOnBoard>()}});
        Set(server,"_serverTime",T.AddDays(delivered)); Set(server,"_slippageToSimpleOrder",steps);
        Set(server,"_orderExecutionType",crossing); Set(server,"_ordersActiveLocker",new object());
        var order=new Order{NumberUser=17,NumberMarket="ORD17",PortfolioNumber="TEST_ONLY",SecurityNameCode="TEST_ONLY",
            ServerType=ServerType.Tester,Side=side,TypeOrder=type,Volume=3,Price=limit,TimeCreate=T.AddDays(created),
            TimeCallBack=T.AddDays(callback),State=OrderStateType.Active,OrderTypeTime=expired?OrderTypeTime.Specified:OrderTypeTime.GTC,
            LifeTime=TimeSpan.FromHours(1),VolumeExecute=executed};
        var active=new List<Order>{order};Set(server,"OrdersActive",active);
        if(cancel) typeof(TesterServer).GetMethod("CancelOnBoardOrder",Members)!.Invoke(server,new[]{order});
        var match=typeof(TesterServer).GetMethod("CheckOrdersInCandleTest",Members)!;
        bool handled=(bool)match.Invoke(server,new object[]{order,c})!;
        var trade=server.MyTrades?.SingleOrDefault();
        Require(handled==(price.HasValue||expired)&&trade?.Price==price,name+" "+side+" expected "+price+" got "+trade?.Price);
        if(trade!=null)
        {
            Require(trade.Side==side&&trade.Volume==3&&trade.Time==T&&trade.NumberOrderParent=="ORD17"
                &&active.Count==0&&order.State==OrderStateType.Done,name+" actual trade");
            if(revised) Require(!(bool)match.Invoke(server,new object[]{order,c})! && server.MyTrades?.Count==1,name+" repeat");
        }
        if(executed>0) Require(active.Count==1 && order.Volume-order.VolumeExecute==3-executed,name+" untouched remaining quantity");
        if(cancel||expired) Require(active.Count==0&&order.State==OrderStateType.Cancel,name+" cancel");
        Rows.Add(new{name,side=side.ToString(),type=type.ToString(),crossing=crossing.ToString(),steps,
            submitted=limit,trade_price=trade?.Price,trade_quantity=trade?.Volume,order_state=order.State.ToString(),
            existing_volume_executed=executed,remaining_active=active.Count==0?0:order.Volume-order.VolumeExecute});
    }

    static void SideCases(Side side)
    {
        bool buy=side==Side.Buy; decimal sign=buy?1:-1;
        var limit=OrderPriceType.Limit;var market=OrderPriceType.Market;
        var same=Bar(100);
        Case("ordinary_limit_at_open_adverse_steps",side,limit,same,100,3,revised?100:100+sign*.03m);
        if(!revised)return;
        foreach(int steps in new[]{0,3})
        {
            Case("ordinary_market_first_open",side,market,same,100,steps,100+steps*sign*.01m);
            Case("ordinary_limit_open_price_improvement",side,limit,Bar(buy?98:102),100,steps,
                (buy?98:102)+steps*sign*.01m);
            Case("ordinary_limit_intrabar",side,limit,Bar(buy?101:99),100,steps,100);
        }
        Case("ordinary_limit_offgrid_request",side,limit,Bar(buy?101:99),100.006m,3,buy?100m:100.01m);
        var exact=buy?Bar(101,100,105):Bar(99,95,100);
        Case("ordinary_limit_touch_equality",side,limit,exact,100,3,100);
        Case("ordinary_limit_strict_no_touch_fill",side,limit,exact,100,3,null,OrderExecutionType.Intersection);
        Case("ordinary_limit_strict_cross",side,limit,Bar(buy?101:99),100,3,100,OrderExecutionType.Intersection);
        Case("ordinary_limit_never_marketable",side,limit,buy?Bar(104,101,108):Bar(96,93,99),100,3,null);
        foreach(var type in new[]{limit,market})
        {
            Case("same_bar_creation",side,type,same,100,3,null,created:0);
            Case("same_bar_callback",side,type,same,100,3,null,callback:0);
            Case("future_lookahead_candle",side,type,same,100,3,null,delivered:-1);
            Case("old_last_candle",side,type,same,100,3,null,delivered:1);
            Case("cancelled_order",side,type,same,100,3,null,cancel:true);
            Case("already_partial_active_order",side,type,same,100,3,null,executed:1);
            Case("time_in_force_expired",side,type,same,100,3,null,expired:true);
        }
        Case("ordinary_market_stress_unverified_depth",side,market,Bar(100,100,100),100,3,100+sign*.03m);
    }
    static object Batch()
    {
        var server=(TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Set(server,"_securities",new List<Security>{new Security{Name="TEST_ONLY",Lot=10,PriceStep=.01m,PriceStepCost=.01m}});
        Set(server,"_portfolios",new List<Portfolio>{new Portfolio{Number="TEST_ONLY",PositionOnBoard=new List<PositionOnBoard>()}});
        Set(server,"_serverTime",T);
        Set(server,"_ordersActiveLocker",new object());
        Set(server,"_orderExecutionType",OrderExecutionType.Touch);
        Set(server,"_slippageToSimpleOrder",3);
        Set(server,"_slippageToStopOrder",3);
        server.ClearingTimes=new List<OrderClearing>();
        var candle=Bar(100);
        var series=new SecurityTester{DataType=SecurityTesterDataType.Candle,LastCandle=candle};
        var active=new List<Order>();
        Set(server,"OrdersActive",active);
        Order Add(int number,Side side,OrderPriceType type,decimal price)
        {
            var order=new Order{NumberUser=number,NumberMarket="P"+number,SecurityNameCode="TEST_ONLY",
                ServerType=ServerType.Tester,PortfolioNumber="TEST_ONLY",TimeFrameInTester=TimeFrame.Day,
                TimeCallBack=T.AddDays(-1),TimeCreate=T.AddDays(-1),Side=side,TypeOrder=type,Price=price,Volume=5,
                MySecurityInTester=series,State=OrderStateType.Active,OrderTypeTime=OrderTypeTime.GTC};
            active.Add(order);
            return order;
        }
        Add(1,Side.Buy,OrderPriceType.Market,110);
        var partial=Add(2,Side.Sell,OrderPriceType.Limit,100);
        partial.VolumeExecute=2;
        Add(3,Side.Sell,OrderPriceType.Limit,100);
        var cancelled=Add(4,Side.Buy,OrderPriceType.Limit,102);
        typeof(TesterServer).GetMethod("CancelOnBoardOrder",Members)!.Invoke(server,new object[]{cancelled});
        var position=new Position{Direction=Side.Buy,StopOrderIsActive=true,StopOrderRedLine=97};
        Set(position,"ArcStopArmed",T.AddDays(-2));
        var observation=new Trade{Time=T,Price=candle.Close}; Set(observation,"ArcRange",candle);
        var hit=typeof(TesterServer).Assembly.GetType("OsEngine.Market.Servers.Tester.ArcConditionalV2")!
            .GetMethod("Select",BindingFlags.NonPublic|BindingFlags.Static)!.Invoke(null,new object[]{position,observation,.01m})!;
        var exit=Add(5,Side.Sell,OrderPriceType.Market,97);
        exit.IsStopOrProfit=true;Set(exit,"ArcConditionalHit",hit);
        var worker=typeof(TesterServer).GetMethod("CheckOrders",Members)!;
        worker.Invoke(server,null);
        worker.Invoke(server,null);
        var fills=server.MyTrades.Select(t=>new{order=t.NumberOrderParent,price=t.Price,volume=t.Volume}).ToArray();
        Require(fills.Length==3 && fills.All(t=>t.volume==5) &&
            fills.Single(t=>t.order=="P1").price==100.03m && fills.Single(t=>t.order=="P3").price==100m &&
            fills.Single(t=>t.order=="P5").price==96.97m,"worker processed every eligible order exactly once");
        Require(active.Single()==partial && partial.Volume-partial.VolumeExecute==3 && cancelled.State==OrderStateType.Cancel,
            "worker preserved pre-partial remainder and removed cancelled order");
        return new {scenario="same_native_board_worker_replayed_twice",fills,cancelled=cancelled.NumberMarket,
            active_order=partial.NumberMarket, remaining_quantity=partial.Volume-partial.VolumeExecute};
    }
    [STAThread] static void Main(string[] args)
    {
        Require(args.Length==4||args.Length==5,"engine dir, expected hash, output, v2|v21, optional batch");
        string bin=Path.GetFullPath(args[0]);
        AssemblyLoadContext.Default.Resolving+=(ctx,name)=>{string path=Path.Combine(bin,name.Name+".dll");return File.Exists(path)?ctx.LoadFromAssemblyPath(path):null;};
        string sha=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(typeof(TesterServer).Assembly.Location))).ToLowerInvariant();
        Require(sha==args[1],"engine SHA");
        revised=args[3]=="v21";
        var service=(TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Require(service.ConditionalExecutionModel==(revised?"osengine-causal-conditional-v2.1":"osengine-causal-conditional-v2"),"model");
        if(args.Length==5)
        {
            Require(revised&&args[4]=="batch","batch revision");
            var result=Batch();
            File.WriteAllText(args[2],JsonSerializer.Serialize(new{classification="TEST_ONLY_SYNTHETIC",engine_sha256=sha,
                model=service.ConditionalExecutionModel,result},new JsonSerializerOptions{WriteIndented=true}));
            Console.WriteLine("Verified native multi-order worker replay");
            return;
        }
        SideCases(Side.Buy);SideCases(Side.Sell);
        IEnumerable<object> conditional=Array.Empty<object>();
        if(revised)
        {
            // Reuse the exact archived v2 conditional regression vectors on the amended release.
            var method=typeof(CausalConditionalProbe).GetMethod("RunSide",BindingFlags.NonPublic|BindingFlags.Static)!;
            foreach(var side in new[]{Side.Buy,Side.Sell})method.Invoke(null,new object[]{side});
            conditional=(IEnumerable<object>)typeof(CausalConditionalProbe)
                .GetField("Rows",BindingFlags.NonPublic|BindingFlags.Static)!.GetValue(null)!;
        }
        File.WriteAllText(args[2],JsonSerializer.Serialize(new {classification="TEST_ONLY_SYNTHETIC",engine_sha256=sha,
            model=service.ConditionalExecutionModel,cases=Rows,conditional_regression=conditional},new JsonSerializerOptions{WriteIndented=true}));
        Console.WriteLine("Verified "+Rows.Count+" ordinary scenarios and "+conditional.Count()+" conditional regression cases on "+sha);
    }
}
