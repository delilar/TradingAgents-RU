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

static class CausalConditionalProbe
{
    const BindingFlags Members = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
    static readonly DateTime T = new(2001, 2, 2);
    static readonly List<object> Rows = new();
    static FieldInfo Field(object obj, string name) => obj.GetType().GetField(name, Members)!;
    static void Set(object obj, string name, object? value) => Field(obj, name).SetValue(obj, value);
    static object? Get(object obj, string name) => Field(obj, name).GetValue(obj);
    static void Require(bool value, string message) { if (!value) throw new Exception(message); }
    static Candle Bar(decimal open, decimal high, decimal low, int day = 0) =>
        new() { TimeStart = T.AddDays(day), Open = open, High = high, Low = low, Close = open };
    static Position Armed(Side direction)
    {
        var p = new Position { Direction = direction, StopOrderIsActive = true, ProfitOrderIsActive = true,
            StopOrderRedLine = direction == Side.Buy ? 95.004m : 104.996m,
            ProfitOrderRedLine = direction == Side.Buy ? 104.996m : 95.004m };
        Set(p, "ArcStopArmed", T.AddDays(-1));
        Set(p, "ArcProfitArmed", T.AddDays(-1));
        return p;
    }

    static object? Select(Position p, Candle c, bool open)
    {
        var tick = new Trade { Time = c.TimeStart, Price = open ? c.Open : c.Close };
        if (open) Set(tick, "ArcOpen", true);
        else Set(tick, "ArcRange", c);
        return typeof(TesterServer).Assembly.GetType("OsEngine.Market.Servers.Tester.ArcConditionalV2")!
            .GetMethod("Select", BindingFlags.NonPublic | BindingFlags.Static)!.Invoke(null, new object[] {p, tick, .01m});
    }

    static object? ExpectTrigger(string name, Position p, Candle c, string? kind, bool open, decimal? reference, bool ambiguous = false)
    {
        var hit = Select(p,c,true) ?? Select(p,c,false);
        Require((hit == null) == (kind == null), name + " eligibility");
        if (hit != null)
        {
            Require((bool)Get(hit,"AtOpen")! == open && (bool)Get(hit,"Stop")! == (kind == "Stop")
                && (decimal)Get(hit,"Reference")! == reference && (bool)Get(hit,"Ambiguous")! == ambiguous, name);
        }
        Rows.Add(new { name, direction=p.Direction.ToString(), kind, phase=hit == null ? null : open ? "Open" : "Range",
            reference, ambiguous, c.Open, c.High, c.Low });
        return hit;
    }

    static (TesterServer server, Order order, List<Order> active) Board(Side side, OrderPriceType type, object? hit, decimal cap, int steps)
    {
        var server=(TesterServer)RuntimeHelpers.GetUninitializedObject(typeof(TesterServer));
        Set(server,"_securities",new List<Security>{new Security{Name="TEST_ONLY",PriceStep=.01m,PriceStepCost=.01m,Lot=10m,SecurityType=SecurityType.Stock}});
        Set(server,"_portfolios",new List<Portfolio>{new Portfolio{Number="TEST_ONLY",PositionOnBoard=new List<PositionOnBoard>()}});
        Set(server,"_ordersActiveLocker",new object());
        Set(server,"_slippageToStopOrder",steps);
        Set(server,"_serverTime",T);
        var order=new Order{NumberUser=7, NumberMarket="PARENT", SecurityNameCode="TEST_ONLY",
            PortfolioNumber="TEST_ONLY",ServerType=ServerType.Tester,Side=side,Price=cap,Volume=2m,TypeOrder=type,
            IsStopOrProfit=true, TimeCreate=T,TimeCallBack=T, State=OrderStateType.Active,OrderTypeTime=OrderTypeTime.GTC};
        var active=new List<Order>{order};
        Set(server,"OrdersActive",active);
        Set(order,"ArcConditionalHit",hit);
        return(server,order,active);
    }
    static bool Match(TesterServer server, Order order, Candle? candle) => (bool)typeof(TesterServer)
        .GetMethod("CheckOrdersInCandleTest",Members)!.Invoke(server,new object?[]{order,candle})!;

