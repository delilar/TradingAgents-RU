using System;
using OsEngine.Entity;

namespace OsEngine.Market.Servers.Tester
{
    public partial class TesterServer
    {
        // Called only for ordinary candle orders on an explicitly enabled v2.1 tester.
        private bool MatchArcOrdinary(Order order, Candle candle)
        {
            if (candle == null || candle.TimeStart != ServerTime ||
                candle.TimeStart <= order.TimeCreate || candle.TimeStart <= order.TimeCallBack ||
                candle.TimeStart <= order.ArcLastAttempt || !OrdersActive.Contains(order) ||
                order.State != OrderStateType.Active || order.VolumeExecute != 0) return false;
            order.ArcLastAttempt = candle.TimeStart;
            if (order.OrderTypeTime == OrderTypeTime.Specified &&
                candle.TimeStart - order.TimeCallBack >= order.LifeTime)
            {
                CancelOnBoardOrder(order);
                return true;
            }
            decimal step = GetSecurityForName(order.SecurityNameCode, "")?.PriceStep ?? 0;
            bool buy = order.Side == Side.Buy;
            bool limited = order.TypeOrder == OrderPriceType.Limit;
            if ((order.Side != Side.Sell && !buy) || (!limited && order.TypeOrder != OrderPriceType.Market) ||
                step <= 0 || candle.Open <= 0 || candle.Open % step != 0) return false;
            decimal reference = candle.Open;
            decimal cap = 0;
            string phase = "Open";
            if (limited)
            {
                // Invalid/off-grid submitted prices never receive an execution worse than requested.
                cap = ArcConditionalV2.LimitPrice(order.Price, step, order.Side);
                if (cap <= 0) return false;
                bool touch = OrderExecutionType == OrderExecutionType.Touch ||
                    (OrderExecutionType == OrderExecutionType.FiftyFifty &&
                     _lastOrderExecutionTypeInFiftyFiftyType == OrderExecutionType.Touch);
                bool Eligible(decimal observed) => buy
                    ? observed < cap || (touch && observed == cap)
                    : observed > cap || (touch && observed == cap);
                if (!Eligible(candle.Open))
                {
                    decimal extreme = buy ? candle.Low : candle.High;
                    if (extreme <= 0 || extreme % step != 0 || !Eligible(extreme)) return false;
                    reference = cap;
                    phase = "Range";
                }
            }
            int steps = (limited || ArcCandleMarketSlippage) ? Math.Max(0, _slippageToSimpleOrder) : 0;
            decimal fill = reference + (buy ? 1 : -1) * step * steps;
            if (limited) fill = buy ? Math.Min(fill, cap) : Math.Max(fill, cap);
            if (fill <= 0) return false;
            ArcConditionalTrace(new {
                event_type = "ORDINARY_CANDLE_MATCH_V21", model = ArcConditionalV2.Model,
                order_user = order.NumberUser, order_market = order.NumberMarket, symbol = order.SecurityNameCode,
                side = order.Side.ToString(), type = order.TypeOrder.ToString(), quantity = order.Volume,
                created_time = order.TimeCreate.ToString("O"), candle_time = candle.TimeStart.ToString("O"),
                phase, submitted_reference = order.Price, limit_cap = limited ? (decimal?)cap : null,
                matching_reference = reference, modeled_fill = fill, simple_steps = steps, price_step = step,
                candle_open = candle.Open, candle_high = candle.High, candle_low = candle.Low,
                outside_ohlc = fill < candle.Low || fill > candle.High,
                liquidity = "OHLC_FULL_QUANTITY_ASSUMPTION_NO_DEPTH"
            });
            ExecuteOnBoardOrder(order, fill, candle.TimeStart, 0);
            OrdersActive.Remove(order);
            if (limited && OrderExecutionType == OrderExecutionType.FiftyFifty)
                _lastOrderExecutionTypeInFiftyFiftyType = _lastOrderExecutionTypeInFiftyFiftyType == OrderExecutionType.Touch
                    ? OrderExecutionType.Intersection : OrderExecutionType.Touch;
            return true;
        }
    }
}