    static void ExpectFill(string name, TesterServer server, Order order, Candle c, decimal? price)
    {
        bool handled = Match(server,order,c);
        var trade=server.MyTrades?.SingleOrDefault();
        Require(handled == (price != null) && trade?.Price == price, name + " actual price " + trade?.Price);
        if (trade != null) Require(trade.Time == c.TimeStart && trade.Volume == 2 && trade.NumberOrderParent == "PARENT"
            && trade.Side == order.Side && order.State == OrderStateType.Done, name + " actual linked native fill");
        Rows.Add(new { name, side=order.Side.ToString(), type=order.TypeOrder.ToString(), price=trade?.Price,
            quantity=trade?.Volume, state=order.State.ToString(), outside_ohlc=trade!=null&&(trade.Price<c.Low||trade.Price>c.High) });
    }

    static void RunSide(Side direction)
    {
        bool longPos=direction==Side.Buy;
        Side side=longPos?Side.Sell:Side.Buy;
        var p=Armed(direction);
        Candle both=Bar(100,107,93), gapStop=longPos?Bar(92,108,91):Bar(108,109,92),
            gapProfit=longPos?Bar(108,109,92):Bar(92,108,91);
        ExpectTrigger("open_profit_before_later_stop",p,gapProfit,"Profit",true,gapProfit.Open);
        var gapHit=ExpectTrigger("open_stop_before_later_profit",p,gapStop,"Stop",true,gapStop.Open);
        var rangeHit=ExpectTrigger("both_ohlc_levels_stop_first",p,both,"Stop",false,longPos?95m:105m,true);
        Candle profitOnly=longPos?Bar(100,105,96):Bar(100,104,95);
        ExpectTrigger("intrabar_profit_tick_grid",p,profitOnly,"Profit",false,longPos?105m:95m);
        ExpectTrigger("inside_corridor",p,Bar(100,104,96),null,false,null);
        Set(p,"ArcStopArmed",T); Set(p,"ArcProfitArmed",T);
        ExpectTrigger("same_bar_arm_or_duplicate_cannot_retroactivate",p,both,null,false,null);
        ExpectTrigger("stale_previous_candle",p,Bar(100,110,90,-1),null,false,null);
        ExpectTrigger("next_bar_neither_after_previous_cross",p,Bar(100,104,96,1),null,false,null);
        Set(p,"ArcProfitArmed",T.AddDays(-1));
        ExpectTrigger("updated_stop_does_not_delay_untouched_profit",p,both,"Profit",false,longPos?105m:95m);
        p.ProfitOrderIsActive=false;
        ExpectTrigger("cancelled_profit_does_not_trigger",p,both,null,false,null);
        foreach(int steps in new[]{0,3})
        {
            var board=Board(side,OrderPriceType.Market,gapHit,100,steps);
            ExpectFill("market_gap_"+steps,board.server,board.order,gapStop,gapStop.Open+(longPos?-1:1)*steps*.01m);
            Require(!Match(board.server,board.order,gapStop) && board.server.MyTrades.Count==1,"duplicate trade");
            Rows.Add(new {name="repeat_delivery_no_second_fill", side=side.ToString(), trades=board.server.MyTrades.Count});
            var range=Board(side,OrderPriceType.Market,rangeHit,100,steps);
            ExpectFill("market_range_"+steps,range.server,range.order,both,(longPos?95m:105m)+(longPos?-1:1)*steps*.01m);
        }
        Candle edge=longPos?Bar(95,98,95):Bar(105,105,101);
        var edgeHit=Select(Armed(direction),edge,true);
        var stressed=Board(side,OrderPriceType.Market,edgeHit,100,3);
        ExpectFill("stress_outside_ohlc_unsupported_depth",stressed.server,stressed.order,edge,edge.Open+(longPos?-.03m:.03m));
        var limit=Board(side,OrderPriceType.Limit,edgeHit,edge.Open,3);
        ExpectFill("adverse_slippage_stops_at_limit",limit.server,limit.order,edge,edge.Open);
        var pending=Board(side,OrderPriceType.Limit,gapHit,100,3);
        ExpectFill("gap_past_limit_wait_despite_possible_revisit",pending.server,pending.order,gapStop,null);
        var later=longPos?Bar(99,100,97,1):Bar(101,102,100,1);
        Set(pending.server,"_serverTime",later.TimeStart);
        ExpectFill("subsequent_resting_limit_touch",pending.server,pending.order,later,100m);
        var cancelled=Board(side,OrderPriceType.Limit,gapHit,100,3);
        typeof(TesterServer).GetMethod("CancelOnBoardOrder",Members)!.Invoke(cancelled.server,new object[]{cancelled.order});
        Require(cancelled.active.Count==0 && cancelled.order.State==OrderStateType.Cancel,"native cancel removes order");
        Set(cancelled.server,"_serverTime",later.TimeStart);
        ExpectFill("native_cancel_prevents_later_fill",cancelled.server,cancelled.order,later,null);
        var expired=Board(side,OrderPriceType.Limit,gapHit,100,3);
        expired.order.OrderTypeTime=OrderTypeTime.Specified; expired.order.LifeTime=TimeSpan.FromMinutes(20);
        Set(expired.server,"_serverTime",later.TimeStart);
        Require(Match(expired.server,expired.order,later) && expired.order.State==OrderStateType.Cancel
            && (expired.server.MyTrades?.Count??0)==0, "expired before touch");
        Rows.Add(new{name="native_expiry_precedes_later_fill",side=side.ToString(),state=expired.order.State.ToString()});
        var partial=Board(side,OrderPriceType.Market,gapHit,100,0);
        partial.order.VolumeExecute=1;
        ExpectFill("partial_board_state_unsupported_no_duplicate_size",partial.server,partial.order,gapStop,null);
        var invalid=Board(side,OrderPriceType.Market,gapHit,100,0);
        ExpectFill("different_open_rejects_stale_reference",invalid.server,invalid.order,Bar(100,110,90),null);
        var missing=Board(side,OrderPriceType.Market,null,100,0);
        ExpectFill("missing_trigger_never_matched",missing.server,missing.order,gapStop,null);
        Order? rejection=null; missing.server.NewOrderIncomeEvent+=o=>rejection=o;
        missing.server.ExecuteOrder(missing.order);
        Require(rejection?.State == OrderStateType.Fail && rejection.NumberUser==missing.order.NumberUser,"unsupported acknowledged failure");
        Rows.Add(new{name="stop_entry_without_exit_provenance_terminal_rejection",side=side.ToString(),state=rejection!.State.ToString()});
        var round=typeof(TesterServer).Assembly.GetType("OsEngine.Market.Servers.Tester.ArcConditionalV2")!
            .GetMethod("LimitPrice",BindingFlags.NonPublic|BindingFlags.Static)!;
        var cap=(decimal)round.Invoke(null,new object[]{100.006m,.01m,side})!;
        Require(cap==(longPos?100.01m:100m),"limit grid cannot worsen requested cap");
        Rows.Add(new{name="requested_limit_tick_rounding",side=side.ToString(),cap});
    }

    [STAThread] static void Main(string[] args)
    {
        Require(args.Length==4,"engine directory, expected SHA256, output path, enabled|legacy");
        string bin=Path.GetFullPath(args[0]);
        AssemblyLoadContext.Default.Resolving+=(ctx,name)=>{string path=Path.Combine(bin,name.Name+".dll");return File.Exists(path)?ctx.LoadFromAssemblyPath(path):null;};
        string sha=Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(typeof(TesterServer).Assembly.Location))).ToLowerInvariant();
        Require(sha==args[1],"Wrong engine DLL");
        var board=Board(Side.Sell,OrderPriceType.Market,null,100m,0);
        bool enabled=args[3]=="enabled";
        Require(enabled?board.server.ConditionalExecutionModel=="osengine-causal-conditional-v2":
            board.server.ConditionalExecutionModel==null,"configuration mode");
        if(enabled) {RunSide(Side.Buy); RunSide(Side.Sell);}
        else ExpectFill("legacy_conditional_keeps_stale_reference_when_disabled",board.server,board.order,Bar(110,112,108),100m);
        File.WriteAllText(args[2],JsonSerializer.Serialize(new {classification="TEST_ONLY_SYNTHETIC",
            engine_sha256=sha,mode=args[3],cases=Rows},new JsonSerializerOptions{WriteIndented=true}));
        Console.WriteLine("Verified "+Rows.Count+" cases with "+sha);
    }
}
